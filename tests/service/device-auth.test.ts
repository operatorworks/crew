import assert from "node:assert/strict";
import { randomBytes,randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { DeviceAuth, NativeApiError, parseDeviceBearer, sha256 } from "../../src/service/device-auth.ts";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { MemberStore } from "../../src/service/store.ts";
import { Pool } from "pg";
import { enrolled,nativeDatabase } from "./native-fixtures.ts";

const code = (name: string) => (error: unknown) => error instanceof NativeApiError && error.code === name;

test("canonical device bearer syntax rejects static tokens, padding and noncanonical secrets", () => {
  const deviceId=randomUUID(), secret=randomBytes(32).toString("base64url");
  assert.equal(parseDeviceBearer(`Bearer crewd.${deviceId}.${secret}`).deviceId,deviceId);
  for (const value of [undefined,"Bearer secret",`bearer crewd.${deviceId}.${secret}`,`Bearer crewd.${deviceId.toUpperCase()}.${secret}`,
    `Bearer crewd.${deviceId}.${secret}=`,`Bearer crewd.${deviceId}.${"_".repeat(43)}`]) assert.throws(() => parseDeviceBearer(value),code("authentication_required"));
});

test("one-use invitation races have one winner; exact lost-reply redemption recovers with the saved bearer", async t => {
  const {auth,pool}=await nativeDatabase(t), owner=randomUUID();
  const {invitation}=await auth.store.transaction(db => auth.invitation(db,owner));
  const make=() => ({invitation,deviceId:randomUUID(),bearerDigest:sha256(randomUUID()).toString("hex"),name:"Mac",platform:"macos"});
  const a=make(),b=make();
  const outcomes=await Promise.allSettled([auth.redeem(a,randomUUID()),auth.redeem(b,randomUUID())]);
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length,1);
  const winner=outcomes[0].status === "fulfilled" ? a : b;
  const recovered=await auth.redeem(winner,randomUUID());
  assert.equal(recovered.deviceId,winner.deviceId);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.devices")).rows[0].n,1);
  await assert.rejects(auth.redeem({...winner,name:"Changed"},randomUUID()),code("invitation_consumed"));
  await pool.query("UPDATE birbcrew_ts.device_pairings SET consumed_at=clock_timestamp()-interval '25 hours'");
  await assert.rejects(auth.redeem(winner,randomUUID()),code("invitation_consumed"));
});

test("expired invitations, inactivity, foreign-owner access, invite caps and rate limits fail closed", async t => {
  const {auth,pool}=await nativeDatabase(t), a=await enrolled(auth),b=await enrolled(auth);
  await assert.rejects(auth.within(a.header,(db,actor) => auth.revoke(db,actor.ownerId,b.deviceId)),code("not_found"));
  for (let n=0;n<8;n++) await auth.within(a.header,(db,actor) => auth.invitation(db,actor.ownerId));
  await assert.rejects(auth.within(a.header,(db,actor) => auth.invitation(db,actor.ownerId)),code("pairing_limit"));
  const {invitation}=await auth.store.transaction(db => auth.invitation(db,b.ownerId));
  await pool.query("UPDATE birbcrew_ts.device_pairings SET expires_at=clock_timestamp()-interval '1 second' WHERE invitation_digest=$1",[sha256(invitation)]);
  await assert.rejects(auth.redeem({...a.input,invitation,deviceId:randomUUID()},randomUUID()),code("invitation_expired"));
  const source=randomUUID();
  for(let n=0;n<10;n++) await assert.rejects(auth.redeem({},source));
  await assert.rejects(auth.redeem({},source),code("pairing_rate_limited"));
  await pool.query("UPDATE birbcrew_ts.devices SET last_seen_at=clock_timestamp()-interval '181 days' WHERE device_id=$1",[a.deviceId]);
  await assert.rejects(auth.within(a.header,async () => true),code("authentication_required"));
  assert.equal(await auth.validForStream(a.header),false);
  assert.equal(await auth.validForStream(b.header),true);
});

