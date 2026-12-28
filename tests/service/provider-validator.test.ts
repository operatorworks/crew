import assert from "node:assert/strict";
import test from "node:test";
import {validateProvider} from "../../src/service/provider-validator.ts";

test("read-only validation binds the returned model, destination and credential",async () => {
  const input = {template:{provider:"anthropic",id:"fixture",model:"claude-fixture",validation:{kind:"read_only"},
    secretFields:["apiKey"],policyDigest:"f".repeat(64)},secrets:{apiKey:"fixture"}};
  let calls = 0;
  const transport: typeof fetch = async (url,init) => {
    calls++;
    assert.equal(url,"https://api.anthropic.com/v1/models/claude-fixture");
    assert.equal(init?.redirect,"error");
    assert.equal(new Headers(init?.headers).get("x-api-key"),"fixture");
    return Response.json({id:calls === 1 ? "other" : "claude-fixture"});
  };
  assert.equal(await validateProvider(input,transport),"unavailable");
  assert.equal(await validateProvider(input,transport),"validated");
  assert.equal(await validateProvider(input,async () => new Response(null,{status:401})),"invalid_credential");
  assert.equal(await validateProvider({...input,secrets:{apiKey:"fixture",sibling:"other"}},transport),"unsupported_runtime");
  assert.equal(calls,2);
});
