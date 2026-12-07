import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir,open,readdir,rename } from "node:fs/promises";
import { basename,join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { DeleteObjectCommand,GetObjectCommand,HeadObjectCommand,ListObjectVersionsCommand,PutObjectCommand,S3Client,S3ServiceException } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { z } from "zod";
import { withJobWorkerLock } from "./job-worker-lock.ts";

const execute=promisify(execFile),absolute=z.string().startsWith("/"),digest=z.string().regex(/^[a-f0-9]{64}$/);
export const backupPayload=z.strictObject({version:z.literal(1),backupId:z.uuid(),createdAt:z.iso.datetime({offset:true}),
  bytes:z.int().positive().max(1024**4),sha256:digest,keyId:digest});
export const backupUploadConfiguration=z.strictObject({version:z.literal(1),installationId:z.uuid(),
  region:z.string().regex(/^[a-z]{3}[1-9]$/),bucket:z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  credentialsFile:absolute,verificationKeyFile:absolute,cryptoHelper:absolute,lockHelper:absolute,outbox:absolute,receipts:absolute});
const spacesCredentials=z.strictObject({accessKeyId:z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  secretAccessKey:z.string().regex(/^[A-Za-z0-9+/=_-]{16,256}$/)});
const versionId=z.string().min(1).max(1024).refine(value=>value!=="null");
const storedObject=z.strictObject({key:z.string(),versionId,bytes:z.int().nonnegative(),sha256:digest});
const uploadReceipt=z.strictObject({version:z.literal(1),installationId:z.uuid(),backup:backupPayload,
  objects:z.tuple([storedObject,storedObject]),verifiedAt:z.iso.datetime(),
  retirement:z.strictObject({requestedAt:z.iso.datetime(),completedAt:z.iso.datetime().nullable()}).optional()});
type Backup=z.infer<typeof backupPayload>;
type Configuration=z.infer<typeof backupUploadConfiguration>;

async function saveReceipt(directory:string,receipt:z.infer<typeof uploadReceipt>){
  const destination=join(directory,receipt.backup.backupId+".json"),temporary=destination+".pending";
  const file=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW,0o600);
  try{await file.writeFile(JSON.stringify(receipt)+"\n");await file.sync();}finally{await file.close();}
  await rename(temporary,destination);
  const parent=await open(directory,constants.O_RDONLY|constants.O_DIRECTORY);try{await parent.sync();}finally{await parent.close();}
}

async function privateJson(path:string,maximum=65536):Promise<unknown>{
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>maximum || (stat.mode&0o077) || (stat.uid!==0 && stat.uid!==process.getuid?.()))throw new Error("Invalid private backup configuration");
    const bytes=Buffer.alloc(maximum+1),{bytesRead}=await file.read(bytes,0,bytes.length,0);
    if(bytesRead>maximum)throw new Error("Backup configuration exceeds its limit");
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,bytesRead)));
  }finally{await file.close();}
}

export async function openSpacesClient(configuration:Configuration){
  const credentials=spacesCredentials.parse(await privateJson(configuration.credentialsFile,8192));
  return new S3Client({endpoint:`https://${configuration.region}.digitaloceanspaces.com`,region:"us-east-1",
    forcePathStyle:false,credentials,maxAttempts:3,followRegionRedirects:false,
    requestChecksumCalculation:"WHEN_REQUIRED",responseChecksumValidation:"WHEN_REQUIRED",
    requestHandler:{connectionTimeout:5000,requestTimeout:120000}});
}

async function head(client:S3Client,bucket:string,key:string,signal:AbortSignal){
  try{return await client.send(new HeadObjectCommand({Bucket:bucket,Key:key}),{abortSignal:signal});}
  catch(error){if(error instanceof S3ServiceException && error.$metadata.httpStatusCode===404)return null;throw error;}
}

async function readBack(client:S3Client,bucket:string,key:string,expected:{bytes:number;sha256:string;versionId:string},signal:AbortSignal){
  const result=await client.send(new GetObjectCommand({Bucket:bucket,Key:key,VersionId:expected.versionId}),{abortSignal:signal});
  if(!result.Body || result.ContentLength!==expected.bytes || result.VersionId!==expected.versionId)throw new Error("Stored backup identity differs");
  const reader=result.Body.transformToWebStream().getReader(),hash=createHash("sha256");let bytes=0,complete=false;
  try{
    for(;;){const part=await reader.read();if(part.done){complete=true;break;}bytes+=part.value.byteLength;
      if(bytes>expected.bytes)throw new Error("Stored backup exceeds its declared size");hash.update(part.value);}
  }finally{if(!complete)await reader.cancel();reader.releaseLock();}
  if(bytes!==expected.bytes || hash.digest("hex")!==expected.sha256)throw new Error("Stored backup bytes differ");
}

