import {createHash,randomInt,randomUUID} from "node:crypto";
import type {IncomingMessage} from "node:http";
import type {PoolClient} from "pg";
import sharp from "sharp";
import {z} from "zod";
import {imageRequest, imageActions, type imageAction} from "@birbcrew/client/contract";
import {DeviceAuth,NativeApiError} from "./device-auth.ts";
import {canonicalDigest} from "./canonical-json.ts";

const maxBytes=8*1024*1024;
export const galleryLimits = {ownerBytes: 256 * 1024**2, ownerPictures: 128, globalBytes: 1024**3};
const fields='request_id AS id,member_id AS "memberId",batch_id AS "batchId",candidate_ids AS "candidateIds",slot,recipe->>\'operation\' AS "repeatAction",CASE WHEN content IS NOT NULL THEN thumbnail END AS thumbnail,CASE WHEN content IS NOT NULL THEN summary END AS summary,state AS status,settings,evidence,digest,octet_length(content) AS bytes';
export const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const capacity=()=>new NativeApiError(429,"capacity");
const missing=()=>new NativeApiError(404,"not_found");
const uuid=z.uuid().refine(s=>s===s.toLowerCase());

export async function lockImageCapacity(db:PoolClient) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('image-capacity',0))");
}

export async function admission(db:PoolClient,owner:string) {
  await lockImageCapacity(db);
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["image-owner:"+owner]);
}

export async function sanitize(bytes:Buffer,media:string,size?:{width:number;height:number}) {
  const format=media==="image/png"?"png":"jpeg";
  try {
    const decoder=sharp(bytes,{limitInputPixels:4*1024*1024,failOn:"warning"});
    const meta=await decoder.metadata();
    if(meta.format!==format || (meta.pages??1)!==1 || !meta.width || !meta.height ||
      (size && (meta.width!==size.width || meta.height!==size.height)))throw Error();
    const clean=decoder.rotate().toColourspace("srgb");
    const output=await (format==="png" ? clean.png() : clean.jpeg()).toBuffer({resolveWithObject:true});
    if(output.data.length>maxBytes || (size && (output.info.width!==size.width || output.info.height!==size.height)))throw Error();
    return output.data;
  } catch {throw new NativeApiError(400,"invalid_image");}
}

async function checkInputCapacity(db:PoolClient,owner:string){
    const counts=(await db.query(`SELECT count(*)::int receipts,count(*) FILTER(WHERE owner_id=$1)::int owned_receipts,
      count(*) FILTER(WHERE reserved>0)::int objects,count(*) FILTER(WHERE reserved>0 AND owner_id=$1)::int owned,
      count(*) FILTER(WHERE original_hash IS NULL)::int pending,
      count(*) FILTER(WHERE original_hash IS NULL AND owner_id=$1)::int owner_pending,
      coalesce(sum(reserved),0)::float8 bytes,coalesce(sum(reserved) FILTER(WHERE owner_id=$1),0)::float8 owner_bytes
      FROM birbcrew_ts.image_inputs`,[owner])).rows[0];
    if(counts.receipts>=1024 || counts.owned_receipts>=128 || counts.objects>=256 || counts.owned>=32 ||
      counts.bytes+maxBytes>1024**3 || counts.owner_bytes+maxBytes>128*1024**2 || counts.pending>=2 || counts.owner_pending>0)throw capacity();
}

