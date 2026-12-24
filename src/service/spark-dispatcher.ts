import {readFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {Pool} from "pg";
import {openSparkLlama} from "@operatorworks/switchboard/spark/llama";
import {canonicalDigest} from "./canonical-json.ts";
import {sparkImage,type ImageAdapter} from "@operatorworks/switchboard/spark/image";
import {MemberStore} from "./store.ts";
import {sanitize,hash} from "./spark-images.ts";

export async function sweepSpark(store:MemberStore) {
  await store.transaction(async db=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('spark-model-catalog',0))");
    const ready=(await db.query("SELECT 1 FROM birbcrew_ts.spark_profiles WHERE model='qwen4-code' AND valid_until>now()")).rowCount;
    const descriptor={engine:"llama.cpp",modelId:"qwen4-code",provider:"spark-local",protocol:"openai-completions",profileId:"spark-qwen4-code"};
    await db.query(`INSERT INTO birbcrew_ts.model_readiness(profile_id,descriptor) VALUES($1,$2) ON CONFLICT(profile_id)
      DO UPDATE SET descriptor=excluded.descriptor,checked_at=now()`,[descriptor.profileId,{...descriptor,descriptorDigest:canonicalDigest(descriptor),
      readiness:ready?"ready":"catalog_unavailable",checkedAt:new Date().toISOString()}]);
    await db.query("UPDATE birbcrew_ts.spark_operations SET state='indeterminate',reserved=0,lease=NULL WHERE deadline<=now() AND state IN ('queued','running')");
    await db.query("DELETE FROM birbcrew_ts.spark_pins p USING birbcrew_ts.spark_operations o WHERE (p.owner_id,p.operation_id)=(o.owner_id,o.id) AND o.expires_at<=now()");
    await db.query("UPDATE birbcrew_ts.spark_operations SET state='expired',request=NULL,content=NULL,digest=NULL,reserved=0 WHERE expires_at<=now() AND state<>'expired'");
    await db.query("DELETE FROM birbcrew_ts.spark_chats WHERE expires_at<=now()");
    await db.query("DELETE FROM birbcrew_ts.spark_operations WHERE expires_at<=now()-interval '24 hours'");
    await db.query(`UPDATE birbcrew_ts.spark_inputs i SET reserved=0,content=NULL WHERE i.expires_at<=now() AND content IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.spark_pins p WHERE (p.owner_id,p.input_id)=(i.owner_id,i.id))`);
    await db.query("DELETE FROM birbcrew_ts.spark_inputs WHERE (original_hash IS NULL AND expires_at<=now()) OR (reserved=0 AND expires_at<=now()-interval '24 hours')");
  });
}
export async function dispatchSpark(store:MemberStore,image:ImageAdapter,llama:ReturnType<typeof openSparkLlama>,signal:AbortSignal) {
  const op=await store.transaction(async db=>{
    const admission=await db.query("SELECT 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE");
    if(!admission.rowCount)return;
    const {rows:[r]}=await db.query(`WITH candidate AS (SELECT worker_id FROM birbcrew_ts.spark_operations
      WHERE ((state IN ('queued','running') AND deadline>now()) OR ack_pending)
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE birbcrew_ts.spark_operations o SET lease=gen_random_uuid(),lease_until=now()+interval '40 seconds',
      state=CASE WHEN o.state='queued' THEN 'running' ELSE o.state END
      FROM candidate c WHERE o.worker_id=c.worker_id RETURNING o.*`);
    if(!r)return;
    const {rows}=await db.query("SELECT i.content FROM birbcrew_ts.spark_pins p JOIN birbcrew_ts.spark_inputs i ON (p.owner_id,p.input_id)=(i.owner_id,i.id) WHERE p.owner_id=$1 AND p.operation_id=$2 ORDER BY p.position",[r.owner_id,r.id]);
    return {...r,inputs:rows.map(row=>row.content)};
  });
  if(!op)return false;
  const ids=[op.worker_id,op.lease];
  const isChat=op.model==="qwen4-code";
  const adapter=isChat?llama:image;
  if(op.ack_pending){
    const ack=await adapter.acknowledge(op.worker_id,signal);
    if(ack.kind==="ok")await store.transaction(db=>db.query("UPDATE birbcrew_ts.spark_operations SET ack_pending=false,lease=NULL,lease_until=NULL WHERE worker_id=$1 AND lease=$2",ids));
    return true;
  }
  const deadline=op.deadline.getTime()-Date.now();
  if(deadline<=0)return true;
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(deadline)]);
  const cancelled=isChat && (await store.pool.query("SELECT cancelled FROM birbcrew_ts.spark_turns WHERE owner_id=$1 AND id=$2",[op.owner_id,op.id])).rows[0]?.cancelled;
  // Poll before sending bytes. The worker refuses conflicting digests and never
  // dispatches an existing UUID again, even after losing its acceptance reply.
  let status=cancelled?await llama.cancel(op.worker_id,bounded):await adapter.status(op.worker_id,bounded);
  if(!cancelled && status.kind==="error" && status.error.code==="native-failure"){
    status=isChat?await llama.submit(op.worker_id,op.request.messages,bounded)
      :await image.submit(op.worker_id,{model:op.model,operation:op.request.operation,prompt:op.request.prompt,
        size:op.size,steps:op.steps,seed:Number(op.seed),inputs:op.inputs},bounded);
  }
  let terminal:string|null=null;
  let bytes:Buffer|null=null;
  let answer:string|null=null;
  if(status.kind==="ok"){
    if(status.value==="succeeded"){
      if(isChat){
        const result=await llama.result(op.worker_id,bounded);
        if(result.kind==="ok"){answer=result.value;terminal="succeeded";}
      }else{
        const result=await image.result(op.worker_id,bounded);
        if(result.kind==="ok"){
          try {
            bytes=await sanitize(Buffer.from(result.value),"image/png",op.size);
            terminal="succeeded";
          }catch{terminal="failed";}
        }
      }
    }else if(status.value==="failed" || status.value==="cancelled")terminal="failed";
    else if(["indeterminate","expired","acknowledged"].includes(status.value))terminal="indeterminate";
  }else if(status.error.code==="invalid-input" || status.error.code==="unsupported")terminal="failed";
  await store.transaction(async db=>{
    if(terminal && isChat){
      const {rows:[current]}=await db.query("SELECT state FROM birbcrew_ts.spark_operations WHERE worker_id=$1 AND lease=$2 AND deadline>now() AND state='running' FOR UPDATE",ids);
      if(!current)return;
      const turn=(await db.query("SELECT cancelled FROM birbcrew_ts.spark_turns WHERE owner_id=$1 AND id=$2 FOR UPDATE",[op.owner_id,op.id])).rows[0];
      if(!turn)return;
      if(turn.cancelled){terminal="failed";answer=null;}
      await db.query("UPDATE birbcrew_ts.spark_turns SET assistant_text=$3 WHERE owner_id=$1 AND id=$2",[op.owner_id,op.id,answer]);
    }
    if(terminal){const completed=await db.query(`UPDATE birbcrew_ts.spark_operations SET state=$3,content=$4,digest=$5,reserved=$6,
        ack_pending=$7,lease=NULL,lease_until=NULL WHERE worker_id=$1 AND lease=$2 AND state='running' AND deadline>now()`,
      [...ids,terminal,bytes,bytes?hash(bytes):null,bytes?.length??0,status.kind==="ok"]);
      if(!completed.rowCount)throw Error("dispatch lease expired");
    }else await db.query("UPDATE birbcrew_ts.spark_operations SET lease=NULL,lease_until=now()+interval '1 second' WHERE worker_id=$1 AND lease=$2",ids);
  });
  return true;
}

if(import.meta.main){
  const env=process.env;
  const controller=new AbortController();
  process.once("SIGTERM",()=>controller.abort());process.once("SIGINT",()=>controller.abort());
  const [ca,cert,key]=await Promise.all([env.OP_SPARK_CA,env.OP_SPARK_CLIENT_CERT,env.OP_SPARK_CLIENT_KEY].map(path=>readFile(path!)));
  const options={origin:env.OP_SPARK_ORIGIN!,ca,cert,key};
  const adapter=await sparkImage.open(options,controller.signal),llama=openSparkLlama(options);
  if(adapter.kind!=="ok")throw Error("invalid worker configuration");
  if(!env.DATABASE_URL)throw Error("dispatcher database required");
  const pool=new Pool({connectionString:env.DATABASE_URL}),store=new MemberStore(pool);
  let sweep=0;
  try {
    while(!controller.signal.aborted){
      try {
        if(Date.now()>=sweep){await sweepSpark(store);sweep=Date.now()+15000;}
        await dispatchSpark(store,adapter.value,llama,controller.signal);
      }catch{process.stderr.write("Dispatcher temporarily unavailable\n");}
      await delay(500);
    }
  }finally{await adapter.value.close();await llama.close();await pool.end();}
}
