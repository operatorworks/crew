import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createDeviceGateway } from "../../src/service/device-api.ts";
import { enrolled,nativeDatabase } from "./native-fixtures.ts";

test("push confirmations rotate their generation and opt-out preserves a token-free tombstone",async t=>{
  const f=await nativeDatabase(t),device=await enrolled(f.auth),input={token:"ab".repeat(32),topic:"com.birbcrew.CrewIOS",environment:"sandbox"};
  const register=(value:unknown=input)=>f.auth.within(device.header,(db,actor)=>f.auth.registerPush(db,actor,value));
  const saved=async()=>{
    const {rows:[row]}=await f.pool.query("SELECT generation::int,token,active,disabled_at FROM birbcrew_ts.device_push_registrations WHERE device_id=$1",[device.deviceId]);return row;
  };
  assert.deepEqual(await register(),{registered:true});assert.equal((await saved()).generation,1);
  assert.deepEqual(await register(),{registered:true});assert.equal((await saved()).generation,2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.device_push_registrations")).rows[0].n,1);
  assert.deepEqual(await f.auth.within(device.header,(db,actor)=>f.auth.unregisterPush(db,actor)),{registered:false});
  const disabled=await saved();assert.equal(disabled.active,false);assert.equal(disabled.token,null);assert.equal(disabled.generation,2);assert.ok(disabled.disabled_at);
  await f.auth.within(device.header,(db,actor)=>f.auth.unregisterPush(db,actor));assert.deepEqual(await saved(),disabled);
  await register({...input,token:"cd".repeat(48)});assert.equal((await saved()).generation,3);assert.equal((await saved()).active,true);
  await f.auth.within(device.header,(db,actor)=>f.auth.revoke(db,actor.ownerId,actor.deviceId));
  assert.equal((await saved()).active,false);assert.equal((await saved()).token,null);
  await assert.rejects(register());
});

test("public push registration is authenticated, device-scoped and rejects wrong topics or malformed tokens",async t=>{
  const f=await nativeDatabase(t),a=await enrolled(f.auth),b=await enrolled(f.auth),input={token:"ab".repeat(32),topic:"com.birbcrew.CrewIOS",environment:"sandbox"};
  const server=createDeviceGateway(f.store);server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();assert.ok(address && typeof address!=="string");const url=`http://127.0.0.1:${address.port}/v1/devices/current/push`;
  const put=(body:unknown,authorization=a.header)=>fetch(url,{method:"PUT",headers:{Authorization:authorization},body:JSON.stringify(body)});
  assert.equal((await put(input,"Bearer invalid")).status,401);
  for(const invalid of [{...input,token:"a".repeat(65)},{...input,token:"AB".repeat(32)},{...input,topic:"com.birbcrew.CrewMac"},
    {...input,environment:"other"},{...input,deviceId:b.deviceId}])assert.equal((await put(invalid)).status,400);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.device_push_registrations")).rows[0].n,0);
  const first=await put(input);assert.equal(first.status,200);assert.deepEqual(await first.json(),{registered:true});
  assert.equal((await put({...input,token:"ef".repeat(40)},b.header)).status,200);
  const {rows}=await f.pool.query("SELECT owner_id,device_id,token FROM birbcrew_ts.device_push_registrations ORDER BY device_id");
  assert.equal(rows.find(row=>row.device_id===a.deviceId)?.owner_id,a.ownerId);assert.equal(rows.find(row=>row.device_id===a.deviceId)?.token,input.token);
  assert.equal(rows.find(row=>row.device_id===b.deviceId)?.owner_id,b.ownerId);
  const listed=await fetch(url.replace("/current/push",""),{headers:{Authorization:a.header}});assert.equal(listed.status,200);assert.ok(!JSON.stringify(await listed.json()).includes(input.token));
  const removed=await fetch(url,{method:"DELETE",headers:{Authorization:a.header}});assert.equal(removed.status,200);assert.deepEqual(await removed.json(),{registered:false});
  assert.equal((await f.pool.query("SELECT active FROM birbcrew_ts.device_push_registrations WHERE device_id=$1",[b.deviceId])).rows[0].active,true);
});
