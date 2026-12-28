import test,{type TestContext} from "node:test";
import {consumeTurnLaunch} from "../../src/service/provider-turn.ts";
import {MemberStore} from "../../src/service/store.ts";
import {Pool} from "pg";
import assert from "node:assert/strict";
import {randomUUID,randomBytes} from "node:crypto";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir,writeFile,open,readFile} from "node:fs/promises";
import sharp from "sharp";
import {dispatch} from "../../src/service/image-dispatcher.ts";
import {hash} from "../../src/service/member-images.ts";
import {conversationWorkflowId} from "../../src/service/queues.ts";
import {setTimeout as delay} from "node:timers/promises";
import {Client,Connection} from "@temporalio/client";
import {nativeDatabase,enrolled} from "../service/native-fixtures.ts";
import {createDeviceGateway} from "../../src/service/device-api.ts";
import {MemberClient} from "../../src/service/client.ts";
test("paired provider settings activate five isolated engine lanes alongside image generation",async t=>{
 let cleanupDB: ()=>Promise<void> = async () => {};
 const {pool,auth}=await nativeDatabase({after:(fn:()=>Promise<void>)=>{cleanupDB=fn}} as TestContext);
 const dir=process.env.PROOF_DIR!;
 const container=process.env.PROOF_POSTGRES!;
 const database=new URL(pool.options.connectionString!);
 const dbName=database.pathname.slice(1);
 assert.match(dbName,/^native_[0-9a-f]{32}$/);
 const psql=(input:string,...args:string[])=>execFileSync("docker",["exec","-i",container,"psql","-X","-v","ON_ERROR_STOP=1","-U","postgres","-d",dbName,...args],{input,stdio:["pipe","ignore","pipe"]});
 psql("CREATE ROLE provider_writer LOGIN; CREATE ROLE provider_resolver LOGIN; CREATE ROLE provider_supervisor LOGIN");
 psql(await readFile("deploy/vm/provider-roles.sql","utf8"),"-v","writer=provider_writer","-v","resolver=provider_resolver","-v","supervisor=provider_supervisor");
 function roleUrl(role:string) {
   const url=new URL(database);
   url.username=role;
   return url.toString();
 }
 const writer=new Pool({connectionString:roleUrl("provider_writer")});
 const store=new MemberStore(writer);
 const resolver=new Pool({connectionString:roleUrl("provider_resolver")});
 try {
   await assert.rejects(writer.query("SELECT ciphertext FROM birbcrew_ts.provider_secrets"),{code:"42501"});
   await assert.rejects(resolver.query("DELETE FROM birbcrew_ts.provider_secrets"),{code:"42501"});
   await assert.rejects(writer.query("CREATE TABLE birbcrew_ts.writer_ddl(i int)"),{code:"42501"});
 } finally { await resolver.end(); }
 const log=await open(dir+"/children.log","a",0o600);
 const children:ReturnType<typeof spawn>[]=[];
 const config={...process.env,BIRBCREW_DATABASE_URL:pool.options.connectionString,CREW_PROVIDER_TEMPLATES:dir+"/templates",BIRBCREW_STATE_DIR:dir+"/state"};
 const policy={provider:"opencode-go",model:"glm-5.3-flash",id:"fixture",validation:{kind:"read_only"},secretFields:["apiKey"]};
 const alternatives=[["anthropic","claude","claude-fixture"],["openai","codex","gpt-fixture"],
   ["cursor","cursor","cursor-fixture"],["opencode","opencode","vendor/fixture"]] as const;
 await writeFile(config.CREW_PROVIDER_TEMPLATES,JSON.stringify([policy,{...policy,id:"denied",model:"denied"},...alternatives.map(([provider,,model])=>({
   ...policy,provider,model,id:provider+"-fixture",...(provider==="opencode" && {acpPolicyDigest:"a".repeat(64)}),...(provider==="openai" && {validation:{kind:"paid_probe",maxInputTokens:64,maxOutputTokens:16,deadlineMs:10000}})}))]));
 process.env.CREW_PROVIDER_TEMPLATES=config.CREW_PROVIDER_TEMPLATES;
 process.env.CREDENTIALS_DIRECTORY=dir;
 await writeFile(dir+"/crew-provider-key-v1",randomBytes(32),{mode:0o600});
 for(const [args,environment] of [
  [["src/service/provider-controller.ts"],{BIRBCREW_DATABASE_URL:roleUrl("provider_resolver"),CREDENTIALS_DIRECTORY:dir,CREW_PROVIDER_VALIDATION_SOCKET:dir+"/socket/validation.sock",CREW_PROVIDER_RESOLVER_SOCKET:dir+"/socket/resolver.sock"}],
  [["src/service/cli.ts","worker"],{BIRBCREW_DATABASE_URL:roleUrl("provider_supervisor"),CREW_PROVIDER_TURN_SOCKET:dir+"/socket/turn.sock"}]
 ] as const)children.push(spawn(process.execPath,args,{env:{...config,...environment},stdio:["ignore",log.fd,log.fd]}));
 t.after(async()=>{for(const child of children)child.kill();await Promise.all(children.map(c=>c.exitCode===null&&c.signalCode===null?once(c,"close"):null));await log.close();});
 const conn=await Connection.connect({address:process.env.BIRBCREW_TEMPORAL_ADDRESS});
 t.after(()=>conn.close());
 const temporal=new Client({connection:conn,namespace:process.env.BIRBCREW_TEMPORAL_NAMESPACE});
 const client=new MemberClient(store,temporal);
 const gateway=createDeviceGateway(store,client);gateway.listen(0,"127.0.0.1");await once(gateway,"listening");
 t.after(()=>{gateway.close();gateway.closeAllConnections();});
 t.after(()=>writer.end());
 t.after(()=>cleanupDB());
 const {ownerId,header}=await enrolled(auth);
 const address=gateway.address();
 assert.ok(address && typeof address!=="string");
 const base="http://127.0.0.1:"+address.port;
 const evidence=dir+"/evidence";
 await mkdir(evidence,{mode:0o700});
 const secret="proof-"+randomBytes(32).toString("hex");
 const operationId=randomUUID();
 const save=await fetch(base+"/v1/provider-settings/opencode-go",{method:"PUT",headers:{authorization:header},body:JSON.stringify({expectedRevision:0,operationId,templateIds:["fixture","denied"],secrets:{apiKey:secret}})});
 assert.equal(save.status,202);
 await writeFile(evidence+"/saved.json",await save.text());
 const rejected=await fetch(base+"/v1/provider-settings/opencode-go",{method:"PUT",headers:{authorization:header},body:JSON.stringify({unsupported:secret})});
 assert.equal(rejected.status,400);
 await writeFile(evidence+"/rejected.json",await rejected.text());
 let profile;
 for(let i=0;i<90&&!profile;i++){
  const r=await fetch(base+"/v1/hosted-profiles",{headers:{authorization:header}});
  profile=(await r.json()).registeredProfiles[0]?.profile;
  if(!profile)await delay(1000);
 }
 assert.ok(profile,"poller published profile");
 for(const [name,path] of [["settings","/v1/provider-settings"],["receipt","/v1/provider-settings/operations/"+operationId],["picker","/v1/hosted-profiles"]]){
   const response=await fetch(base+path,{headers:{authorization:header}});
   assert.equal(response.status,200);
   await writeFile(evidence+"/"+name+".json",await response.text());
 }
 const member=await store.spawn({ownerId,engine:"pi",profile,requestId:randomUUID()});
 const conversation=await client.open({ownerId,memberId:member.memberId,conversationId:randomUUID()});
 const req={ownerId,conversationId:conversation.conversationId,requestId:randomUUID(),text:"reply once"};
 assert.equal(await client.submit(req),"fixture reply");
 const used=await pool.query("SELECT launch_id FROM birbcrew_ts.provider_turn_launches WHERE consumed");
 assert.equal(used.rowCount,1);
 const replayResolver=new Pool({connectionString:roleUrl("provider_resolver")});
 try { assert.equal(await consumeTurnLaunch(new MemberStore(replayResolver),used.rows[0].launch_id),undefined); }
 finally { await replayResolver.end(); }
 for(const [provider,engine] of alternatives) {
   const response=await fetch(base+"/v1/provider-settings/"+provider,{method:"PUT",headers:{authorization:header},body:JSON.stringify({
     expectedRevision:0,operationId:randomUUID(),templateIds:[provider+"-fixture"],secrets:{apiKey:secret}})});
   assert.equal(response.status,202);
   if(provider==="openai"){
     const before=await (await fetch(base+"/v1/provider-settings",{headers:{authorization:header}})).json();
     assert.equal(before.models.find((m:{templateId:string})=>m.templateId==="openai-fixture").status,"stored");
     const terms=before.templates.find((item:{id:string})=>item.id==="openai-fixture");
     const probe=()=>fetch(base+"/v1/provider-settings/openai/test",{method:"POST",headers:{authorization:header},
       body:JSON.stringify({expectedRevision:1,operationId:randomUUID(),templateId:terms.id,policyDigest:terms.policyDigest})});
     assert.equal((await probe()).status,202);
     assert.equal((await probe()).status,409);
   }
   let choice;
   for(let i=0;i<60&&!choice;i++){
     const listing=await fetch(base+"/v1/hosted-profiles",{headers:{authorization:header}});
     choice=(await listing.json()).registeredProfiles.find((entry:{provider:string})=>entry.provider===provider);
     if(!choice)await delay(250);
   }
   assert.ok(choice,provider+" fixture became ready");
   const created:Response=await fetch(base+"/v1/members",{method:"POST",headers:{authorization:header},
     body:JSON.stringify({engine,profile:choice.profile,requestId:randomUUID()})});
   assert.equal(created.status,201);
   const hosted=await created.json();
   const turnPath=base+"/v1/members/"+hosted.memberId+"/conversations/"+randomUUID()+"/requests/"+randomUUID();
   const sent=await fetch(turnPath,{method:"PUT",headers:{authorization:header},body:JSON.stringify({text:"one reply"})});
   assert.equal(sent.status,202,provider+" send");
   let receipt=await sent.json();
   for(let i=0;i<80&&!receipt.reply;i++){
     await delay(250);
     receipt=await (await fetch(turnPath,{headers:{authorization:header}})).json();
   }
   assert.equal(receipt.reply,"fixture reply",provider+" completed");
   const removed=await fetch(base+"/v1/provider-settings/"+provider,{method:"DELETE",headers:{
     authorization:header,"if-match":"1","idempotency-key":randomUUID()}});
   assert.equal(removed.status,202);
   const readback=await (await fetch(turnPath,{headers:{authorization:header}})).json();
   assert.equal(readback.reply,"fixture reply");
 }
 const settings=await (await fetch(base+"/v1/provider-settings",{headers:{authorization:header}})).json();
 assert.equal(settings.models.find((m:{templateId:string})=>m.templateId==="denied").status,"invalid_credential");
 const dimensions={width:96,height:64};
 const actions={generate:{dimensions:[dimensions],defaults:dimensions,maxPromptBytes:200}};
 await pool.query("INSERT INTO birbcrew_ts.image_sources VALUES('test',true,'{}',true)");
 await pool.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,actions,revision,seen_at)
   VALUES('test','fake','generic','Fixture','ready',$1,'rev',now())`,[actions]);
 const imageList=await (await fetch(base+"/v1/image-models",{headers:{authorization:header}})).json();
 const pictureMember=await fetch(base+"/v1/members",{method:"POST",headers:{authorization:header},
   body:JSON.stringify({engine:"image",profile:imageList.models[0].profile,requestId:randomUUID()})});
 assert.equal(pictureMember.status,201);
 const imagePath=base+"/v1/members/"+(await pictureMember.json()).memberId+"/images";
 const id=randomUUID();
 assert.equal((await fetch(imagePath,{method:"POST",headers:{authorization:header},
   body:JSON.stringify({id,prompt:"fixture",operation:"generate",settings:{},inputIds:[]})})).status,202);
 const source={id:"test",backend:"fake",origin:"https://fixture.invalid",scope:"shared" as const,ca:"",certificate:"",key:"",
   tls:{ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0),minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
 const installation=randomUUID(),png=await sharp({create:{...dimensions,channels:3,background:"red"}}).png().toBuffer();
 let digest="";
 const exchange:NonNullable<Parameters<typeof dispatch>[2]>=async (_source,method,path,_headers,bytes)=>{
   if(path.endsWith("/result"))return png;

   if(method==="PUT")digest=hash(bytes!);
   return Buffer.from(JSON.stringify({id:path.split("/").at(-1),installation,generation:1,...(digest?{state:"succeeded",digest}:{state:"unknown"})}));
 };
 await dispatch(store,source,exchange);
 await delay(1200);
 await dispatch(store,source,exchange);
 const content=await fetch(imagePath+"/"+id+"/content",{headers:{authorization:header}});
 assert.equal(content.status,200);
 assert.equal((await sharp(Buffer.from(await content.arrayBuffer())).metadata()).width,dimensions.width);
 await pool.query("UPDATE birbcrew_ts.image_models SET seen_at=NULL");
 assert.equal((await (await fetch(base+"/v1/hosted-profiles",{headers:{authorization:header}})).json()).registeredProfiles.length,1);
 const history=await temporal.workflow.getHandle(conversationWorkflowId(member.memberId,conversation.conversationId)).fetchHistory();
 await writeFile(evidence+"/temporal.json",JSON.stringify(history));
 let historyIndex=0;
 for await (const execution of temporal.workflow.list()) {
   const recorded=await temporal.workflow.getHandle(execution.workflowId,execution.runId).fetchHistory();
   await writeFile(evidence+"/workflow-"+(++historyIndex)+".json",JSON.stringify(recorded));
 }
 for(const child of children) {
   for(const field of ["cmdline","environ","status"]){
     await writeFile(evidence+"/process-"+child.pid+"-"+field,await readFile("/proc/"+child.pid+"/"+field));
   }
 }
 const fixtureVolume=process.env.PROOF_VOLUME!;
 assert.match(fixtureVolume,/^crew-provider-proof-[a-f0-9]{32}$/);
 const stateArchive=execFileSync("docker",["run","--rm","--network","none","-v",fixtureVolume+":/state:ro",
   "python:3.13.12-slim-bookworm","tar","-C","/state","-cf","-","."],{maxBuffer:16*1024*1024});
 await writeFile(evidence+"/runner-state.tar",stateArchive);
 const dump=execFileSync("docker",["exec",container,"pg_dump","-U","postgres","--data-only",
   "--exclude-table-data=birbcrew_ts.provider_secrets",dbName],{maxBuffer:32*1024*1024,stdio:["ignore","pipe","pipe"]});
 await writeFile(evidence+"/public-data.sql",dump);
 await writeFile(evidence+"/children.log",await readFile(dir+"/children.log"));
 const stagedTree=execFileSync("git",["write-tree"],{encoding:"utf8"}).trim();
 execFileSync("git",["archive","--format=tar","--output="+evidence+"/index.tar",stagedTree]);
 const scanned=JSON.parse(execFileSync("python3",["scripts/scan-provider-evidence.py",evidence],{input:secret,encoding:"utf8"}));
 assert.equal(scanned.matchingFiles,0);
 assert.ok(scanned.files>=8);
 const oldGeneration=(await pool.query("SELECT poller_id FROM birbcrew_ts.provider_models WHERE profile=$1",[profile])).rows[0].poller_id;
 const workerExit=once(children[1],"exit");
 const lost=await pool.query(`SELECT pg_terminate_backend(l.pid) AS ended FROM pg_locks l
   JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.usename='provider_supervisor' AND l.locktype='advisory'
   AND ((l.classid::bigint<<32) | l.objid::bigint)=hashtextextended('crew.provider-pollers',0) AND l.granted`);
 assert.deepEqual(lost.rows,[{ended:true}]);
 const [code]=await Promise.race([workerExit,delay(15000).then(()=>{throw Error("worker did not exit on guard loss")})]);
 assert.notEqual(code,0);
 const replacement=spawn(process.execPath,["src/service/cli.ts","worker"],{env:{...config,
   BIRBCREW_DATABASE_URL:roleUrl("provider_supervisor"),CREW_PROVIDER_TURN_SOCKET:dir+"/socket/turn.sock"},
   stdio:["ignore",log.fd,log.fd]});
 children.push(replacement);
 let renewed=false;
 for(let i=0;i<90&&!renewed;i++){
   renewed=!!(await pool.query("SELECT 1 FROM birbcrew_ts.provider_models WHERE profile=$1 AND lease_until>clock_timestamp() AND poller_id<>$2",[profile,oldGeneration])).rowCount;
   if(!renewed)await delay(250);
 }
 assert.ok(renewed,"replacement worker reacquired its managed lease");
 const held={...req,requestId:randomUUID(),text:"hold"};
 const pending=conn.withDeadline(Date.now()+30000,()=>client.submit(held)).catch(()=>undefined);
 let admitted=false;
 for(let i=0;i<100&&!admitted;i++){
   admitted=!!(await pool.query("SELECT FROM birbcrew_ts.provider_turn_launches WHERE request_id=$1 AND consumed",[held.requestId])).rowCount;
   if(!admitted)await delay(100);
 }
 assert.ok(admitted);
 const workerPid=replacement.pid!;
 const childPids=(await readFile(`/proc/${workerPid}/task/${workerPid}/children`,"utf8")).trim().split(/\s+/);
 const supervisors=[];
 for (const pid of childPids) {
   if (!/^\d+$/.test(pid)) continue;
   const argv=(await readFile(`/proc/${pid}/cmdline`,"utf8")).split("\0");
   if (argv.some(arg=>arg.endsWith("/src/service/supervisor-host.ts")) && argv.includes(dir+"/state")) supervisors.push(Number(pid));
 }
 assert.equal(supervisors.length,1);
 process.kill(supervisors[0],"SIGKILL");
 let stopped=false;
 for(let i=0;i<100&&!stopped;i++){
   stopped=!!(await pool.query("SELECT FROM birbcrew_ts.native_launches WHERE request_id=$1 AND stopped",[held.requestId])).rowCount;
   if(!stopped)await delay(100);
 }
 assert.ok(stopped,"host confirmed runner death after losing supervisor");
 await pending;
 assert.equal((await fetch(base+"/v1/provider-settings/opencode-go",{method:"DELETE",headers:{authorization:header,"if-match":"1","idempotency-key":randomUUID()}})).status,202);
 assert.equal((await (await fetch(base+"/v1/hosted-profiles",{headers:{authorization:header}})).json()).registeredProfiles.length,0);
});
