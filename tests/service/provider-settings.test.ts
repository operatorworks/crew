import {runProviderController} from "../../src/service/provider-controller.ts";
import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {reserveValidation,consumeValidation} from "../../src/service/provider-validation.ts";
import {rotateProviderKeys} from "../../src/service/provider-rotation.ts";
import {createDeviceGateway} from "../../src/service/device-api.ts";
import {enrolled,nativeDatabase} from "./native-fixtures.ts";

test("paired settings serialize initial saves, redact receipts and revoke ciphertext", async t => {
  const {auth,store,pool} = await nativeDatabase(t);
  const a = await enrolled(auth), b = await enrolled(auth,a.ownerId), other = await enrolled(auth);
  const dir = await mkdtemp(join(tmpdir(),"crew-provider-test-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file = join(dir,"templates.json");
  const policy = {provider:"openai",id:"fixture",model:"fixture",
    validation:{kind:"paid_probe",maxInputTokens:64,maxOutputTokens:8,deadlineMs:5000},secretFields:["apiKey"]};
  await writeFile(file,JSON.stringify([policy]));
  await writeFile(join(dir,"crew-provider-key-v1"),randomBytes(32),{mode:0o600});
  process.env.CREW_PROVIDER_TEMPLATES = file;
  process.env.CREDENTIALS_DIRECTORY = dir;
  const server = createDeviceGateway(store);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise<void>(resolve => {server.closeAllConnections();server.close(() => resolve());}));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/v1/provider-settings";
  const sentinel = randomBytes(30).toString("hex");
  const payload = (operationId:string) => JSON.stringify({operationId,expectedRevision:0,templateIds:["fixture"],secrets:{apiKey:sentinel}});
  const ids = [randomUUID(),randomUUID()];
  const put = (authorization:string,body:string) => fetch(url+"/openai",{method:"PUT",headers:{authorization},body});
  const results = await Promise.all([put(a.header,payload(ids[0])),put(b.header,payload(ids[1]))]);
  assert.deepEqual(results.map(r=>r.status).sort(),[202,409]);
  const winner = ids[results.findIndex(r=>r.status===202)];
  assert.equal((await put(a.header,payload(winner))).status,202);
  for (const path of ["", "/operations/"+winner]) {
    const r = await fetch(url+path,{headers:{authorization:a.header}});
    assert.equal(r.status,200);
    assert.equal(r.headers.get("cache-control"),"no-store");
    assert.ok(!(await r.text()).includes(sentinel));
  }
  assert.equal((await fetch(url+"/operations/"+winner,{headers:{authorization:other.header}})).status,404);
  assert.equal((await put(a.header,"x".repeat(98305))).status,413);
  const oldFile = join(dir,"crew-provider-key-v1");
  const newFile = join(dir,"crew-provider-key-v2");
  await writeFile(newFile,randomBytes(32),{mode:0o600});
  await rotateProviderKeys(pool,2);
  await rm(oldFile);
  await rotateProviderKeys(pool,2);
  assert.equal((await pool.query("SELECT wrapping_version FROM birbcrew_ts.provider_secrets")).rows[0].wrapping_version,2);
  await assert.rejects(pool.query("UPDATE birbcrew_ts.provider_secrets SET wrapping_version=1"),/provider wrapping version unavailable/);
  await t.test("a fresh save uses the committed wrapping version after rotation",async () => {
    const second=await enrolled(auth);
    assert.equal((await put(second.header,payload(randomUUID()))).status,202);
    const {rows:[saved]}=await pool.query("SELECT wrapping_version FROM birbcrew_ts.provider_secrets WHERE owner_id=$1",[second.ownerId]);
    assert.equal(saved.wrapping_version,2);
    assert.equal((await fetch(url+"/openai",{method:"DELETE",headers:{authorization:second.header,"if-match":"1","idempotency-key":randomUUID()}})).status,202);
  });
  const settings = await (await fetch(url,{headers:{authorization:a.header}})).json();
  const policyDigest = settings.templates[0].policyDigest;
  const testConnection = () => fetch(url+"/openai/test",{method:"POST",headers:{authorization:a.header},
    body:JSON.stringify({expectedRevision:1,operationId:randomUUID(),templateId:"fixture",policyDigest})});
  await writeFile(file,JSON.stringify([{...policy,validation:{...policy.validation,maxOutputTokens:32}}]));
  assert.equal((await testConnection()).status,400);
  assert.equal((await pool.query("SELECT probe_consented_at FROM birbcrew_ts.provider_models")).rows[0].probe_consented_at,null);
  await writeFile(file,JSON.stringify([policy]));
  assert.equal((await testConnection()).status,202);
  assert.equal((await testConnection()).status,409);
  assert.equal((await pool.query("SELECT probe_consented_at IS NOT NULL AND probe_consumed_at IS NULL AS waiting FROM birbcrew_ts.provider_models")).rows[0].waiting,true);
  const {rows:[model]} = await pool.query("SELECT profile FROM birbcrew_ts.provider_models WHERE owner_id=$1",[a.ownerId]);
  const idsForLaunch = await Promise.all([reserveValidation(store,model.profile),reserveValidation(store,model.profile)]);
  const launches = idsForLaunch.filter((id): id is string => !!id);
  assert.equal(launches.length,1);
  const delivered = await Promise.all([consumeValidation(store,launches[0]),consumeValidation(store,launches[0])]);
  assert.equal(delivered.filter(Boolean).length,1);
  assert.ok(delivered.some(result => result?.secrets.apiKey === sentinel));
  assert.equal(await reserveValidation(store,model.profile),undefined);
  await t.test("spent consent settles after launcher loss without a second dispatch",async () => {
    // The launcher disappeared after consent was spent. Restart reconciliation
    // against an absent socket and verify the stored attempt settles without dispatch.
    await pool.query("UPDATE birbcrew_ts.provider_models SET validation_after=clock_timestamp()");
    const controller=new AbortController();
    const reconciling=runProviderController(store,join(dir,"absent.sock"),controller.signal);
    try {
      let status="";
      for(let i=0;i<50 && status!=="unavailable";i++){
        status=(await pool.query("SELECT status FROM birbcrew_ts.provider_models")).rows[0].status;
        if(status!=="unavailable")await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.equal(status,"unavailable");
      assert.equal(await reserveValidation(store,model.profile),undefined);
    } finally { controller.abort(); await reconciling; }
  });
  await writeFile(newFile,randomBytes(32));
  await writeFile(join(dir,"crew-provider-key-v3"),randomBytes(32),{mode:0o600});
  await assert.rejects(rotateProviderKeys(pool,3),/provider_secret_unavailable/);
  assert.equal((await pool.query("SELECT version FROM birbcrew_ts.provider_wrapping_policy")).rows[0].version,2);
  await pool.query("INSERT INTO birbcrew_ts.profiles(name,engine,account_digest,volume) VALUES($1,'codex',$2,$3)",
    [model.profile,randomBytes(32),randomUUID()]);
  const listed = async (authorization:string) => {
    const response = await fetch(new URL("/v1/hosted-profiles",url),{headers:{authorization}});
    assert.equal(response.status,200);
    return (await response.json()).registeredProfiles.length;
  };
  assert.equal(await listed(a.header),0);
  // Model the poller's public readiness lease. No adapter or paid request runs in this fixture.
  await pool.query("UPDATE birbcrew_ts.provider_models SET status='ready',lease_until=clock_timestamp()+interval '10 seconds'");
  assert.equal((await testConnection()).status,409);
  assert.equal(await listed(a.header),1);
  assert.equal(await listed(other.header),0);
  const spawn = {ownerId:a.ownerId,engine:"codex" as const,profile:model.profile,requestId:randomUUID()};
  await assert.rejects(store.spawn({...spawn,ownerId:other.ownerId}));
  await t.test("a changed model cannot reuse a ready binding",async () => {
    await writeFile(file,JSON.stringify([{...policy,model:"replaced"}]));
    assert.equal(await listed(a.header),0);
    assert.equal((await (await fetch(url,{headers:{authorization:a.header}})).json()).models[0].status,"unavailable");
    await assert.rejects(store.spawn(spawn));
    await writeFile(file,JSON.stringify([policy]));
  });
  const member = await store.spawn(spawn);
  const removed = await fetch(url+"/openai",{method:"DELETE",headers:{authorization:a.header,"if-match":"1","idempotency-key":randomUUID()}});
  assert.equal(removed.status,202);
  await pool.query("UPDATE birbcrew_ts.provider_operations SET expires_at=clock_timestamp() WHERE operation_id=$1",[winner]);
  assert.equal((await fetch(url+"/operations/"+winner,{headers:{authorization:a.header}})).status,404);
  assert.equal((await put(a.header,payload(winner))).status,409);
  assert.equal(await listed(a.header),0);
  assert.equal((await store.spawn(spawn)).memberId,member.memberId);
  await assert.rejects(store.spawn({...spawn,requestId:randomUUID()}));
  assert.equal((await pool.query("SELECT * FROM birbcrew_ts.provider_secrets")).rowCount,0);
  assert.equal((await pool.query("SELECT revision FROM birbcrew_ts.provider_settings")).rows[0].revision,2);
});
