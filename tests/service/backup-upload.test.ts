import assert from "node:assert/strict";
import { execFile,execFileSync } from "node:child_process";
import { createHash,createHmac,generateKeyPairSync,randomUUID,sign } from "node:crypto";
import { once } from "node:events";
import { chmod,mkdir,mkdtemp,readFile,readdir,rm,writeFile } from "node:fs/promises";
import type { IncomingMessage,ServerResponse } from "node:http";
import { Agent,createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname,join,resolve } from "node:path";
import { promisify } from "node:util";
import test,{type TestContext } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { backupPayload,backupUploadConfiguration } from "../../src/service/backup-contract.ts";
import { openSpacesClient,retainedBackups,uploadBackupOutbox,uploadSealedBackup } from "../../src/service/backup-upload.ts";

const access="CREW_FIXTURE_SPACES_ID",secret="CREW_FIXTURE_SPACES_SECRET_123456789";
const sha=(value:Buffer|string)=>createHash("sha256").update(value).digest("hex");
const hmac=(key:Buffer|string,value:string)=>createHmac("sha256",key).update(value).digest();

function authenticate(request:IncomingMessage,body:Buffer){
  const authorization=String(request.headers.authorization);
  const match=/^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(authorization);
  assert.ok(match,"The actual SDK must use SigV4");assert.equal(match[1],access);
  const scope=match[2].split("/");assert.equal(scope.slice(1).join("/"),"us-east-1/s3/aws4_request");
  const url=new URL(request.url!,"https://fixture.invalid"),signed=match[3].split(";");
  const headers=signed.map(name=>name+":"+String(request.headers[name]??"").trim().replace(/\s+/g," ")+"\n").join("");
  const query=[...url.searchParams].sort(([a,av],[b,bv])=>a.localeCompare(b)||av.localeCompare(bv)).map(([key,value])=>encodeURIComponent(key)+"="+encodeURIComponent(value)).join("&");
  const bodyHash=String(request.headers["x-amz-content-sha256"]);
  if(bodyHash!=="UNSIGNED-PAYLOAD")assert.equal(bodyHash,sha(body));
  const canonical=[request.method,url.pathname,query,headers,match[3],bodyHash].join("\n");
  const date=String(request.headers["x-amz-date"]);
  const key=hmac(hmac(hmac(hmac("AWS4"+secret,scope[0]),scope[1]),scope[2]),scope[3]);
  assert.equal(createHmac("sha256",key).update(["AWS4-HMAC-SHA256",date,match[2],sha(canonical)].join("\n")).digest("hex"),match[4]);
}