/** Upload immutable encrypted objects, then read their exact versions back.
 * Neither a multipart ETag nor user-supplied S3 metadata proves byte identity. */
export async function uploadSealedBackup(client:S3Client,input:{bucket:string;installationId:string;directory:string;backup:Backup;signal:AbortSignal}){
  const {bucket,directory,backup,signal}=input,prefix=`installations/${z.uuid().parse(input.installationId)}/backups/${backup.backupId}`;
  if(basename(directory)!==backup.backupId)throw new Error("Backup directory identity differs");
  const objects:z.infer<typeof storedObject>[]=[];
  for(const name of ["archive.age","envelope.json"]){
    signal.throwIfAborted();
    const file=await open(join(directory,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const stat=await file.stat();
      if(!stat.isFile() || (stat.mode&0o022) || (name==="envelope.json" && stat.size>8192))throw new Error("Invalid sealed backup file");
      const hash=createHash("sha256"),buffer=Buffer.alloc(1024*1024);let offset=0;
      for(;;){const {bytesRead}=await file.read(buffer,0,buffer.length,offset);if(!bytesRead)break;
        hash.update(buffer.subarray(0,bytesRead));offset+=bytesRead;}
      const sha256=hash.digest("hex"),key=prefix+"/"+name;
      if(name==="archive.age" && (stat.size!==backup.bytes || sha256!==backup.sha256))throw new Error("Ciphertext changed after authentication");
      const previous=await head(client,bucket,key,signal);let storedVersion:string;
      if(previous){
        storedVersion=versionId.parse(previous.VersionId);
        if(previous.ContentLength!==stat.size)throw new Error("Existing backup object differs; preserve it for inspection");
      }else if(name==="archive.age"){
        const abort=new AbortController(),cancel=()=>abort.abort();signal.addEventListener("abort",cancel,{once:true});
        try{
          if(signal.aborted)abort.abort();
          const upload=new Upload({client,params:{Bucket:bucket,Key:key,Body:file.createReadStream({start:0,autoClose:false}),ContentLength:stat.size,
            ContentType:"application/octet-stream"},partSize:8*1024**2,queueSize:2,leavePartsOnError:false,abortController:abort});
          storedVersion=versionId.parse((await upload.done()).VersionId);
        }finally{signal.removeEventListener("abort",cancel);}
      }else{
        const result=await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:await file.readFile({encoding:undefined}),ContentType:"application/json"}),{abortSignal:signal});
        storedVersion=versionId.parse(result.VersionId);
      }
      const object={key,versionId:storedVersion,bytes:stat.size,sha256};
      await readBack(client,bucket,key,object,signal);objects.push(object);
    }finally{await file.close();}
  }
  return uploadReceipt.parse({version:1,installationId:input.installationId,backup,objects,verifiedAt:new Date().toISOString()});
}

/** Keep the newest verified generation on each of seven days and four weeks. */
export function retainedBackups(backups:readonly Backup[]){
  const ordered=[...backups].sort((left,right)=>Date.parse(right.createdAt)-Date.parse(left.createdAt)||right.backupId.localeCompare(left.backupId));
  const days=new Set<string>(),weeks=new Set<string>(),keep=new Set<string>();
  for(const backup of ordered){
    const time=new Date(backup.createdAt),day=time.toISOString().slice(0,10);
    // Monday in UTC identifies the week across year boundaries.
    const weekday=(time.getUTCDay()+6)%7;time.setUTCDate(time.getUTCDate()-weekday);
    const week=time.toISOString().slice(0,10);
    if((!days.has(day)&&days.size<7) || (!weeks.has(week)&&weeks.size<4))keep.add(backup.backupId);
    if(days.size<7)days.add(day);if(weeks.size<4)weeks.add(week);
  }
  return keep;
}

async function retireVersions(client:S3Client,bucket:string,prefix:string,signal:AbortSignal){
  const versions:{key:string;version:string}[]=[],markers=new Set<string>();
  let keyMarker:string|undefined,versionMarker:string|undefined,complete=false;
  for(let page=0;page<20;page++){
    const result=await client.send(new ListObjectVersionsCommand({Bucket:bucket,Prefix:prefix,MaxKeys:1000,
      KeyMarker:keyMarker,VersionIdMarker:versionMarker}),{abortSignal:signal});
    for(const entry of [...result.Versions??[],...result.DeleteMarkers??[]]){
      if(entry.Key!==prefix+"archive.age" && entry.Key!==prefix+"envelope.json")throw new Error("Unexpected version in a retired backup prefix");
      versions.push({key:entry.Key,version:versionId.parse(entry.VersionId)});
      if(versions.length>10000)throw new Error("Retired backup version inventory exceeds its bound");
    }
    if(result.IsTruncated===false){complete=true;break;}
    if(result.IsTruncated!==true || !result.NextKeyMarker || !result.NextVersionIdMarker)throw new Error("Incomplete backup version inventory");
    const marker=JSON.stringify([result.NextKeyMarker,result.NextVersionIdMarker]);
    if(markers.has(marker))throw new Error("Repeated backup version inventory marker");markers.add(marker);
    keyMarker=result.NextKeyMarker;versionMarker=result.NextVersionIdMarker;
  }
  if(!complete)throw new Error("Backup version inventory did not complete within its bound");
  for(const version of versions)await client.send(new DeleteObjectCommand({Bucket:bucket,Key:version.key,VersionId:version.version}),{abortSignal:signal});
}

