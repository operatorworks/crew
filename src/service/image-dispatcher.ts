import {summarizeNext} from "./image-summaries.ts";
import sharp from "sharp";
import {Pool,type PoolClient} from "pg";
import {setTimeout as sleep} from "node:timers/promises";
import {z} from "zod";
import {imageActions} from "@birbcrew/client/contract";
import {MemberStore} from "./store.ts";
import {exchange,poll,sources,configureSources,type ImageSource} from "./image-source.ts";
import {hash,sanitize,admission,readyImageModel,availableImageModel,galleryLimits,lockImageCapacity,resolveSettings} from "./member-images.ts";
import {canonical} from "./canonical-json.ts";

const reply=z.object({
  installation:z.uuid(),generation:z.number().int().positive(),id:z.uuid(),
  state:z.enum(["unknown","accepted","launching","running","failed","not_started","cancelled","indeterminate","succeeded"]),
  reason:z.literal("resource_exhausted").optional(),
  digest:z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const table="birbcrew_ts.image_operations";
async function finish(db:PoolClient,execution:string,lease:string,state:string,evidence:string,content:Buffer|null=null) {
  const {rows:[row]}=await db.query(`UPDATE ${table} SET state=$3,evidence=$4,thumbnail=$7,content=$5,digest=$6,reserved=0,
    ack_pending=$5::bytea IS NOT NULL,finished_at=clock_timestamp(),lease=NULL,lease_until=NULL,prompt=NULL
    WHERE execution_id=$1 AND lease=$2 AND finished_at IS NULL RETURNING owner_id,request_id,batch_id`,
    [execution,lease,state,evidence,content,content&&hash(content),content && (await sharp(content).resize(96,96,{fit:"inside"}).jpeg({quality:65}).toBuffer()).toString("base64")]);
  if(!row)return;
  await db.query("DELETE FROM birbcrew_ts.image_pins WHERE owner_id=$1 AND request_id=$2",[row.owner_id,row.request_id]);
  if(evidence==="resource_exhausted"){
    await db.query(`UPDATE ${table} SET state='failed',evidence='batch_resource_exhausted',reserved=0,
      finished_at=now(),prompt=NULL,lease=NULL,lease_until=NULL
      WHERE owner_id=$1 AND batch_id=$2 AND finished_at IS NULL AND send_intent IS NULL`,[row.owner_id,row.batch_id]);
  }
  if(!content)return;
  // The other owners' promises may already be backed by their own pictures.
  // Preserve precisely that reserved capacity when choosing this owner's evictions.
  const {rows:[limits]}=await db.query(`WITH owners AS (
    SELECT owner_id,coalesce(sum(octet_length(content)),0) AS stored,sum(reserved) AS promises,count(content) AS pictures
      FROM ${table} GROUP BY owner_id)
    SELECT coalesce(sum(greatest(stored,promises)) FILTER(WHERE owner_id<>$1),0)::float8 AS others,
      max(stored) FILTER(WHERE owner_id=$1)::float8 AS owned,
      max(pictures) FILTER(WHERE owner_id=$1)::int AS pictures FROM owners`,[row.owner_id]);
  const {rows}=await db.query(`SELECT request_id,octet_length(content) AS bytes FROM ${table} WHERE owner_id=$1
    AND batch_id<>$2 AND content IS NOT NULL ORDER BY finished_at,request_id`,[row.owner_id,row.batch_id]);
  for(const old of rows){
    if(limits.others+limits.owned<=galleryLimits.globalBytes && limits.owned<=galleryLimits.ownerBytes && limits.pictures<=galleryLimits.ownerPictures)break;
    await db.query(`UPDATE ${table} SET content=NULL WHERE owner_id=$1 AND request_id=$2`,[row.owner_id,old.request_id]);
    limits.owned-=old.bytes;limits.pictures--;
  }
  if(limits.others+limits.owned>galleryLimits.globalBytes)throw Error("output reservation lost");
}

export async function dispatch(store:MemberStore,source:ImageSource,send=exchange) {
  const op=await store.transaction(async db=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["image-claim:"+source.id]);
    const {rows:[op]}=await db.query(`SELECT * FROM ${table} o WHERE source_id=$1 AND (finished_at IS NULL OR ack_pending)
      AND NOT EXISTS(SELECT FROM ${table} busy WHERE busy.source_id=o.source_id AND busy.execution_id<>o.execution_id
        AND busy.finished_at IS NULL AND (busy.send_intent IS NOT NULL OR busy.lease IS NOT NULL))
      AND (ack_pending OR send_intent IS NOT NULL OR lease IS NOT NULL OR deadline<=clock_timestamp()
        OR EXISTS(SELECT FROM birbcrew_ts.image_models m JOIN birbcrew_ts.image_sources s USING(source_id)
          WHERE (m.source_id,m.backend_id,m.model_id)=(o.source_id,o.backend_id,o.model_id) AND ${readyImageModel("o.owner_id")}))
      AND (lease_until IS NULL OR lease_until<clock_timestamp()) ORDER BY (send_intent IS NOT NULL OR lease IS NOT NULL) DESC,
      created_at,batch_id,slot LIMIT 1 FOR UPDATE`,[source.id]);
    if(!op)return;
    const {rows:[claim]}=await db.query(`UPDATE ${table} SET lease=gen_random_uuid(),lease_until=now()+interval '15 seconds'
      WHERE execution_id=$1 RETURNING lease`,[op.execution_id]);
    return {...op,...claim};
  });
  if(!op)return;
  const path="/v1/operations/"+op.execution_id;
  const settle=(state:string,evidence:string,content:Buffer|null=null)=>store.transaction(async db=>{
    await admission(db,op.owner_id);
    await finish(db,op.execution_id,op.lease,state,evidence,content);
  });
  const header=(installation:string,generation:number)=>({"Journal-Installation":installation,"Journal-Generation":String(generation)});
  // Read the installed journal before attempting acknowledgment. A retired journal
  // cannot hold a result for this execution, even though our local picture remains valid.
  if(op.ack_pending){
    const current=reply.parse(JSON.parse((await send(source,"GET",path)).toString()));
    if(current.id!==op.execution_id)throw Error("incorrect source operation");
    if(op.backend_id===source.backend && current.installation===op.installation && current.generation==op.generation && current.state!=="unknown"){
      if(current.digest!==op.execution_digest || current.state!=="succeeded")throw Error("unexpected acknowledgment target");
      const ack=reply.parse(JSON.parse((await send(source,"POST",path+"/ack",header(op.installation,op.generation))).toString()));
      if(ack.id!==op.execution_id || ack.installation!==op.installation || ack.generation!=op.generation ||
        ack.state!=="succeeded" || ack.digest!==op.execution_digest)throw Error("acknowledgment not confirmed");
    }
    await store.transaction(db=>db.query(`UPDATE ${table} SET ack_pending=false,lease=NULL,lease_until=NULL WHERE execution_id=$1 AND lease=$2`,[op.execution_id,op.lease]));
    return;
  }
  if(op.backend_id!==source.backend)return settle(op.send_intent?"indeterminate":"failed","backend_changed");
  if(op.deadline.getTime()<Date.now()){
    return settle(op.send_intent?"indeterminate":"failed",op.send_intent?"reconciliation_timeout":"not_started");
  }
  let status:z.infer<typeof reply>;
  try {status=reply.parse(JSON.parse((await send(source,"GET",path)).toString()));}
  catch(error){
    await store.transaction(db=>db.query(`UPDATE ${table} SET lease=NULL WHERE execution_id=$1 AND lease=$2 AND send_intent IS NULL`,[op.execution_id,op.lease]));
    throw error;
  }
  if(status.id!==op.execution_id)throw Error("incorrect source operation");
  if(op.installation && (op.installation!==status.installation || op.generation!=status.generation))
    return settle("indeterminate","journal_changed");
  const headers=header(status.installation,status.generation);
  if(status.state==="unknown"){
    if(status.digest!==undefined)throw Error("invalid unknown status");
    if(op.cancel_requested) {
      // An old PUT may still be in flight. Only an authenticated tombstone is conclusive.
      await send(source,"POST",path+"/cancel",{...headers,"Operation-Digest":op.execution_digest});
      return;
    }
    const body=await store.transaction(async db=>{
      await admission(db,op.owner_id);
      const {rows:[cur]}=await db.query(`SELECT *, (SELECT b.recipe->>'prompt' FROM ${table} b WHERE b.owner_id=c.owner_id AND b.request_id=c.batch_id) AS recipe_prompt,birbcrew_ts.image_profile(source_id,backend_id,model_id) AS profile
        FROM ${table} c WHERE execution_id=$1 AND lease=$2 AND finished_at IS NULL
        AND NOT cancel_requested AND deadline>clock_timestamp() FOR UPDATE`,[op.execution_id,op.lease]);
      if(!cur)return;
      const open=cur.send_intent ? {rowCount:1} : await db.query("SELECT FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
      if(!open.rowCount)return;
      const model=await availableImageModel(db,cur.owner_id,cur.profile);
      if(!model)return;
      if(model.revision!==cur.revision && !cur.send_intent){
        await finish(db,cur.execution_id,op.lease,"failed","revision_changed");
        return;
      }
      const {rows}=await db.query(`SELECT i.id,i.content,i.media,i.reserved FROM birbcrew_ts.image_pins p JOIN birbcrew_ts.image_inputs i
        ON (i.owner_id,i.id)=(p.owner_id,p.input_id) WHERE p.owner_id=$1 AND p.request_id=$2 ORDER BY p.position`,[cur.owner_id,cur.request_id]);
      const act=imageActions.parse(model.actions)[cur.action as "generate"|"edit"];
      try {
        if(!act || rows.some(f=>!act.inputs?.types.includes(f.media) || f.reserved>act.inputs.maxBytes))throw Error();
        const effective=resolveSettings(act,{id:cur.request_id,operation:cur.action,prompt:cur.recipe_prompt,settings:cur.settings,inputIds:rows.map(f=>f.id)});
        if(canonical(effective)!==canonical(cur.settings))throw Error();
      }catch{
        await finish(db,cur.execution_id,op.lease,"failed","invalid_settings");
        return;
      }
      const bytes=Buffer.from(canonical({model:cur.model_id,action:cur.action,prompt:cur.recipe_prompt,settings:cur.settings,inputs:rows.map(f=>f.content.toString("base64"))}));
      await db.query(`UPDATE ${table} SET send_intent=coalesce(send_intent,clock_timestamp()),installation=$3,generation=$4,
        execution_digest=$5,deadline=CASE WHEN send_intent IS NULL THEN clock_timestamp()+interval '12 minutes' ELSE deadline END
        WHERE execution_id=$1 AND lease=$2`,[cur.execution_id,op.lease,status.installation,status.generation,hash(bytes)]);
      return bytes;
    });
    if(body)await send(source,"PUT",path,{...headers,"Operation-Digest":hash(body)},body);
  }else if(!op.send_intent || status.digest!==op.execution_digest){
    return settle("indeterminate","identity_mismatch");
  }else if(status.state==="succeeded"){
    const png=await send(source,"GET",path+"/result",headers,undefined,8388608);
    const content=await sanitize(png,"image/png",op.settings);
    return settle("succeeded","result_verified",content);
  }else if(["failed","indeterminate","cancelled","not_started"].includes(status.state)){
    return settle(status.state==="not_started"?"failed":status.state,status.state==="failed" ? status.reason ?? status.state : status.state);
  }else if(op.cancel_requested){
    await send(source,"POST",path+"/cancel",{...headers,"Operation-Digest":op.execution_digest});
  }else if(status.state==="running"){
    await store.transaction(db=>db.query(`UPDATE ${table} SET state='running' WHERE execution_id=$1 AND lease=$2
      AND NOT cancel_requested AND finished_at IS NULL`,[op.execution_id,op.lease]));
  }
  await store.transaction(db=>db.query(`UPDATE ${table} SET lease=CASE WHEN send_intent IS NULL THEN NULL ELSE lease END,lease_until=clock_timestamp()+interval '1 second' WHERE execution_id=$1 AND lease=$2`,[op.execution_id,op.lease]));
}

export async function sweepImages(store:MemberStore) {
  await store.transaction(async db=>{
    await lockImageCapacity(db);
    await db.query(`UPDATE ${table} SET state=CASE WHEN send_intent IS NULL THEN 'failed' ELSE 'indeterminate' END,
      evidence=CASE WHEN send_intent IS NULL THEN 'not_started' ELSE 'reconciliation_timeout' END,
      finished_at=clock_timestamp(),reserved=0,lease=NULL,lease_until=NULL,prompt=NULL
      WHERE finished_at IS NULL AND deadline<=clock_timestamp()`);
    await db.query(`DELETE FROM birbcrew_ts.image_pins p USING ${table} o
      WHERE (p.owner_id,p.request_id)=(o.owner_id,o.request_id) AND o.finished_at IS NOT NULL`);
    await db.query(`UPDATE ${table} root SET recipe=NULL WHERE recipe IS NOT NULL AND NOT EXISTS
      (SELECT FROM ${table} c WHERE c.owner_id=root.owner_id AND c.batch_id=root.batch_id AND
        (c.finished_at IS NULL OR c.content IS NOT NULL OR c.finished_at>now()-interval '48 hours'))`);
    await db.query(`DELETE FROM birbcrew_ts.image_inputs i WHERE expires_at<=clock_timestamp() AND NOT EXISTS(SELECT FROM ${table} o WHERE o.owner_id=i.owner_id AND (o.recipe->'inputIds') ? i.id::text) AND NOT EXISTS(
      SELECT FROM birbcrew_ts.image_pins p WHERE p.owner_id=i.owner_id AND p.input_id=i.id)`);
  });
}

async function loop(fn:()=>Promise<unknown>,ms:number,signal:AbortSignal){
  while(!signal.aborted){
    try{await fn();}catch{process.stderr.write("Image source temporarily unavailable\n");}
    await sleep(ms,undefined,{signal}).catch(()=>{});
  }
}
if(import.meta.main){
  const configured=await sources(process.env.CREW_IMAGE_SOURCES!);
  if(!process.env.DATABASE_URL)throw Error("dispatcher database required");
  const pool=new Pool({connectionString:process.env.DATABASE_URL}),store=new MemberStore(pool);
  const controller=new AbortController();
  process.once("SIGTERM",()=>controller.abort());process.once("SIGINT",()=>controller.abort());
  try{
    await configureSources(store,configured);
    await Promise.all([loop(()=>summarizeNext(store,process.env.CREW_IMAGE_SUMMARY_ROUTE),15000,controller.signal),loop(()=>sweepImages(store),15000,controller.signal), ...configured.flatMap(s=>[loop(()=>poll(store,s),15000,controller.signal),loop(()=>dispatch(store,s),500,controller.signal)])]);
  }finally{await pool.end();}
}
