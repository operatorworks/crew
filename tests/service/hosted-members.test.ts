import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {nativeDatabase,enrolled} from "./native-fixtures.ts";
import {createDeviceGateway} from "../../src/service/device-api.ts";

test("registered hosted profiles remain selectable on a paired gateway",async t=>{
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
    for (const route of ["image-models", "members/"+randomUUID()+"/images"]) {
      assert.equal((await call(route)).status,404);
    }
    assert.equal((await call("members",{engine:"image",profile:"retired",requestId:randomUUID()})).status,400);
    const upload = await fetch(new URL("/v1/image-inputs",endpoint), {
      method:"POST", headers:{authorization:owner.header,"content-type":"image/png"},body:new Uint8Array([0x89,0x50])
    });
    assert.ok([400,404,413].includes(upload.status));
    assert.equal((await pool.query("SELECT to_regclass('birbcrew_ts.image_inputs') AS inputs")).rows[0].inputs,null);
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