async function spaces(t:TestContext){
  const directory=await mkdtemp(join(tmpdir(),"crew-backup-spaces-")),key=join(directory,"tls-key.pem"),cert=join(directory,"tls-cert.pem");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes","-keyout",key,"-out",cert,
    "-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
  const objects=new Map<string,{body:Buffer;version:string}>(),uploads=new Map<string,Map<number,Buffer>>(),failures:unknown[]=[];
  const historical=new Map<string,{key:string;version:string}>();let historicalWrites=false,failAfterDeletes:number|undefined;
  const counts={created:0,parts:0,completed:0,aborted:0,puts:0,gets:0,deletes:0};let failPart=false,corruptRead=false,version=0;
  const server=createServer({key:await readFile(key),cert:await readFile(cert)},(request,response)=>{
    void serve(request,response).catch(error=>{failures.push(error);response.writeHead(500);response.end('<Error><Code>InternalError</Code></Error>');});
  });
  async function serve(request:IncomingMessage,response:ServerResponse){
    const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk);const body=Buffer.concat(chunks);authenticate(request,body);
    const url=new URL(request.url!,"https://fixture.invalid"),name=url.pathname.replace(/^\/fixture-bucket\//,"");
    const uploadId=url.searchParams.get("uploadId"),part=url.searchParams.get("partNumber");
    const xml=(value:string)=>{response.setHeader("content-type","application/xml");response.end(value);};
    if(request.method==="GET" && url.pathname==="/fixture-bucket/" && url.searchParams.has("versions")){
      const prefix=url.searchParams.get("prefix")??"",all=[...objects].map(([key,value])=>({key,version:value.version})).concat([...historical.values()])
        .filter(value=>value.key.startsWith(prefix)).sort((a,b)=>a.key.localeCompare(b.key)||a.version.localeCompare(b.version));
      const marker=url.searchParams.get("key-marker"),versionMarker=url.searchParams.get("version-id-marker");
      const start=marker?all.findIndex(value=>value.key===marker&&value.version===versionMarker)+1:0;
      assert.ok(start>=0);const page=all.slice(start,start+2),truncated=start+page.length<all.length,last=page.at(-1);
      return xml(`<ListVersionsResult><IsTruncated>${truncated}</IsTruncated>${truncated&&last?`<NextKeyMarker>${last.key}</NextKeyMarker><NextVersionIdMarker>${last.version}</NextVersionIdMarker>`:""}${page.map(value=>`<Version><Key>${value.key}</Key><VersionId>${value.version}</VersionId><IsLatest>false</IsLatest></Version>`).join("")}</ListVersionsResult>`);
    }
    assert.notEqual(name,url.pathname);
    if(request.method==="POST" && url.searchParams.has("uploads")){
      const id="upload-"+(++counts.created);uploads.set(id,new Map());
      return xml(`<InitiateMultipartUploadResult><Bucket>fixture-bucket</Bucket><Key>${name}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if(request.method==="PUT" && uploadId && part){
      counts.parts++;if(failPart && part==="2"){response.statusCode=503;return xml('<Error><Code>ServiceUnavailable</Code></Error>');}
      const parts=uploads.get(uploadId);assert.ok(parts);parts.set(Number(part),body);
      response.setHeader("ETag",'"'+createHash("md5").update(body).digest("hex")+'"');return response.end();
    }
    if(request.method==="POST" && uploadId){
      const parts=uploads.get(uploadId);assert.ok(parts);assert.match(body.toString(),/<CompleteMultipartUpload/);
      const result=Buffer.concat([...parts].sort(([a],[b])=>a-b).map(([,bytes])=>bytes)),id=String(++version);
      objects.set(name,{body:result,version:id});uploads.delete(uploadId);counts.completed++;
      response.setHeader("x-amz-version-id",id);
      return xml(`<CompleteMultipartUploadResult><Location>https://fixture.invalid/${name}</Location><Bucket>fixture-bucket</Bucket><Key>${name}</Key><ETag>"multipart-fixture"</ETag></CompleteMultipartUploadResult>`);
    }
    if(request.method==="DELETE" && uploadId){uploads.delete(uploadId);counts.aborted++;response.statusCode=204;return response.end();}
    if(request.method==="PUT"){
      const id=String(++version);objects.set(name,{body,version:id});counts.puts++;
      if(historicalWrites)historical.set(name+"/prior-"+id,{key:name,version:"prior-"+id});
      response.setHeader("x-amz-version-id",id);response.setHeader("ETag",'"'+createHash("md5").update(body).digest("hex")+'"');return response.end();
    }
    if(request.method==="DELETE"){
      if(failAfterDeletes!==undefined && counts.deletes>=failAfterDeletes){response.statusCode=503;return xml('<Error><Code>ServiceUnavailable</Code></Error>');}
      const id=url.searchParams.get("versionId");
      if(objects.get(name)?.version===id){objects.delete(name);counts.deletes++;}
      if(historical.delete(name+"/"+id))counts.deletes++;
      response.statusCode=204;return response.end();
    }
    const object=objects.get(name);
    if(!object || (url.searchParams.has("versionId")&&url.searchParams.get("versionId")!==object.version)){
      response.statusCode=404;return xml('<Error><Code>NoSuchKey</Code></Error>');
    }
    assert.ok(request.method==="GET" || request.method==="HEAD");
    response.setHeader("content-length",object.body.length);response.setHeader("x-amz-version-id",object.version);
    if(request.method==="HEAD")return response.end();
    counts.gets++;const bytes=Buffer.from(object.body);if(corruptRead && name.endsWith("archive.age"))bytes[bytes.length-1]^=1;
    response.end(bytes);
  }
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
  const client=new S3Client({region:"us-east-1",endpoint:`https://127.0.0.1:${address.port}`,forcePathStyle:true,
    credentials:{accessKeyId:access,secretAccessKey:secret},maxAttempts:1,requestChecksumCalculation:"WHEN_REQUIRED",responseChecksumValidation:"WHEN_REQUIRED",
    requestHandler:{httpsAgent:new Agent({ca:await readFile(cert)}),connectionTimeout:1000,requestTimeout:5000}});
  t.after(async()=>{client.destroy();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await rm(directory,{recursive:true,force:true});assert.deepEqual(failures,[]);});
  return {directory,client,objects,uploads,historical,counts,setFailAfterDeletes(value:number|undefined){failAfterDeletes=value;},setHistoricalWrites(value:boolean){historicalWrites=value;},setFailPart(value:boolean){failPart=value;},setCorruptRead(value:boolean){corruptRead=value;}};
}

test("encrypted backup transport uses real TLS/SigV4 multipart uploads and verifies exact remote bytes on retries",{timeout:30000},async t=>{
  const fixture=await spaces(t),installationId=randomUUID(),id=randomUUID(),directory=join(fixture.directory,id);
  await mkdir(directory,{mode:0o700});const bytes=Buffer.alloc(20*1024**2,0x51),envelope=Buffer.from('{"transportFixture":true}');
  await writeFile(join(directory,"archive.age"),bytes,{mode:0o600});await writeFile(join(directory,"envelope.json"),envelope,{mode:0o600});
  const backup=backupPayload.parse({version:1,backupId:id,createdAt:new Date().toISOString(),bytes:bytes.length,sha256:sha(bytes),keyId:"a".repeat(64)});
  const input={bucket:"fixture-bucket",installationId,directory,backup,signal:AbortSignal.timeout(20000)};
  const first=await uploadSealedBackup(fixture.client,input);
  assert.equal(fixture.counts.created,1);assert.equal(fixture.counts.parts,3);assert.equal(fixture.counts.completed,1);
  assert.equal(fixture.counts.puts,1);assert.equal(fixture.counts.gets,2);assert.equal(fixture.objects.size,2);
  assert.deepEqual(first.objects.map(object=>object.bytes),[bytes.length,envelope.length]);
  const counts={...fixture.counts};const repeated=await uploadSealedBackup(fixture.client,input);
  assert.deepEqual(repeated.objects,first.objects);assert.equal(fixture.counts.created,counts.created);assert.equal(fixture.counts.puts,counts.puts);
  assert.equal(fixture.counts.gets,counts.gets+2,"Retries re-verify both remote versions");
  fixture.setCorruptRead(true);await assert.rejects(uploadSealedBackup(fixture.client,input),/Stored backup bytes differ/);
  assert.deepEqual(await readFile(join(directory,"archive.age")),bytes);assert.equal(fixture.objects.size,2);
});

test("a failed multipart upload aborts its parts and preserves prior remote backups and the local capture",{timeout:30000},async t=>{
  const fixture=await spaces(t),installationId=randomUUID(),id=randomUUID(),directory=join(fixture.directory,id);
  fixture.objects.set("earlier-verified-backup",{body:Buffer.from("earlier"),version:"previous"});fixture.setFailPart(true);
  await mkdir(directory,{mode:0o700});const bytes=Buffer.alloc(20*1024**2,0x62);
  await writeFile(join(directory,"archive.age"),bytes,{mode:0o600});await writeFile(join(directory,"envelope.json"),"{}",{mode:0o600});
  const backup=backupPayload.parse({version:1,backupId:id,createdAt:new Date().toISOString(),bytes:bytes.length,sha256:sha(bytes),keyId:"b".repeat(64)});
  await assert.rejects(uploadSealedBackup(fixture.client,{bucket:"fixture-bucket",installationId,directory,backup,signal:AbortSignal.timeout(20000)}));
  assert.equal(fixture.counts.aborted,1);assert.equal(fixture.uploads.size,0);assert.equal(fixture.counts.completed,0);
  assert.deepEqual([...fixture.objects.keys()],["earlier-verified-backup"]);assert.deepEqual(await readFile(join(directory,"archive.age")),bytes);
});

test("backup retention keeps the newest seven UTC days and four Monday-based weeks across a year boundary",()=>{
  const backups=Array.from({length:40},(_,index)=>backupPayload.parse({version:1,backupId:randomUUID(),createdAt:new Date(Date.UTC(2027,0,5-index,12)).toISOString(),
    bytes:1,sha256:"a".repeat(64),keyId:"b".repeat(64)}));
  const keep=retainedBackups(backups);
  assert.deepEqual([...keep].map(id=>backups.find(backup=>backup.backupId===id)?.createdAt.slice(0,10)),
    ["2027-01-05","2027-01-04","2027-01-03","2027-01-02","2027-01-01","2026-12-31","2026-12-30","2026-12-27","2026-12-20"]);
  const sameDay={...backups[0],backupId:randomUUID(),createdAt:"2027-01-05T13:00:00Z"};
  const replaced=retainedBackups([backups[0],sameDay]);assert.deepEqual([...replaced],[sameDay.backupId]);
});

test("the authenticated encrypted outbox verifies uploads before retention and never re-uploads retired generations",{timeout:90000},async t=>{
  const fixture=await spaces(t),age=process.env.BIRBCREW_TEST_AGE;
  assert.ok(age,"Set BIRBCREW_TEST_AGE to the verified age 1.4.0 executable");
  const execute=promisify(execFile),outbox=join(fixture.directory,"outbox"),receipts=join(fixture.directory,"receipts");
  await mkdir(outbox,{mode:0o700});
  const signing=generateKeyPairSync("ed25519"),privateKey=join(fixture.directory,"signing.pem"),verification=join(fixture.directory,"verification.pem");
  await writeFile(privateKey,signing.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});
  await writeFile(verification,signing.publicKey.export({type:"spki",format:"pem"}),{mode:0o644});
  const identity=join(fixture.directory,"age-identity"),recipient=join(fixture.directory,"age-recipient");
  await execute(join(dirname(age),"age-keygen"),["-o",identity]);
  await writeFile(recipient,(await execute(join(dirname(age),"age-keygen"),["-y",identity])).stdout,{mode:0o644});
  const helper=resolve("deploy/vm/backup-crypto.py"),backups=[];
  for(let index=0;index<12;index++){
    const directory=join(fixture.directory,"generation-"+index);await mkdir(directory,{mode:0o700});
    const artifacts=[];
    for(const kind of ["application-postgres","temporal-persistence","native-volumes","configuration"]){
      const file=kind+".fixture",bytes=Buffer.from("private captured fixture "+index+" "+kind);
      await writeFile(join(directory,file),bytes,{mode:0o600});artifacts.push({kind,file,bytes:bytes.length,sha256:sha(bytes)});
    }
    const createdAt=new Date(Date.UTC(2027,0,5-index*3,12)).toISOString();
    const manifest=Buffer.from(JSON.stringify({artifacts,createdAt}));
    await writeFile(join(directory,"manifest.json"),manifest,{mode:0o600});await writeFile(join(directory,"manifest.sha256"),sha(manifest)+"\n",{mode:0o600});
    const packed=await execute("/usr/bin/python3",[helper,"pack","--generation",directory,"--outbox",outbox,"--recipient",recipient,"--signing-key",privateKey,"--age",age],{timeout:15000});
    const id=z.strictObject({backupId:z.uuid()}).parse(JSON.parse(packed.stdout)).backupId,path=join(outbox,id,"envelope.json");
    const envelope=z.strictObject({payload:backupPayload,signature:z.string()}).parse(JSON.parse(await readFile(path,"utf8")));
    const backup=backupPayload.parse({...envelope.payload,createdAt:new Date(Date.UTC(2027,0,5-index*3,12)).toISOString()});
    const canonical=JSON.stringify(Object.fromEntries(Object.entries(backup).sort(([a],[b])=>a.localeCompare(b))));
    await writeFile(path,JSON.stringify({payload:backup,signature:sign(null,Buffer.from(canonical),signing.privateKey).toString("base64")})+"\n");
    backups.push(backup);
  }
  const credentialsFile=join(fixture.directory,"spaces.json");
  await writeFile(credentialsFile,JSON.stringify({accessKeyId:access,secretAccessKey:secret}),{mode:0o600});
  const configuration=backupUploadConfiguration.parse({version:1,installationId:randomUUID(),region:"nyc3",bucket:"fixture-bucket",
    credentialsFile,verificationKeyFile:verification,cryptoHelper:helper,lockHelper:resolve(".proof/bin/job-worker-lock"),outbox,receipts});
  const production=await openSpacesClient(configuration);
  try{
    const endpoint=production.config.endpoint;assert.ok(endpoint);assert.equal((await endpoint()).hostname,"nyc3.digitaloceanspaces.com");
    assert.equal((await endpoint()).protocol,"https:");
  }finally{production.destroy();}
  assert.equal(backupUploadConfiguration.safeParse({...configuration,endpoint:"http://untrusted.invalid"}).success,false);
  await chmod(credentialsFile,0o640);await assert.rejects(openSpacesClient(configuration));await chmod(credentialsFile,0o600);
  const signal=AbortSignal.timeout(60000),retained=retainedBackups(backups);
  fixture.setHistoricalWrites(true);
  fixture.setFailAfterDeletes(1);
  const concurrent=await Promise.allSettled([uploadBackupOutbox(configuration,fixture.client,signal),uploadBackupOutbox(configuration,fixture.client,signal)]);
  assert.ok(concurrent.every(result=>result.status==="rejected"));
  assert.ok(concurrent.some(result=>result.status==="rejected"&&result.reason.code==="operation_busy"));
  assert.equal(fixture.counts.deletes,1,"Deletion was interrupted after a real remote version was removed");
  const receiptNames=(await readdir(receipts)).filter(name=>name.endsWith(".json"));assert.equal(receiptNames.length,12);
  let pending=0;
  for(const name of receiptNames){
    const receipt=z.object({retirement:z.object({completedAt:z.string().nullable()}).optional()}).parse(JSON.parse(await readFile(join(receipts,name),"utf8")));
    if(receipt.retirement?.completedAt===null)pending++;
  }
  assert.equal(pending,1,"The retirement intent is durable before any remote deletion");
  const putsBeforeRetry=fixture.counts.puts;fixture.setFailAfterDeletes(undefined);
  const result=await uploadBackupOutbox(configuration,fixture.client,signal);
  assert.equal(fixture.counts.puts,putsBeforeRetry,"A partly deleted retired generation is never re-uploaded");
  assert.equal(result.retained,retained.size);
  assert.equal(fixture.objects.size,retained.size*2);assert.equal(fixture.historical.size,retained.size*2);
  assert.equal(fixture.counts.deletes,(12-retained.size)*4,"Retention removes prior versions as well as the current versions");
  assert.equal((await readdir(outbox)).length,12,"Every local encrypted capture remains available");
  const before={...fixture.counts};await uploadBackupOutbox(configuration,fixture.client,signal);
  assert.equal(fixture.counts.puts,before.puts,"Retired ciphertext is not uploaded again");assert.equal(fixture.counts.deletes,before.deletes);
  fixture.setCorruptRead(true);await assert.rejects(uploadBackupOutbox(configuration,fixture.client,signal));
  assert.equal(fixture.objects.size,retained.size*2);assert.equal(fixture.counts.deletes,before.deletes,"Read-back failure prevents pruning");
  assert.equal((await readdir(outbox)).length,12);
});
