import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import sharp from "sharp";
import {nativeDatabase,enrolled} from "./native-fixtures.ts";
import {createDeviceGateway} from "../../src/service/device-api.ts";
import {hash,candidateSeeds} from "../../src/service/member-images.ts";
import {dispatch} from "../../src/service/image-dispatcher.ts";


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
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('test',true,'{}',true)");
  const actions={generate:{backendRandomness:true,dimensions:[{width:96,height:64}],defaults:{width:96,height:64},maxPromptBytes:200}};
  const {rows:[model]}=await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
    VALUES('test','fake','generic','Fixture','ready',$1,'rev',now()) RETURNING profile`,[actions]);
  const create={engine:"image",displayName:"Pictures",requestId:randomUUID(),profile:model.profile};
  const post=(path:string,body:unknown,token=a.header)=>call(path,token,{method:"POST",body:JSON.stringify(body)});
  const created=await post("members",create);assert.equal(created.status,201);
  const member=(await created.json()).memberId;
  const second=(await (await post("members",{...create,requestId:randomUUID()})).json()).memberId;
  const history="members/"+member+"/images",id=randomUUID();
  const body={id,prompt:"test",operation:"generate",settings:{},inputIds:[]};
  assert.equal((await post(history,body)).status,202);
  assert.equal((await post("members/"+second+"/images",body)).status,409);
  assert.equal((await call(history,b.header)).status,404);
  const firstPage=await (await call(history,a.header)).json();
  assert.equal(firstPage.generations.length,4);
  assert.deepEqual((await (await call(history+"?before="+id,a.header)).json()).generations,[]);
  assert.equal((await call(history+"?bad=1",a.header)).status,400);
  const source={id:"test",backend:"fake",origin:"https://fixture.invalid",scope:"shared" as const,ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
  const sent=new Map<string,string>();
  let remoteState="running";
  const installation=randomUUID(), picture=await sharp({create:{width:96,height:64,channels:3,background:"red"}}).png().toBuffer();
  const expire=()=>pool.query("UPDATE birbcrew_ts.image_operations SET lease_until=now()-interval '1 second'");
  await assert.rejects(dispatch(store,source,async()=>Buffer.from("malformed")));
  assert.equal((await pool.query("SELECT send_intent FROM birbcrew_ts.image_operations")).rows[0].send_intent,null);
  await expire();
  const exchange=async (_source:Parameters<typeof dispatch>[1],method:string,path:string,_headers?:Record<string,string>,bytes?:Buffer)=>{
    if(path.endsWith("/result"))return picture;
    const id=path.split("/")[3];
    const digest=sent.get(id);
    if(path.endsWith("/ack"))return Buffer.from(JSON.stringify({id,installation,generation:1,state:"succeeded",digest}));
    if(method==="PUT"){
      assert.ok(!sent.has(id));
      sent.set(id,hash(bytes!));
      if(sent.size===1)throw Error("lost response");
      return Buffer.from("{}");
    }
    return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,
      ...(digest?{state:remoteState,digest}:{state:"unknown"})}));
  };
  await assert.rejects(dispatch(store,source,exchange),/lost response/);
  await expire(); await dispatch(store,source,exchange);
  assert.equal((await pool.query("SELECT state FROM birbcrew_ts.image_operations WHERE request_id=$1",[id])).rows[0].state,"running");
  const queued={...body,id:randomUUID()};
  assert.equal((await post(history,queued)).status,202);
  assert.equal((await post(history,{...queued,id:randomUUID()})).status,429);
  const groups=(await (await call(history,a.header)).json()).generations;
  assert.deepEqual(groups.map((row:{batchId:string})=>row.batchId),[...Array(4).fill(queued.id),...Array(4).fill(id)]);
  await Promise.all([dispatch(store,source,exchange),dispatch(store,source,exchange)]);
  assert.equal(sent.size,1);
  remoteState="succeeded";
  await expire();await dispatch(store,source,exchange);
  assert.equal(sent.size,1);
  const ordered=(await pool.query("SELECT execution_id FROM birbcrew_ts.image_operations ORDER BY created_at,batch_id,slot")).rows;
  for(let i=0;i<22;i++){
    await expire();
    await dispatch(store,source,exchange);
  }
  assert.deepEqual([...sent.keys()],ordered.map(row=>row.execution_id));
  assert.equal((await pool.query("SELECT FROM birbcrew_ts.image_operations WHERE finished_at IS NULL OR ack_pending")).rowCount,0);
  const target=history+"/"+id+"/content";
  assert.equal((await call(target,a.header)).status,200);
  assert.equal((await call(target,b.header)).status,404);
  assert.equal((await call(target,b.header,{method:"DELETE"})).status,404);
  assert.equal((await call(target,a.header,{method:"DELETE"})).status,200);
  assert.equal((await call(target,a.header)).status,404);
  await pool.query("UPDATE birbcrew_ts.image_models SET seen_at=NULL");
  assert.equal((await post(history,body)).status,202);
  assert.equal((await post("members",create)).status,201);
  assert.equal((await post(history,{...body,id:randomUUID()})).status,409);
  assert.equal((await post("members",{...create,requestId:randomUUID()})).status,409);
});

test("129th picture evicts only on successful commit and erased owners retain creation evidence",async t=>{
  const {store,pool,auth}=await nativeDatabase(t);
  const actor=await enrolled(auth);
  const {NativeAgents}=await import("../../src/service/native-agents.ts");
  const {imageRoute,content}=await import("../../src/service/member-images.ts");
  const agents=new NativeAgents(store);
  const settings={width:64,height:96};
  const actions={generate:{backendRandomness:true,defaults:settings,dimensions:[settings],maxPromptBytes:512}};
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('one',true,'{}',true)");
  const {rows:[model]}=await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
     VALUES('one','fake','fixture','Artist','ready',$1,'1',now()) RETURNING profile`,[actions]);
  const request={engine:"image",requestId:randomUUID(),profile:model.profile,displayName:"Sketches"};
  const member=await auth.within(actor.header,(db,device)=>agents.create(db,device,request));
  const history="/v1/members/"+member.memberId+"/images";
  const png=await sharp({create:{...settings,channels:3,background:"green"}}).png().toBuffer();
  const seeds=Array.from({length:128},()=>randomUUID());
  await pool.query(`INSERT INTO birbcrew_ts.image_operations(candidate_ids,batch_id,slot,owner_id,member_id,request_id,submitted_digest,source_id,backend_id,model_id,
    revision,action,settings,state,content,digest,reserved,created_at,finished_at)
    SELECT ARRAY[id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid()],id,0,$1,$2,id,'old','one','fake','fixture','1','generate',$3,'succeeded',$4,$5,0,
    now()-interval '5 days'+i*interval '1 second',now()-interval '5 days'+i*interval '1 second'
    FROM unnest($6::uuid[]) WITH ORDINALITY AS p(id,i)`,[actor.ownerId,member.memberId,settings,png,hash(png),seeds]);
  const first=()=>store.transaction(db=>content(db,actor.ownerId,member.memberId,seeds[0]));
  assert.deepEqual(await first(),png);
  const source={id:"one",backend:"fake",origin:"https://fixture.invalid",scope:"shared" as const,ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
  for(const state of ["failed","succeeded"]){
    const body={id:randomUUID(),operation:"generate",prompt:"sketch",settings:{},inputIds:[]};
    await store.transaction(db=>imageRoute(db,actor.ownerId,"POST",history,body));
    assert.deepEqual(await first(),png);
    let digest="";
    const installation=randomUUID();
    const send:NonNullable<Parameters<typeof dispatch>[2]>=async(_source,method,path,_headers,bytes)=>{
      if(path.endsWith("/result"))return png;
      if(method==="PUT"){digest=hash(bytes!);return Buffer.from("{}");}
      return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,...(digest?{state,digest}:{state:"unknown"})}));
    };
    await dispatch(store,source,send);
    await pool.query("UPDATE birbcrew_ts.image_operations SET lease_until=now() WHERE request_id=$1",[body.id]);
    await dispatch(store,source,send);
    if(state==="failed"){
      assert.deepEqual(await first(),png);
      await store.transaction(db=>imageRoute(db,actor.ownerId,"POST",history+"/"+body.id+"/cancel-batch",{}));
    }
  }
  await assert.rejects(first());
  assert.equal((await pool.query("SELECT count(content)::int AS n FROM birbcrew_ts.image_operations")).rows[0].n,128);
  await pool.query("DELETE FROM birbcrew_ts.device_pairings WHERE owner_id=$1",[actor.ownerId]);
  await pool.query("DELETE FROM birbcrew_ts.devices WHERE owner_id=$1",[actor.ownerId]);
  assert.equal((await pool.query("SELECT FROM birbcrew_ts.image_operations")).rowCount,0);
  assert.equal((await pool.query("SELECT FROM birbcrew_ts.agent_creation_receipts WHERE member_id=$1",[member.memberId])).rowCount,1);
});

