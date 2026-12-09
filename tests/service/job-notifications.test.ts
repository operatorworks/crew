import assert from "node:assert/strict";
import { randomUUID,generateKeyPairSync,verify } from "node:crypto";
import { once } from "node:events";
import { connect,createSecureServer,type ServerHttp2Session,type Http2ServerRequest,type Http2ServerResponse } from "node:http2";
import { execFileSync } from "node:child_process";
import { chmod,mkdtemp,readFile,rm,symlink,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test,{type TestContext} from "node:test";
import { CrewClient } from "@birbcrew/client";
import { ApnsClient,type ApnsHint,type ApnsResult } from "../../src/service/apns.ts";
import { JobNotificationDelivery } from "../../src/service/job-notification-delivery.ts";
import { JobNotifications,enqueueJobNotification } from "../../src/service/job-notifications.ts";
import { JobStore } from "../../src/service/job-store.ts";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { loadApnsClient } from "../../src/service/notification-worker.ts";
import { enrolled,nativeDatabase } from "./native-fixtures.ts";

const registration={token:"ab".repeat(32),topic:"com.birbcrew.CrewIOS",environment:"sandbox"} as const;
const settings={teamId:"TEAM123456",keyId:"KEY1234567",keyFile:"operator-installed",destinations:[{topic:registration.topic,environment:registration.environment}]};
async function fixture(t:TestContext){
  const f=await nativeDatabase(t),a=await enrolled(f.auth),b=await enrolled(f.auth,a.ownerId),other=await enrolled(f.auth);
  const member=await f.store.spawn({ownerId:a.ownerId,requestId:randomUUID(),engine:"pi",profile:"fixture.v1"});
  const jobs=new JobStore(),jobId=randomUUID();
  await f.auth.within(a.header,(db,actor)=>jobs.create(db,actor,member.memberId,{jobId,commandId:randomUUID(),title:"Private title",text:"PRIVATE owner prompt"}));
  const key={ownerId:a.ownerId,jobId};
  const notice=()=>f.store.transaction(async db=>{
    const event=await jobs.append(db,key.ownerId,jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,text:"PRIVATE test log"});
    await enqueueJobNotification(db,key.ownerId,event,"repair_budget");return event;
  });
  const register=()=>f.auth.within(a.header,(db,actor)=>f.auth.registerPush(db,actor,registration));
  const inbox=(header=a.header)=>f.auth.within(header,(db,actor)=>new JobNotifications().inbox(db,actor,{}));
  return {...f,a,b,other,jobs,key,notice,register,inbox};
}

test("durable notifications commit with events; unread cursors are monotonic, device-scoped and independent of push consent",async t=>{
  const f=await fixture(t);
  await assert.rejects(f.store.transaction(async db=>{
    const event=await f.jobs.append(db,f.key.ownerId,f.key.jobId,"system",{kind:"message",messageId:randomUUID(),commandId:null,text:"rollback"});
    await enqueueJobNotification(db,f.key.ownerId,event,"blocked");throw new Error("rollback");
  }));
  assert.equal((await f.inbox()).unreadCount,0);
  const event=await f.notice();await f.store.transaction(db=>enqueueJobNotification(db,f.key.ownerId,event,"repair_budget"));
  assert.equal((await f.inbox()).unreadCount,1);assert.equal((await f.inbox(f.b.header)).unreadCount,1);assert.equal((await f.inbox(f.other.header)).unreadCount,0);
  const mark=(through:number)=>f.auth.within(f.a.header,(db,actor)=>new JobNotifications().markRead(db,actor,{jobId:f.key.jobId,through}));
  await mark(event.sequence);assert.equal((await f.inbox()).unreadCount,0);assert.equal((await f.inbox(f.b.header)).unreadCount,1);
  assert.equal((await mark(0)).through,event.sequence);await assert.rejects(mark(event.sequence+100));
  await assert.rejects(f.auth.within(f.other.header,(db,actor)=>new JobNotifications().markRead(db,actor,{jobId:f.key.jobId,through:0})));
  const state=await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId));
  await f.store.transaction(async db=>{
    await f.jobs.observe(db,f.key.ownerId,f.key.jobId);
    await f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:state.desired,execution:state.execution,work:"implementing"});
    await f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:state.desired,execution:state.execution,work:"blocked"});
    await f.jobs.transition(db,f.key.ownerId,f.key.jobId,{desired:state.desired,execution:state.execution,work:"blocked"});
  });
  const inbox=await f.inbox();assert.equal(inbox.unreadCount,1);assert.equal(inbox.items[0].kind,"blocked");
  assert.ok(!JSON.stringify(inbox).includes("PRIVATE"));assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.device_push_registrations")).rows[0].n,0);
});