export async function uploadImage(req:IncomingMessage,auth:DeviceAuth) {
  const media=req.headers["content-type"],key=uuid.parse(req.headers["idempotency-key"]);
  if(media!=="image/png" && media!=="image/jpeg")throw new NativeApiError(415,"unsupported_media");
  if(Number(req.headers["content-length"])>maxBytes)throw new NativeApiError(413,"request_too_large");
  const authorization=req.headers.authorization;
  const reservation=await auth.within(authorization,async(db,actor)=>{
    const owner=actor.ownerId;
    await admission(db,owner);
    const prior=(await db.query("SELECT id,media,digest,original_hash,expires_at,content IS NOT NULL AS retained FROM birbcrew_ts.image_inputs WHERE owner_id=$1 AND upload_key=$2",[owner,key])).rows[0];
    if(prior) {
      if(prior.media!==media)throw new NativeApiError(409,"key_conflict");
      if(!prior.original_hash)throw capacity();
      if(!prior.retained || prior.expires_at<=new Date())throw new NativeApiError(410,"expired");
      return {owner,id:prior.id as string,existing:true};
    }
    await checkInputCapacity(db,owner);
    const {rows:[row]}=await db.query("INSERT INTO birbcrew_ts.image_inputs(owner_id,upload_key,media) VALUES($1,$2,$3) RETURNING id",[owner,key,media]);
    return {id:row.id as string,owner,existing:false};
  });
  try {
    const chunks:Buffer[]=[],hasher=createHash("sha256");let bytes=0;
    const timer=setTimeout(()=>req.destroy(),10000);
    try {
      for await(const chunk of req.iterator({destroyOnReturn:false})) {
        bytes+=chunk.length;
        if(bytes>maxBytes)throw new NativeApiError(413,"request_too_large");
        hasher.update(chunk);
        if(!reservation.existing)chunks.push(chunk);
      }
    } finally {clearTimeout(timer);}
    const original=Buffer.concat(chunks),originalHash=hasher.digest("hex");
    const png=reservation.existing?undefined:await sanitize(original,media);
    return await auth.within(authorization,async(db,actor)=>{
      const ids=[actor.ownerId,reservation.id];
      if(png)await db.query(`UPDATE birbcrew_ts.image_inputs SET original_hash=$3,digest=$4,content=$5,reserved=$6,
        expires_at=now()+interval '1 hour' WHERE owner_id=$1 AND id=$2 AND original_hash IS NULL AND expires_at>now()`,
        [...ids,originalHash,hash(png),png,png.length]);
      const {rows:[r]}=await db.query("SELECT id,digest,original_hash,expires_at FROM birbcrew_ts.image_inputs WHERE owner_id=$1 AND id=$2 AND expires_at>now() AND content IS NOT NULL",ids);
      if(!r)throw new NativeApiError(410,"expired");
      if(r.original_hash!==originalHash)throw new NativeApiError(409,"key_conflict");
      return {id:r.id,digest:r.digest,expiresAt:r.expires_at.toISOString()};
    });
  } catch(error) {
    if(!reservation.existing)await auth.store.transaction(db=>db.query("DELETE FROM birbcrew_ts.image_inputs WHERE owner_id=$1 AND id=$2 AND original_hash IS NULL",[reservation.owner,reservation.id]));
    throw error;
  }
}

const historyPath = /^\/v1\/members\/([a-f0-9-]{36})\/images(?:\/([a-f0-9-]{36})(?:\/(cancel-batch|content))?)?$/;
const ownerScope = (owner:string)=>`s.configured AND (s.shared OR ${owner}=ANY(s.owner_ids))`;
const fresh = "m.seen_at >= clock_timestamp()-interval '90 seconds'";

export const readyImageModel = (owner:string)=>`${ownerScope(owner)} AND ${fresh} AND m.state='ready'`;

export async function availableImageModel(db:PoolClient, owner:string, profile:string) {
  const {rows:[model]}=await db.query(`SELECT m.* FROM birbcrew_ts.image_models m JOIN birbcrew_ts.image_sources s USING(source_id)
      WHERE m.profile=$2 AND ${readyImageModel("$1")} FOR SHARE OF m,s`,[owner,profile]);
  return model;
}

