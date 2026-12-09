import assert from "node:assert/strict";
import test from "node:test";
import { codingJson } from "../../src/service/coding-json.ts";

test("SQL coding JSON preserves exact text and literal objects using its reserved key",()=>{
  for(const value of [null,{text:"unchanged 🪶"},{text:"\u0000e\u0301\ud800",items:["a\u0000b"]},
    {$crewCodingJSON:{kind:"string",data:Buffer.from('"untrusted literal"').toString("base64")}},
    {nested:{$crewCodingJSON:"literal\u0000key",text:"\u0000"}}]) {
    const encoded=codingJson.stringify(value);
    assert.ok(!encoded.includes("\\u0000"));
    assert.deepEqual(codingJson.read(JSON.parse(encoded)),value);
  }
  const legacy={input:{kind:"read",path:"source.txt"},state:{kind:"dispatched"}};
  assert.equal(codingJson.stringify(legacy),JSON.stringify(legacy));assert.deepEqual(codingJson.read(legacy),legacy);
});

test("corrupt SQL coding envelopes fail rather than silently changing text",()=>{
  for(const payload of [{kind:"string",data:"not-base64"},{kind:"string",data:Buffer.from("{}").toString("base64")},
    {kind:"literal",data:Buffer.from('"wrong shape"').toString("base64")},
    {kind:"string",data:Buffer.from([0xff]).toString("base64")}])assert.throws(()=>codingJson.read({$crewCodingJSON:payload}));
});