test("revocation serializes against admission; other devices remain authenticated", async t => {
  const {auth,pool}=await nativeDatabase(t), a=await enrolled(auth),b=await enrolled(auth,a.ownerId);
  let release!: () => void, started!: () => void;
  const gate=new Promise<void>(resolve => {release=resolve;}), ready=new Promise<void>(resolve => {started=resolve;});
  const admitted=auth.within(a.header,async () => {started();await gate;return "admitted";});
  await ready;
  let revoked=false;
  const revoke=auth.within(b.header,async (db,actor) => {await auth.revoke(db,actor.ownerId,a.deviceId);revoked=true;});
  await new Promise(resolve => setTimeout(resolve,50));
  assert.equal(revoked,false);
  release(); assert.equal(await admitted,"admitted"); await revoke;
  await assert.rejects(auth.within(a.header,async () => true),code("authentication_required"));
  assert.equal(await auth.validForStream(a.header),false);
  assert.equal(await auth.within(b.header,async () => true),true);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.devices WHERE revoked_at IS NOT NULL")).rows[0].n,1);
});

test("public listener never enters static-token or legacy dispatch; pairing and device management work", async t => {
  const {store,auth}=await nativeDatabase(t), a=await enrolled(auth);
  const server=createDeviceGateway(store);server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async () => {server.closeAllConnections();await new Promise<void>(resolve => server.close(() => resolve()));});
  const address=server.address();assert.ok(address && typeof address !== "string");
  const url=`http://127.0.0.1:${address.port}`;
  for (const path of ["/members","/v1/members","/v1/conversations","/v1/devices","/v1/devices/pairings","/v1/models","/v1/jobs","/healthz"]) {
    const response=await fetch(url+path,{headers:{Authorization:"Bearer static-operator-token"}});
    assert.equal(response.status,401,path);
  }
  assert.equal((await fetch(url+"/v1/members",{headers:{Authorization:a.header}})).status,200);
  const list=await fetch(url+"/v1/devices",{headers:{Authorization:a.header}});assert.equal(list.status,200);
  const listed=await list.json();assert.deepEqual(listed,{devices:[a.device]});
  assert.equal(JSON.stringify(listed).includes(a.bearer),false);
  assert.equal((await fetch(url+"/v1/devices/pairings",{method:"POST",headers:{Authorization:a.header},body:"{}"})).status,201);
  const revoke=await fetch(url+`/v1/devices/${a.deviceId.toUpperCase()}/revoke`,{method:"POST",headers:{Authorization:a.header},body:"{}"});assert.equal(revoke.status,200);
  assert.equal((await fetch(url+"/v1/devices",{headers:{Authorization:a.header}})).status,401);
});

test("stream authentication has a one-second total deadline against an unresponsive database", async t => {
  const server=createServer(socket => {t.after(() => socket.destroy());});server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(() => {server.close();});
  const address=server.address();assert.ok(address && typeof address !== "string");
  const pool=new Pool({host:"127.0.0.1",port:address.port,user:"fixture",password:"fixture"});t.after(() => pool.end());
  const auth=new DeviceAuth(new MemberStore(pool));
  const start=performance.now();
  assert.equal(await auth.validForStream(`Bearer crewd.${randomUUID()}.${randomBytes(32).toString("base64url")}`),false);
  assert.ok(performance.now()-start<1500);
});

test("a missed revocation notification still closes observation within five seconds without controlling jobs",async t=>{
  const {watchDeviceAuthorization}=await import("../../src/service/device-auth.ts");
  const {auth}=await nativeDatabase(t),a=await enrolled(auth),b=await enrolled(auth,a.ownerId);
  let closed!:()=>void;
  const close=new Promise<void>(resolve=>{closed=resolve;});
  const stop=watchDeviceAuthorization(auth,a.header,closed);t.after(stop);
  await auth.within(b.header,(db,actor)=>auth.revoke(db,actor.ownerId,a.deviceId));
  const start=performance.now();
  await Promise.race([close,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(new Error("revoked stream did not close")),4500);timer.unref();})]);
  assert.ok(performance.now()-start<4500);
  assert.equal(await auth.within(b.header,async()=>true),true);
});
