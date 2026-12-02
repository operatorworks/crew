import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { Pool } from "pg";
import { MemberStore } from "../../src/service/store.ts";
import { DeviceAuth, sha256 } from "../../src/service/device-auth.ts";

export async function nativeDatabase(t: TestContext) {
  const url = process.env.BIRBCREW_TEST_DATABASE_URL;
  assert.ok(url,"Set BIRBCREW_TEST_DATABASE_URL to disposable PostgreSQL");
  const admin = new Pool({connectionString:url});
  const name = "native_" + randomUUID().replaceAll("-","");
  await admin.query(`CREATE DATABASE "${name}"`);
  const connection = new URL(url); connection.pathname="/"+name;
  const pool = new Pool({connectionString:connection.toString()});
  t.after(async () => { await pool.end(); try { await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`); } finally { await admin.end(); } });
  const store = new MemberStore(pool);
  await store.migrate();
  return {store,pool,auth:new DeviceAuth(store)};
}
export async function enrolled(auth: DeviceAuth, ownerId: string=randomUUID()) {
  const {invitation} = await auth.store.transaction(db => auth.invitation(db,ownerId));
  const deviceId=randomUUID(), bearer=`crewd.${deviceId}.${randomBytes(32).toString("base64url")}`;
  const input={invitation,deviceId,bearerDigest:sha256(bearer).toString("hex"),name:"Fixture phone",platform:"ios"};
  const device=await auth.redeem(input,randomUUID());
  return {ownerId,deviceId,bearer,header:"Bearer "+bearer,input,device};
}