export async function uploadBackupOutbox(configuration:Configuration,client:S3Client,signal:AbortSignal){
  await mkdir(configuration.receipts,{recursive:true,mode:0o700});
  return withJobWorkerLock({directory:configuration.receipts,helper:configuration.lockHelper},async()=>{
    for(const id of (await readdir(configuration.outbox)).sort()){
      if(!z.uuid().safeParse(id).success)continue;
      try{
        const previous=uploadReceipt.parse(await privateJson(join(configuration.receipts,id+".json")));
        if(previous.installationId!==configuration.installationId || previous.backup.backupId!==id)throw new Error("Foreign backup receipt");
        if(previous.retirement)continue;
      }catch(error){if(!(error instanceof Error && "code" in error && error.code==="ENOENT"))throw error;}
      const directory=join(configuration.outbox,id);
      const result=await execute("/usr/bin/python3",[configuration.cryptoHelper,"authenticate","--bundle",directory,
        "--verification-key",configuration.verificationKeyFile],{timeout:120000,maxBuffer:8192});
      const backup=backupPayload.parse(JSON.parse(result.stdout));
      const receipt=await uploadSealedBackup(client,{bucket:configuration.bucket,installationId:configuration.installationId,directory,backup,signal});
      await saveReceipt(configuration.receipts,receipt);
    }
    const receipts=[];
    for(const name of await readdir(configuration.receipts))if(/^[a-f0-9-]{36}\.json$/.test(name)){
      const receipt=uploadReceipt.parse(await privateJson(join(configuration.receipts,name)));
      if(receipt.installationId!==configuration.installationId || receipt.backup.backupId+".json"!==name)throw new Error("Foreign backup receipt");
      receipts.push(receipt);
    }
    const active=receipts.filter(receipt=>!receipt.retirement),keep=retainedBackups(active.map(receipt=>receipt.backup));
    // Pruning runs only after every new upload has been verified. Exact version
    // deletion also retires data in the versioned reference bucket.
    for(const receipt of receipts)if(receipt.retirement?.completedAt===null || (!receipt.retirement && !keep.has(receipt.backup.backupId))){
      const prefix=`installations/${configuration.installationId}/backups/${receipt.backup.backupId}/`;
      for(const [index,object] of receipt.objects.entries()){
        if(object.key!==prefix+(index===0?"archive.age":"envelope.json"))throw new Error("Invalid retained object key");
      }
      const retirement=receipt.retirement??{requestedAt:new Date().toISOString(),completedAt:null};
      await saveReceipt(configuration.receipts,{...receipt,retirement});
      // The durable intent prevents re-upload even if deletion is interrupted.
      // Ambiguous SDK write replies can leave more than one version. Inventory
      // and retire all versions and delete markers, not just the last receipt.
      await retireVersions(client,configuration.bucket,prefix,signal);
      await saveReceipt(configuration.receipts,{...receipt,retirement:{...retirement,completedAt:new Date().toISOString()}});
    }
    return {verified:active.length,retained:keep.size};
  });
}

async function main(){
  const [path,...extra]=process.argv.slice(2);if(!path || extra.length)throw new Error("Use backup-upload.ts PRIVATE_CONFIGURATION");
  const configuration=backupUploadConfiguration.parse(await privateJson(path)),client=await openSpacesClient(configuration);
  const stop=new AbortController(),shutdown=()=>stop.abort();process.on("SIGTERM",shutdown);process.on("SIGINT",shutdown);
  const deadline=setTimeout(shutdown,30*60_000);
  try{console.log(JSON.stringify(await uploadBackupOutbox(configuration,client,stop.signal)));}
  finally{clearTimeout(deadline);process.removeListener("SIGTERM",shutdown);process.removeListener("SIGINT",shutdown);client.destroy();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{process.stderr.write("Encrypted backup upload failed; local captures remain available. Inspect the private verification receipts.\n");process.exitCode=1;});
}