test("authenticated inbox pagination and read markers submit no job commands",async t=>{
  const f=await fixture(t);await f.notice();await f.notice();
  const server=createDeviceGateway(f.store);server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert.ok(address && typeof address!=="string");const url=`http://127.0.0.1:${address.port}/v1/notifications`;
  const client=new CrewClient({baseUrl:`http://127.0.0.1:${address.port}`,token:f.a.bearer,allowInsecureLoopback:true});
  const before=await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands");
  assert.equal((await fetch(url)).status,401);
  const response=await fetch(url+"?limit=1",{headers:{Authorization:f.a.header}});assert.equal(response.status,200);
  const body=await response.json();assert.equal(body.items.length,1);assert.equal(body.unreadCount,2);assert.ok(body.next);
  const page=await fetch(url+"?limit=1&before="+body.next,{headers:{Authorization:f.a.header}});
  assert.notEqual((await page.json()).items[0].notificationId,body.items[0].notificationId);
  assert.equal((await fetch(url+"?unexpected=1",{headers:{Authorization:f.a.header}})).status,400);
  assert.equal((await client.notifications({limit:1})).items[0].notificationId,body.items[0].notificationId);
  const read=await client.markNotificationsRead({jobId:f.key.jobId,through:body.items[0].eventSequence});
  assert.equal(read.through,body.items[0].eventSequence);assert.equal((await f.inbox()).unreadCount,0);
  assert.deepEqual((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_commands")).rows,before.rows);
});

async function http2(t:TestContext,handler:(req:Http2ServerRequest,res:Http2ServerResponse)=>void){
  const dir=await mkdtemp(join(tmpdir(),"crew-apns-")),key=join(dir,"key.pem"),cert=join(dir,"cert.pem");
  execFileSync("/usr/bin/openssl",["req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1","-nodes","-keyout",key,"-out",cert,"-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost"],{stdio:"ignore"});
  const ca=await readFile(cert),server=createSecureServer({key:await readFile(key),cert:ca},handler);server.listen(0,"127.0.0.1");await once(server,"listening");
  const sessions=new Set<ServerHttp2Session>();server.on("session",s=>{sessions.add(s);s.on("close",()=>sessions.delete(s));});
  t.after(async()=>{for(const s of sessions)s.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
  const address=server.address();assert.ok(address && typeof address!=="string");
  return {session:()=>connect(`https://localhost:${address.port}`,{ca}),sessions};
}

test("real TLS HTTP/2 APNs requests use signed provider JWTs, generic hints and allowlisted destinations",async t=>{
  const keys=generateKeyPairSync("ec",{namedCurve:"prime256v1"}),responses=[200,503,429,410,400,403,200];let requests=0;
  const hint:ApnsHint={version:1,serverId:randomUUID(),deviceId:randomUUID(),jobId:randomUUID(),notificationId:randomUUID()};
  const origins:string[]=[];
  const fake=await http2(t,(req,res)=>{
    requests++;assert.equal(req.httpVersionMajor,2);assert.equal(req.url,"/3/device/"+registration.token);assert.equal(req.headers["apns-topic"],registration.topic);
    const jwt=String(req.headers.authorization).slice(7).split(".");assert.equal(jwt.length,3);
    assert.deepEqual(JSON.parse(Buffer.from(jwt[0],"base64url").toString()),{alg:"ES256",kid:settings.keyId});
    const claims=JSON.parse(Buffer.from(jwt[1],"base64url").toString());assert.equal(claims.iss,settings.teamId);assert.ok(Math.abs(claims.iat-Date.now()/1000)<10);
    assert.ok(verify("sha256",Buffer.from(jwt[0]+"."+jwt[1]),{key:keys.publicKey,dsaEncoding:"ieee-p1363"},Buffer.from(jwt[2],"base64url")));
    const chunks:Buffer[]=[];req.on("data",chunk=>chunks.push(Buffer.from(chunk)));req.on("end",()=>{
      const body=JSON.parse(Buffer.concat(chunks).toString());assert.deepEqual(body.crew,hint);assert.deepEqual(Object.keys(body).sort(),["aps","crew"]);
      assert.equal(body.aps.alert.body,"A job needs your attention.");
      const status=responses[requests-1];res.writeHead(status,{"content-type":"application/json"});
      res.end(status===200?"":JSON.stringify({reason:status===410?"Unregistered":status===400?"BadDeviceToken":status===403?"ExpiredProviderToken":"Unavailable",...(status===410?{timestamp:Date.now()}: {})}));
    });
  });
  const client=new ApnsClient(settings,keys.privateKey,origin=>{origins.push(origin);return fake.session();});
  assert.deepEqual(await client.send(registration,hint,"blocked"),{kind:"delivered"});
  assert.deepEqual(await client.send(registration,hint,"blocked"),{kind:"retry",failure:"server_error",afterMs:900_000});
  assert.deepEqual(await client.send(registration,hint,"blocked"),{kind:"retry",failure:"throttled",afterMs:60_000});
  const invalid=await client.send(registration,hint,"blocked");assert.equal(invalid.kind,"failed");assert.ok("invalidatedAt" in invalid);
  assert.deepEqual(await client.send(registration,hint,"blocked"),{kind:"failed",failure:"invalid_registration"});
  assert.deepEqual(await client.send(registration,hint,"blocked"),{kind:"retry",failure:"provider_rejected",afterMs:60_000});
  assert.deepEqual(await client.send({...registration,environment:"production"},hint,"blocked"),{kind:"failed",failure:"provider_rejected"});
  assert.equal(requests,6);
  const production=new ApnsClient({...settings,destinations:[{topic:registration.topic,environment:"production"}]},keys.privateKey,origin=>{origins.push(origin);return fake.session();});
  assert.deepEqual(await production.send({...registration,environment:"production"},hint,"blocked"),{kind:"delivered"});
  assert.equal(requests,7);assert.ok(origins.slice(0,6).every(origin=>origin==="https://api.sandbox.push.apple.com"));assert.equal(origins[6],"https://api.push.apple.com");
});

test("delivery retries preserve job state, consume bounded attempts and erase active token snapshots",async t=>{
  const f=await fixture(t);await f.register();await f.notice();let sends=0;
  const sender=new JobNotificationDelivery(f.store,{send:async()=>{sends++;return {kind:"retry",failure:"server_error",afterMs:900_000};}});
  const state=await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId));
  assert.equal(await sender.fanout(),1);assert.equal(await sender.fanout(),0);
  for(let i=0;i<5;i++){
    assert.equal(await sender.tick(),true);
    const {rows:[row]}=await f.pool.query("SELECT attempts,status,token,due_at>clock_timestamp()+interval '14 minutes' AS delayed FROM birbcrew_ts.job_notification_deliveries");
    assert.equal(row.attempts,i+1);assert.equal(row.token,null);assert.equal(row.status,i===4?"failed":"pending");assert.equal(row.delayed,true);
    assert.equal(await sender.tick(),false);
    await f.pool.query("UPDATE birbcrew_ts.job_notification_deliveries SET due_at=clock_timestamp()-interval '1 second'");
  }
  assert.equal(await sender.tick(),false);assert.equal(sends,5);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_notification_attempts WHERE outcome='retry'")).rows[0].n,5);
  assert.deepEqual(await f.store.transaction(db=>f.jobs.get(db,f.key.ownerId,f.key.jobId)),state);assert.equal((await f.inbox()).unreadCount,1);
});

test("a late 410 cannot invalidate a newer confirmation; concurrent replay sends each claimed attempt once",async t=>{
  const f=await fixture(t);await f.register();await f.notice();let sends=0,release:(value:ApnsResult)=>void=()=>{};
  const response=new Promise<ApnsResult>(resolve=>{release=resolve;});
  const sender=new JobNotificationDelivery(f.store,{send:async()=>{sends++;return response;}});await sender.fanout();
  const value=await sender.claim();assert.ok(value);
  const first=sender.dispatch(value);
  while(!sends)await new Promise(resolve=>setTimeout(resolve,5));
  await sender.dispatch(value);assert.equal(sends,1);
  await f.register();release({kind:"failed",failure:"invalid_registration",invalidatedAt:Date.now()});await first;
  const {rows:[row]}=await f.pool.query("SELECT active,generation::int,token FROM birbcrew_ts.device_push_registrations");
  assert.deepEqual(row,{active:true,generation:2,token:registration.token});
  await sender.dispatch(value);assert.equal(sends,1);
  await f.notice();await sender.fanout();const next=await sender.claim();assert.ok(next);
  await f.auth.within(f.a.header,(db,actor)=>f.auth.revoke(db,actor.ownerId,actor.deviceId));await sender.dispatch(next);
  assert.equal(sends,1);assert.equal((await f.pool.query("SELECT status FROM birbcrew_ts.job_notification_deliveries WHERE notification_id=$1",[next.notificationId])).rows[0].status,"cancelled");
});

test("expired in-flight claims become new durable attempts after restart; current invalid registrations are disabled",async t=>{
  const f=await fixture(t);await f.register();await f.notice();let sends=0;
  const sender=new JobNotificationDelivery(f.store,{send:async()=>{sends++;return {kind:"failed",failure:"invalid_registration",invalidatedAt:Date.now()};}});
  await sender.fanout();const lost=await sender.claim();assert.ok(lost);
  await f.pool.query("UPDATE birbcrew_ts.job_notification_deliveries SET lease_until=clock_timestamp()-interval '1 second'");
  const next=await sender.claim();assert.ok(next);assert.notEqual(next.attemptId,lost.attemptId);assert.equal(next.ordinal,2);
  await sender.dispatch(lost);assert.equal(sends,0);await sender.dispatch(next);assert.equal(sends,1);
  assert.deepEqual((await f.pool.query("SELECT active,token FROM birbcrew_ts.device_push_registrations")).rows[0],{active:false,token:null});
  assert.deepEqual((await f.pool.query("SELECT outcome FROM birbcrew_ts.job_notification_attempts ORDER BY ordinal")).rows.map(x=>x.outcome),["retry","failed"]);
});

test("committed job notifications traverse the actual APNs HTTP/2 adapter without leaking job content",async t=>{
  const f=await fixture(t);await f.register();await f.notice();let requests=0;
  const fake=await http2(t,(req,res)=>{
    const chunks:Buffer[]=[];req.on("data",chunk=>chunks.push(Buffer.from(chunk)));req.on("end",()=>{
      requests++;const text=Buffer.concat(chunks).toString();assert.ok(!text.includes("PRIVATE"));
      const body=JSON.parse(text);assert.equal(body.aps.alert.body,"PR repair is waiting for its budget to reset.");assert.equal(body.crew.jobId,f.key.jobId);
      res.writeHead(requests===1?503:200);res.end(requests===1?JSON.stringify({reason:"ServiceUnavailable"}):"");
    });
  });
  const key=generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey;
  const delivery=new JobNotificationDelivery(f.store,new ApnsClient(settings,key,()=>fake.session()));
  assert.equal(await delivery.tick(),true);assert.equal(requests,1);assert.equal(await delivery.tick(),false);
  await f.pool.query("UPDATE birbcrew_ts.job_notification_deliveries SET due_at=clock_timestamp()-interval '1 second'");
  assert.equal(await delivery.tick(),true);assert.equal(requests,2);
  assert.equal((await f.pool.query("SELECT status FROM birbcrew_ts.job_notification_deliveries")).rows[0].status,"delivered");
  assert.equal((await f.inbox()).unreadCount,1);
});

test("operator signing keys require private regular files and the correct elliptic curve",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"crew-apns-key-"));t.after(()=>rm(directory,{recursive:true,force:true}));
  const keyFile=join(directory,"key.p8"),config=join(directory,"apns.json");
  const key=generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({type:"pkcs8",format:"pem"});
  await writeFile(keyFile,key,{mode:0o600});await writeFile(config,JSON.stringify({...settings,keyFile}));
  assert.ok(await loadApnsClient(config));await chmod(keyFile,0o644);await assert.rejects(loadApnsClient(config));await chmod(keyFile,0o600);
  const link=join(directory,"alias.p8");await symlink(keyFile,link);await writeFile(config,JSON.stringify({...settings,keyFile:link}));await assert.rejects(loadApnsClient(config));
  await writeFile(config,JSON.stringify({...settings,keyFile}));
  await writeFile(keyFile,generateKeyPairSync("ec",{namedCurve:"secp384r1"}).privateKey.export({type:"pkcs8",format:"pem"}));
  await assert.rejects(loadApnsClient(config));
});

test("an invalidation timestamp older than the current confirmation preserves that registration",async t=>{
  const f=await fixture(t);await f.register();await f.notice();
  const delivery=new JobNotificationDelivery(f.store,{send:async()=>({kind:"failed",failure:"invalid_registration",invalidatedAt:Date.now()-60_000})});
  assert.equal(await delivery.tick(),true);
  assert.deepEqual((await f.pool.query("SELECT active,generation::int,token FROM birbcrew_ts.device_push_registrations")).rows[0],{active:true,generation:1,token:registration.token});
});