test("success reserves free global bytes owed to another owner's pending picture",async t=>{
  const {store,pool}=await nativeDatabase(t);
  const installation=randomUUID(), settings={width:64,height:64}, execution=randomUUID();
  const digest=hash(Buffer.from("fixture"));
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('machine',true,'{}',true)");
  const {rows:[binding]}=await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
    VALUES('machine','fake','fixture','Fixture','ready','{}','1',now()) RETURNING profile`);
  const {imageRoute}=await import("../../src/service/member-images.ts");
  const {rows:[newcomer]}=await pool.query(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
    VALUES('newcomer',gen_random_uuid(),'image',$1) RETURNING member_id`,[binding.profile]);
  const owners=["rendering","other","two","three","four","five"];
  for(const owner of owners){
    const {rows:[m]}=await pool.query(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
      VALUES($1,gen_random_uuid(),'image',$2) RETURNING member_id`,[owner,binding.profile]);
    if(owner==="other" || owner==="rendering"){
      await pool.query(`INSERT INTO birbcrew_ts.image_operations(candidate_ids,batch_id,slot,owner_id,member_id,request_id,execution_id,submitted_digest,
        source_id,backend_id,model_id,revision,action,settings,state,execution_digest,installation,generation,send_intent)
        VALUES(ARRAY[$3::uuid,gen_random_uuid(),gen_random_uuid(),gen_random_uuid()],$3,0,$1,$2,$3,$3,'fixture','machine','fake','fixture','1','generate',$4,'waiting',$5,$6,1,$7)`,
        [owner,m.member_id,owner==="rendering"?execution:randomUUID(),settings,digest,installation,owner==="rendering"?new Date():null]);
    }
    if(owner!=="other"){
      // Populate 1 GiB minus the 8 MiB already promised to 'other'. A new result
      // must evict from 'rendering' before it can consume any of that free space.
      await pool.query(`INSERT INTO birbcrew_ts.image_operations(candidate_ids,batch_id,slot,owner_id,member_id,request_id,submitted_digest,source_id,backend_id,
        model_id,revision,action,settings,state,content,digest,reserved,finished_at)
        SELECT ARRAY[id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid()],id,0,$1,$2,id,'old','machine','fake','fixture','1','generate',$3,'succeeded',
          convert_to(repeat('p',8388608),'UTF8'),'fixture',0,now() FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,$4::int)) fixtures`,[owner,m.member_id,settings,owner==="rendering"?27:25]);
    }
  }
  await pool.query("UPDATE birbcrew_ts.image_models SET actions=$1",[{generate:{defaults:settings,dimensions:[settings],maxPromptBytes:64,backendRandomness:true}}]);
  await assert.rejects(store.transaction(db=>imageRoute(db,"newcomer","POST","/v1/members/"+newcomer.member_id+"/images",
    {id:randomUUID(),operation:"generate",prompt:"fixture",settings:{},inputIds:[]})),{status:429});
  const png=await sharp({create:{...settings,channels:3,background:"green"}}).png().toBuffer();
  const source={id:"machine",backend:"fake",origin:"https://fixture.invalid",scope:"shared" as const,ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
  await dispatch(store,source,async(_s,_m,path)=>path.endsWith("/result")?png:Buffer.from(JSON.stringify({installation,generation:1,id:execution,state:"succeeded",digest})));
  assert.equal((await pool.query("SELECT count(content)::int AS pictures FROM birbcrew_ts.image_operations WHERE owner_id='rendering'")).rows[0].pictures,27);
  const bytes=(await pool.query("SELECT sum(octet_length(content))::float8 AS retained,sum(reserved)::float8 AS promised FROM birbcrew_ts.image_operations")).rows[0];
  assert.ok(bytes.retained+bytes.promised<=1024**3);
});

test("registered hosted profiles remain selectable beside image bindings on a paired gateway",async t=>{
  const {store,pool,auth}=await nativeDatabase(t);
  const {gatewayFixture}=await import("./gateway-fixtures.ts");
  const fixture=await gatewayFixture(store,true);

  const owner=await enrolled(auth,fixture.ownerId), stranger=await enrolled(auth);
  const server=createDeviceGateway(store,fixture.members);server.listen(0);await once(server,"listening");
  try {
    const address=server.address();assert.ok(address && typeof address!=="string");
    const endpoint=new URL(fixture.endpoint);endpoint.port=String(address.port);
    const call=(route:string,body?:unknown,authorization=owner.header)=>fetch(new URL("/v1/"+route,endpoint),
      {method:body?"POST":"GET",headers:{authorization},body:body?JSON.stringify(body):undefined});
    const engines=["codex","claude","opencode","cursor","pi"];
    for(const engine of engines) {
      await pool.query(`INSERT INTO birbcrew_ts.profiles(name,engine,account_digest,volume)
        VALUES('shared.v1',$1,decode(repeat('00',32),'hex'),$2)`,[engine,["codex","claude"].includes(engine)?randomUUID():null]);
    }
    assert.deepEqual(await (await call("models")).json(), {models:[]});
    await pool.query(`INSERT INTO birbcrew_ts.profiles(name,engine,account_digest,protected_tool)
      VALUES('approval.v1','pi',decode(repeat('00',32),'hex'),'record_work_item')`);
    assert.equal((await call("members",{engine:"pi",profile:"approval.v1",requestId:randomUUID()})).status,409);
    const catalog=await (await fetch(new URL("/v1/models",endpoint), {
      headers:{authorization:owner.header,prefer:"include-registered-profiles"}
    })).json();
    assert.deepEqual(catalog.registeredProfiles.map((p:{engine:string})=>p.engine),engines.toSorted());
    for(const engine of engines) {
      const body={engine,profile:"shared.v1",requestId:randomUUID()};
      const first=await call("members",body);assert.equal(first.status,201);
      const member=await first.json();assert.equal(member.engine,engine);
      assert.deepEqual(await (await call("members",body)).json(),member);
    }
    assert.equal((await call("members",{engine:"claude",profile:"unknown",requestId:randomUUID()})).status,409);
    assert.equal((await (await call("members")).json()).members.length,engines.length+1);
    assert.deepEqual((await (await call("members",undefined,stranger.header)).json()).members,[]);
    const {rows:[agent]}=await pool.query("SELECT member_id FROM birbcrew_ts.conversations WHERE conversation_id=$1",[fixture.conversationId]);
    await pool.query("INSERT INTO birbcrew_ts.profiles(name,engine,account_digest) VALUES('fixture-v1','pi',decode(repeat('00',32),'hex'))");
    const turnPath=new URL("/v1/members/"+agent.member_id+"/conversations/"+fixture.conversationId+"/requests/"+randomUUID(),endpoint);
    const send=()=>fetch(turnPath,{method:"PUT",headers:{authorization:owner.header},body:JSON.stringify({text:"hello"})});
    const oversized=await fetch(turnPath,{method:"PUT",headers:{authorization:owner.header},body:JSON.stringify({text:"x".repeat(16385)})});
    assert.equal(oversized.status,400);
    assert.equal(fixture.counts().effects,0);
    const first=await send();assert.equal(first.status,202);
    const receipt=await first.json();assert.equal(receipt.reply,"original result: hello");
    assert.deepEqual(await (await send()).json(),receipt);
    assert.equal(fixture.counts().effects,1);
    assert.deepEqual(await (await fetch(turnPath,{headers:{authorization:owner.header}})).json(),receipt);
    assert.equal((await fetch(turnPath,{headers:{authorization:stranger.header}})).status,404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await server.stopped();
    await fixture.stop();
  }
});

test("four slots replay together, reroll with new seeds and iterate using the selected pixels",async t=>{
  const {store,pool}=await nativeDatabase(t);
  const {imageRoute}=await import("../../src/service/member-images.ts");
  const settings={width:64,height:64},action={defaults:{...settings,seed:11},seed:{min:0,max:20},dimensions:[settings],maxPromptBytes:512};
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('fixture',true,'{}',true)");
  const {rows:[model]}=await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
    VALUES('fixture','backend','model','Test','ready',$1,'1',now()) RETURNING profile`,
    [{generate:action,edit:{...action,inputs:{min:1,max:1,types:["image/png"],maxBytes:8192}}}]);
  const {rows:[m]}=await pool.query(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
    VALUES('fixture',gen_random_uuid(),'image',$1) RETURNING member_id`,[model.profile]);
  const path="/v1/members/"+m.member_id+"/images";
  const post=(body:unknown)=>store.transaction(db=>imageRoute(db,"fixture","POST",path,body));
  const cancel=(id:string)=>store.transaction(db=>imageRoute(db,"fixture","POST",path+"/"+id+"/cancel-batch",{}));
  const body={id:randomUUID(),operation:"generate",settings:{seed:11},inputIds:[],prompt:"fixture"};
  const [a,b]=await Promise.all([post(body),post(body)]);
  assert.deepEqual(a,b);
  const slots=async(id:string)=>(await pool.query("SELECT * FROM birbcrew_ts.image_operations WHERE batch_id=$1 ORDER BY slot",[id])).rows;
  const first=await slots(body.id);
  assert.deepEqual(first.map(s=>s.slot),[0,1,2,3]);
  assert.deepEqual(first.map(s=>s.request_id),first[0].candidate_ids);
  assert.equal(first[0].settings.seed,11);
  await assert.rejects(post({...body,prompt:"different"}));
  const contenders=[randomUUID(),randomUUID()];
  const race=await Promise.allSettled(contenders.map(id=>post({...body,id})));
  assert.equal(race.filter(result=>result.status==="fulfilled").length,1);
  for(const [index,result] of race.entries()){
    if(result.status==="rejected"){
      assert.equal(result.reason.status,429);
      assert.equal((await slots(contenders[index])).length,0);
    }else{
      assert.equal((await slots(contenders[index])).length,4);
    }
  }
  assert.deepEqual(await post(body),a);
  await cancel(contenders[race.findIndex(result=>result.status==="fulfilled")]);
  const selected=first[2], png=await sharp({create:{...settings,channels:3,background:"red"}}).png().toBuffer();
  await pool.query("UPDATE birbcrew_ts.image_operations SET state='succeeded',content=$2,digest=$3,reserved=0,finished_at=now() WHERE request_id=$1",
    [selected.request_id,png,hash(png)]);
  await cancel(body.id);
  const repeat={...body,id:randomUUID(),operation:"repeat",parentBatch:body.id,settings:{},prompt:""};
  await post(repeat);
  const second=await slots(repeat.id);
  assert.equal(new Set([...first,...second].map(s=>s.settings.seed)).size,8);
  assert.equal(new Set([...first,...second].map(s=>s.request_id)).size,8);
  await cancel(repeat.id);
  const edit={...repeat,id:randomUUID(),operation:"iterate",selectedCandidate:selected.request_id,prompt:"fixture change"};
  await post(edit);
  const inputs=await pool.query(`SELECT i.id,i.digest,i.content FROM birbcrew_ts.image_operations c JOIN birbcrew_ts.image_pins p USING(owner_id,request_id)
    JOIN birbcrew_ts.image_inputs i ON (p.owner_id,p.input_id)=(i.owner_id,i.id) WHERE c.batch_id=$1`,[edit.id]);
  assert.equal(inputs.rowCount,4);
  assert.equal(new Set(inputs.rows.map(r=>r.id)).size,1);
  for(const input of inputs.rows)assert.equal(hash(input.content),hash(png));
  await cancel(edit.id);
  await pool.query("UPDATE birbcrew_ts.image_inputs SET expires_at=now()-interval '1 hour'");
  const again={...edit,id:randomUUID()};
  await post(again);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.image_inputs")).rows[0].n,1);
  const next={...body,id:randomUUID()};
  await post(next);
  const installation=randomUUID();
  const source={id:"fixture",backend:"backend",origin:"https://fixture.invalid",scope:"shared" as const,ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
  let digest="";
  const exhausted:NonNullable<Parameters<typeof dispatch>[2]>=async(_source,method,path,_headers,bytes)=>{
    if(method==="PUT"){digest=hash(bytes!);return Buffer.from("{}");}
    return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,
      ...(digest?{state:"failed",reason:"resource_exhausted",digest}:{state:"unknown"})}));
  };
  await dispatch(store,source,exhausted);
  await pool.query("UPDATE birbcrew_ts.image_operations SET lease_until=now() WHERE request_id=$1",[again.id]);
  await dispatch(store,source,exhausted);
  assert.deepEqual((await slots(again.id)).map(row=>row.evidence),["resource_exhausted",...Array(3).fill("batch_resource_exhausted")]);
  assert.deepEqual((await slots(next.id)).map(row=>row.state),Array(4).fill("waiting"));
  const {sweepImages}=await import("../../src/service/image-dispatcher.ts");
  await sweepImages(store);
  assert.equal((await pool.query("SELECT FROM birbcrew_ts.image_pins WHERE request_id=ANY($1::uuid[])",[(await slots(again.id)).map(row=>row.request_id)])).rowCount,0);
  await cancel(next.id);
  await pool.query("UPDATE birbcrew_ts.image_models SET actions=$1",[{generate:{...action,seed:{min:11,max:11}}}]);
  await assert.rejects(post({...body,id:randomUUID()}));
  const {summarizeNext}=await import("../../src/service/image-summaries.ts");
  const {mkdtemp,writeFile,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const directory=await mkdtemp(join(tmpdir(),"crew-summary-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const tokenFile=join(directory,"token"),routeFile=join(directory,"route");
  await writeFile(tokenFile,"fixture");
  const route={origin:"https://fixture.invalid",owners:["fixture"],model:"fixture",revision:"verified-revision",
    evidence:"fixture attestation",provenance:"abliterated",modelClass:"haiku",modality:"vision",resource:"dedicated",tokenFile};
  let revision="other",calls=0;
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    if(url.endsWith("/v1/models"))return Response.json({data:[{id:route.model,revision}]});
    calls++;
    const body=JSON.parse(String(init.body));
    assert.equal(body.messages[1].content[0].text,"fixture");
    assert.equal(body.messages[1].content[1].image_url.url,"data:image/png;base64,"+png.toString("base64"));
    return Response.json({model:route.model,revision,choices:[{message:{content:"A red square fills the frame."}}]});
  });
  await summarizeNext(store,undefined);
  await writeFile(routeFile,JSON.stringify({...route,modality:"text"}));
  await assert.rejects(summarizeNext(store,routeFile));
  await writeFile(routeFile,JSON.stringify(route));
  await summarizeNext(store,routeFile);
  assert.equal(calls,0);
  revision=route.revision;
  await summarizeNext(store,routeFile);
  await summarizeNext(store,routeFile);
  assert.equal(calls,1);
  assert.equal((await slots(body.id))[2].summary,"A red square fills the frame.");
  await store.transaction(db=>imageRoute(db,"fixture","DELETE",path+"/"+selected.request_id+"/content",undefined));
  assert.equal((await slots(body.id))[2].summary,null);

});


test("reroll spends unused seeds first even in a narrow variation range",()=>{
  for(const max of [4,5,6]){
    const seeds=candidateSeeds({min:0,max},undefined,[0,1,2,3]);
    assert.equal(new Set(seeds).size,4);
    for(let value=4;value<=max;value++)assert.ok(seeds.includes(value));
  }
});

test("unavailable profiles yield to ready work; limits span members and owners",async t=>{
  const {store,pool}=await nativeDatabase(t);
  const {imageRoute}=await import("../../src/service/member-images.ts");
  const dimensions={width:64,height:64};
  const actions={generate:{backendRandomness:true,defaults:dimensions,dimensions:[dimensions],maxPromptBytes:512}};
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('shared',true,'{}',true)");
  async function member(owner:string,model:string,source="shared"){
    const {rows:[profile]}=await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
      VALUES($3,'backend',$1,$1,'ready',$2,'1',now()) RETURNING profile`,[model,actions,source]);
    const {rows:[m]}=await pool.query(`INSERT INTO birbcrew_ts.members(owner_id,spawn_request_id,engine,profile)
      VALUES($1,gen_random_uuid(),'image',$2) RETURNING member_id`,[owner,profile.profile]);
    return (id=randomUUID())=>store.transaction(db=>imageRoute(db,owner,"POST","/v1/members/"+m.member_id+"/images",
      {id,operation:"generate",settings:{},inputIds:[],prompt:"fixture"}));
  }
  const a=await member("first","stale"), b=await member("first","ready"), c=await member("second","other"), d=await member("third","extra");
  await a();
  await pool.query("UPDATE birbcrew_ts.image_models SET seen_at=NULL WHERE model_id='stale'");
  const ready=randomUUID();
  await b(ready);
  await assert.rejects(b(),{status:429});
  await c(); await c();
  await assert.rejects(d(),{status:429});
  await pool.query("UPDATE birbcrew_ts.image_models SET revision='2' WHERE model_id='ready'");
  const installation=randomUUID();
  await dispatch(store,{id:"shared",backend:"backend",origin:"https://fixture.invalid",scope:"shared",ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3",rejectUnauthorized:true}},
    async(_source,method,path)=>{
      assert.equal(method,"GET");
      return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,state:"unknown"}));
    });
  assert.equal((await pool.query("SELECT evidence FROM birbcrew_ts.image_operations WHERE request_id=$1",[ready])).rows[0].evidence,"revision_changed");
  await pool.query("UPDATE birbcrew_ts.image_operations SET state='failed',finished_at=now(),reserved=0 WHERE batch_id=$1 AND slot IN (1,2)",[ready]);
  await assert.rejects(b(),{status:429});
  await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('independent',true,'{}',true)");
  await pool.query("UPDATE birbcrew_ts.image_operations SET state='cancelled',finished_at=now(),reserved=0 WHERE model_id='stale'");
  const submitIndependent=await member("independent-owner","independent","independent");
  await submitIndependent();
  const puts:string[]=[];
  const dispatchSource=async(id:string)=>dispatch(store,{id,backend:"backend",origin:"https://fixture.invalid",scope:"shared",ca:"",certificate:"",key:"",
    tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3",rejectUnauthorized:true}},
    async(_source,method,path)=>{
      if(method==="PUT"){puts.push(id);return Buffer.from("{}");}
      return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,state:"unknown"}));
    });
  // Settle the last outdated candidate before holding one sent lease on each source.
  await dispatchSource("shared");
  await Promise.all([dispatchSource("shared"),dispatchSource("independent")]);
  assert.deepEqual(puts.sort(),["independent","shared"]);

});
