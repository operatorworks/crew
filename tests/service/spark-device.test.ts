import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import sharp from "sharp";
import {nativeDatabase,enrolled} from "./native-fixtures.ts";
import {createDeviceGateway} from "../../src/service/device-api.ts";
import {hash} from "../../src/service/spark-images.ts";
import {sweepSpark} from "../../src/service/spark-dispatcher.ts";

test("paired image admission authenticates uploads, preserves retry identity and scopes binary reads",async t=>{
  const {store,pool,auth}=await nativeDatabase(t);await store.migrate();
  const a=await enrolled(auth),b=await enrolled(auth),same=await enrolled(auth,a.ownerId);
  const server=createDeviceGateway(store);server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
  const addr=server.address();assert.ok(addr && typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  const call=(path:string,authorization:string,opts:RequestInit={})=>fetch(base+"/v1/"+path,{...opts,headers:{authorization,...opts.headers}});
  const png=await sharp(randomBytes(720*720*3),{raw:{width:720,height:720,channels:3}}).png().toBuffer();
  assert.ok(png.length>1024*1024);
  const upload=(key:string,token:string,data:Buffer)=>call("image-inputs",token,{method:"POST",headers:{"idempotency-key":key,"content-type":"image/png"},body:new Uint8Array(data)});
  const key=randomUUID();
  assert.equal((await upload(key,"",png)).status,401);
  const first=await upload(key,a.header,png);assert.equal(first.status,201);
  const receipt=await first.json();
  assert.deepEqual(await (await upload(key,same.header,png)).json(),receipt);
  assert.equal((await upload(key,same.header,Buffer.from("changed"))).status,409);
  const id=randomUUID();
  const submit=(owner:string,body:unknown)=>call("image-generations",owner,{method:"POST",body:JSON.stringify(body)});
  const body={id,operation:"generate",model:"z-image-turbo",prompt:"cup"};
  assert.equal((await submit(a.header,body)).status,503);
  await pool.query("INSERT INTO birbcrew_ts.spark_profiles VALUES('z-image-turbo',ARRAY[512],8,8,now()+interval '1 minute')");
  const accepted=await submit(a.header,body);assert.equal(accepted.status,202);
  const status=await accepted.json();assert.equal((await (await submit(same.header,body)).json()).seed,status.seed);
  assert.equal((await submit(a.header,{...body,seed:status.seed})).status,409);
  assert.equal((await submit(a.header,{...body,id:randomUUID()})).status,429);
  await pool.query("UPDATE birbcrew_ts.spark_operations SET state='succeeded',content=$2,reserved=$3,digest=$4 WHERE id=$1",[id,png,png.length,hash(png)]);
  const path="image-generations/"+id+"/content";
  assert.equal((await call(path,b.header)).status,404);
  const result=await call(path,same.header);assert.equal(result.headers.get("content-type"),"image/png");
  assert.deepEqual(Buffer.from(await result.arrayBuffer()),png);
  await pool.query("UPDATE birbcrew_ts.spark_operations SET expires_at=now()-interval '1 second'");
  await sweepSpark(store);
  assert.equal((await call(path,a.header)).status,410);
  assert.equal((await call(path,b.header)).status,404);
});

test("code turns serialize versions, retain cancelled state and reject foreign conversation IDs",async t=>{
  const {store,pool,auth}=await nativeDatabase(t);
  const {codeRoute}=await import("../../src/service/spark-chats.ts");
  const actor=await enrolled(auth),other=await enrolled(auth);
  const route=(who:string,method:string,path:string,input?:unknown)=>store.transaction(db=>codeRoute(db,who,method,path,input));
  await pool.query("INSERT INTO birbcrew_ts.spark_profiles VALUES('qwen4-code',ARRAY[]::integer[],1,1,now()+interval '1 minute')");
  await sweepSpark(store);
  const base="/v1/code-conversations", id=randomUUID(), url=base+"/"+id,turn={id:randomUUID(),version:0,text:"hello"};
  assert.equal((await route(actor.ownerId,"POST",base,{id,profile:"spark-qwen4-code"}))?.status,201);
  await assert.rejects(route(other.ownerId,"GET",url),/not_found/);
  const accepted=await route(actor.ownerId,"POST",url+"/turns",turn);
  assert.deepEqual(await route(actor.ownerId,"POST",url+"/turns",turn),accepted);
  await assert.rejects(route(actor.ownerId,"POST",url+"/turns",{...turn,id:randomUUID()}),/version_conflict/);
  const cancel=await route(actor.ownerId,"POST",url+"/turns/"+turn.id+"/cancel",{});
  assert.equal((cancel?.body as {status:string}).status,"cancelled");
});

test("a new dispatcher recovers a lost worker acceptance and retries acknowledgment after durable commit",async t=>{
  const {store,pool}=await nativeDatabase(t);
  const {dispatchSpark}=await import("../../src/service/spark-dispatcher.ts");
  const {sparkImage}=await import("@operatorworks/switchboard/spark/image");
  const {openSparkLlama}=await import("@operatorworks/switchboard/spark/llama");
  const options={origin:"https://localhost",ca:Buffer.from("fixture"),cert:Buffer.from("fixture"),key:Buffer.from("fixture")};
  const signal=new AbortController().signal;
  const opened=await sparkImage.open(options,signal);
  assert.equal(opened.kind,"ok");
  const llama=openSparkLlama(options);
  t.after(async()=>{await opened.value.close();await llama.close();});
  const op=randomUUID();
  await pool.query("INSERT INTO birbcrew_ts.spark_operations(owner_id,id,request_hash,model,request,state,seed,size,steps) VALUES('fixture',$1,'hash','z-image-turbo',$2,'queued',42,512,8)",[op,{operation:"generate",prompt:"cup"}]);
  const png=await sharp({create:{width:512,height:512,channels:3,background:"red"}}).png().toBuffer();
  let submitted="",submits=0,acks=0;
  const adapter:typeof opened.value={...opened.value,
    async status(id){return submitted===id?{kind:"ok",value:"succeeded"}:{kind:"error",error:{code:"native-failure",message:"unknown"}};},
    async submit(id){submitted=id;submits++;throw Error("lost acceptance");},
    async result(id){assert.equal(id,submitted);return {kind:"ok",value:png};},
    async acknowledge(id){
      acks++;assert.equal(id,submitted);
      const stored=(await pool.query("SELECT state,digest FROM birbcrew_ts.spark_operations WHERE id=$1",[op])).rows[0];
      assert.equal(stored.state,"succeeded");assert.match(stored.digest,/^[a-f0-9]{64}$/);
      if(acks===1)throw Error("lost acknowledgment");
      return {kind:"ok",value:"acknowledged"};
    },
  };
  const expireLease=()=>pool.query("UPDATE birbcrew_ts.spark_operations SET lease_until=now()-interval '1 second' WHERE id=$1",[op]);
  await assert.rejects(dispatchSpark(store,adapter,llama,signal),/lost acceptance/);
  await expireLease();
  assert.equal(await dispatchSpark(store,adapter,llama,signal),true);
  await assert.rejects(dispatchSpark(store,adapter,llama,signal),/lost acknowledgment/);
  await expireLease();
  assert.equal(await dispatchSpark(store,adapter,llama,signal),true);
  assert.equal(await dispatchSpark(store,adapter,llama,signal),false);
  assert.equal(submits,1);assert.equal(acks,2);
});