export function resolveSettings(action:z.infer<typeof imageAction>, input:z.infer<typeof imageRequest>) {
  const settings={...action.defaults,...input.settings};
  const valid = action.dimensions.some(d=>d.width===settings.width && d.height===settings.height)
    && ["steps","seed"].every(name=>{
      const key=name as "steps"|"seed", bounds=action[key], value=settings[key];
      return bounds ? value!==undefined && bounds.min<=value && value<=bounds.max : value===undefined;
    })
    && Buffer.byteLength(input.prompt)<=action.maxPromptBytes
    && (action.inputs ? input.inputIds.length>=action.inputs.min && input.inputIds.length<=action.inputs.max : !input.inputIds.length);
  if(!valid)throw new NativeApiError(400,"invalid_settings");
  return settings;
}

export async function listImageModels(db:PoolClient,owner:string) {
  const {rows}=await db.query(`SELECT m.profile,m.label,CASE WHEN ${fresh} THEN m.state ELSE 'offline' END AS state,
    m.reason,m.actions FROM birbcrew_ts.image_models m JOIN birbcrew_ts.image_sources s USING(source_id)
    WHERE ${ownerScope("$1")} ORDER BY m.label,m.profile`,[owner]);
  return {models:rows};
}

// Draw by rank from the available values so even a four-value range takes four draws.
export function candidateSeeds(range:{min:number;max:number},requested:number|undefined,previous:number[]){
  const available=range.max-range.min+1;
  const used:number[]=requested!==undefined && !previous.length?[requested]:[];
  while(used.length<4){
    let excluded=[...new Set([...used,...previous.filter(n=>n>=range.min && n<=range.max)])];
    if(excluded.length===available)excluded=[...used];
    let value=range.min+randomInt(available-excluded.length);
    for(const skip of excluded.sort((a,b)=>a-b))if(skip<=value)value++;
    used.push(value);
  }
  return used;
}

async function reserve(db:PoolClient,owner:string,incoming:number) {
  // Each owner can reclaim its own completed content once. At the global boundary,
  // other owners' pending work consumes at least its aggregate reserved bytes.
  const {rows:[q]}=await db.query(`WITH totals AS (SELECT owner_id,
    count(*) FILTER(WHERE finished_at IS NULL)::int AS pending,
    coalesce(sum(octet_length(content)),0) AS stored, sum(reserved) AS promises
    FROM birbcrew_ts.image_operations GROUP BY owner_id)
    SELECT coalesce(sum(pending),0)::int AS pending,
      coalesce(max(pending) FILTER(WHERE owner_id=$1),0)::int AS owned,
      coalesce(sum(greatest(stored,promises)) FILTER(WHERE owner_id<>$1),0)::float8 AS others,
      coalesce(max(promises) FILTER(WHERE owner_id=$1),0)::float8 AS promised
    FROM totals`,[owner]);
  if(q.pending+incoming>16 || q.owned+incoming>8 || q.promised+incoming*maxBytes>galleryLimits.ownerBytes ||
      q.others+q.promised+incoming*maxBytes>galleryLimits.globalBytes)throw capacity();
}

export async function imageRoute(db:PoolClient,owner:string,method:string|undefined,path:string,input:unknown,before?:unknown) {
  if(method==="GET" && path==="/v1/image-models")return {status:200,body:await listImageModels(db,owner)};
  const match=historyPath.exec(path);
  if(!match)return;
  const member=uuid.parse(match[1]),id=match[2] && uuid.parse(match[2]),action=match[3];
  if(method!=="GET")await admission(db,owner);
  const {rows:[binding]}=await db.query("SELECT profile FROM birbcrew_ts.members WHERE owner_id=$1 AND member_id=$2 AND engine='image'",[owner,member]);
  if(!binding)throw missing();
  const table="birbcrew_ts.image_operations",where="owner_id=$1 AND member_id=$2 AND request_id=$3";
  if(!id && method==="GET")return {status:200,body:{generations:(await db.query(`SELECT ${fields} FROM ${table}
      WHERE owner_id=$1 AND member_id=$2 AND batch_id IN
        (SELECT batch_id FROM ${table} WHERE owner_id=$1 AND member_id=$2 AND slot=0 AND
          ($3::uuid IS NULL OR (created_at,batch_id)<(SELECT created_at,batch_id FROM ${table} WHERE owner_id=$1 AND member_id=$2 AND request_id=$3 AND slot=0))
          ORDER BY created_at DESC,batch_id DESC LIMIT 16)
      ORDER BY created_at DESC,batch_id DESC,slot`,[owner,member,before===undefined?null:uuid.parse(before)])).rows}};
  if(!id && method==="POST") {
    const body=imageRequest.parse(input),digest=canonicalDigest({member,...body});
    const {rows:[prior]}=await db.query(`SELECT ${fields},recipe IS NULL AS expired,submitted_digest FROM ${table} WHERE owner_id=$1 AND request_id=$2`,[owner,body.id]);
    if(prior) {
      const {submitted_digest,expired,...result}=prior;
      if(submitted_digest!==digest)throw new NativeApiError(409,"key_conflict");
      if(expired)throw new NativeApiError(410,"expired");
      return {status:202,body:result};
    }
    let previousSeeds:number[]=[];
    let repeatRevision:string|undefined;
    if(body.parentBatch) {
      const {rows:[parent]}=await db.query(`SELECT recipe,revision FROM ${table} WHERE owner_id=$1 AND member_id=$2 AND batch_id=$3 AND slot=0`,
        [owner,member,body.parentBatch]);
      if(!parent?.recipe)throw new NativeApiError(410,"expired");
      if(!body.selectedCandidate){
        repeatRevision=parent.revision;
        Object.assign(body,parent.recipe);
        previousSeeds=(await db.query(`SELECT settings->>'seed' AS seed FROM ${table} WHERE owner_id=$1 AND batch_id=$2`,[owner,body.parentBatch])).rows.map(r=>Number(r.seed));
      }
    }
    if(body.operation==="iterate")body.operation="edit";
    if(body.operation==="repeat")throw new NativeApiError(410,"expired");
    if(body.selectedCandidate && (!body.parentBatch || body.operation!=="edit" || body.inputIds.length))throw new NativeApiError(400,"invalid_settings");
    const model=await availableImageModel(db,owner,binding.profile);
    if(!model || (repeatRevision!==undefined && repeatRevision!==model.revision))throw new NativeApiError(409,"selected_model_unavailable");
    const desc=imageActions.parse(model.actions)[body.operation];
    if(!desc)throw new NativeApiError(400,"invalid_settings");
    if(body.selectedCandidate){
      const {rows:[picture]}=await db.query(`SELECT content,digest FROM ${table} WHERE owner_id=$1 AND member_id=$2 AND batch_id=$3 AND request_id=$4 AND content IS NOT NULL FOR UPDATE`,[owner,member,body.parentBatch,body.selectedCandidate]);
      if(!picture)throw missing();
      if(!desc.inputs?.types.includes("image/png") || picture.content.length>desc.inputs.maxBytes)throw new NativeApiError(400,"invalid_settings");
      let {rows:[file]}=await db.query(`SELECT id FROM birbcrew_ts.image_inputs
        WHERE owner_id=$1 AND digest=$2 AND media='image/png' AND content IS NOT NULL LIMIT 1 FOR UPDATE`,[owner,picture.digest]);
      if(!file){
        await checkInputCapacity(db,owner);
        ({rows:[file]}=await db.query(`INSERT INTO birbcrew_ts.image_inputs(owner_id,upload_key,media,original_hash,digest,content,reserved)
          VALUES($1,gen_random_uuid(),'image/png',$2,$2,$3,$4) RETURNING id`,[owner,picture.digest,picture.content,picture.content.length]));
      }
      body.inputIds=[file.id];
    }
    const settings=resolveSettings(desc,body);
    const range=desc.seed;
    if(range ? range.max-range.min<3 : !desc.backendRandomness)throw new NativeApiError(409,"selected_model_unavailable");
    const seeds=range?candidateSeeds(range,body.settings.seed,previousSeeds):[];
    const ids=[body.id,randomUUID(),randomUUID(),randomUUID()];
    await reserve(db,owner,ids.length);
    let result;
    for(const [slot,id] of ids.entries()){
      const {rows:[child]}=await db.query(`INSERT INTO ${table}
        (owner_id,member_id,request_id,submitted_digest,source_id,backend_id,model_id,revision,action,prompt,settings,state,batch_id,slot,parent_batch,selected_candidate,recipe,candidate_ids)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'waiting',$12,$13,$14,$15,$16,$17) RETURNING ${fields}`,
        [owner,member,id,digest,model.source_id,model.backend_id,model.model_id,model.revision,body.operation,null,
        {...settings,seed:seeds[slot]},body.id,slot,body.parentBatch,body.selectedCandidate,slot===0?{operation:body.operation,prompt:body.prompt,settings,inputIds:body.inputIds}:null,ids]);
      if(slot===0)result=child;
    }
    let total=0;
    for(const [index,inputId] of body.inputIds.entries()) {
      const {rows:[file]}=await db.query(`SELECT media,reserved FROM birbcrew_ts.image_inputs
        WHERE owner_id=$1 AND id=$2 AND (expires_at>now() OR $3) AND content IS NOT NULL FOR UPDATE`,[owner,inputId,Boolean(body.parentBatch)]);
      if(!file)throw missing();
      total+=file.reserved;
      if(!desc.inputs?.types.includes(file.media) || file.reserved>desc.inputs.maxBytes || total>32*1024**2)
        throw new NativeApiError(400,"invalid_settings");
      for(const id of ids)await db.query("INSERT INTO birbcrew_ts.image_pins VALUES($1,$2,$3,$4)",[owner,id,index,inputId]);
    }
    return {status:202,body:result};
  }
  if(!id)return;
  const ids=[owner,member,id];
  if(method==="DELETE" && action==="content") {
    const result=await db.query(`UPDATE ${table} SET content=NULL WHERE ${where} AND state='succeeded'`,ids);
    if(!result.rowCount)throw missing();
  }else if(method==="POST" && action==="cancel-batch") {
    z.strictObject({}).parse(input);
    await db.query(`UPDATE ${table} SET cancel_requested=true,
      state=CASE WHEN send_intent IS NULL THEN 'cancelled' ELSE 'cancel_requested' END,
      finished_at=CASE WHEN send_intent IS NULL THEN clock_timestamp() END,
      lease=CASE WHEN send_intent IS NOT NULL THEN lease END,
      lease_until=CASE WHEN send_intent IS NOT NULL THEN lease_until END,
      reserved=CASE WHEN send_intent IS NULL THEN 0 ELSE reserved END,
      prompt=CASE WHEN send_intent IS NULL THEN NULL ELSE prompt END
      WHERE owner_id=$1 AND member_id=$2 AND batch_id=$3 AND finished_at IS NULL`,ids);
    await db.query(`DELETE FROM birbcrew_ts.image_pins p USING ${table} o WHERE
      (p.owner_id,p.request_id)=(o.owner_id,o.request_id) AND o.owner_id=$1 AND o.member_id=$2 AND o.batch_id=$3 AND o.finished_at IS NOT NULL`,ids);
  }else if(method!=="GET" || action)return;
  const {rows:[op]}=await db.query(`SELECT ${fields} FROM ${table} WHERE ${where}`,ids);
  if(!op)throw missing();
  return {status:200,body:op};
}

export async function content(db:PoolClient,owner:string,member:string,id:string):Promise<Buffer>{
  const {rows:[op]}=await db.query("SELECT content FROM birbcrew_ts.image_operations WHERE owner_id=$1 AND member_id=$2 AND request_id=$3",[owner,uuid.parse(member),uuid.parse(id)]);
  if(!op?.content)throw missing();
  return op.content;
}
