import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { readFrames,piFrameByteLimit } from "../../src/service/pi-channel.ts";

function reader() {
  const stream=new PassThrough(),frames:unknown[]=[],errors:Error[]=[];
  readFrames(stream,value=>frames.push(value),error=>errors.push(error));
  return {stream,frames,errors};
}
test("Pi channel refuses a complete oversized line before parsing, and stops accepting later frames",()=>{
  const r=reader();r.stream.write('"'+"x".repeat(piFrameByteLimit)+'"\n{}\n');
  assert.equal(r.frames.length,0);assert.equal(r.errors[0]?.message,"Oversized Pi channel frame");
  r.stream.write("{}\n");assert.equal(r.errors.length,1);assert.equal(r.frames.length,0);
});
test("Pi channel counts fragmented multibyte bytes, including a newline in the final chunk",()=>{
  const r=reader();r.stream.write('"');r.stream.write("é".repeat(piFrameByteLimit/2));r.stream.write('"\n');
  assert.equal(r.frames.length,0);assert.equal(r.errors[0]?.message,"Oversized Pi channel frame");
});
test("Pi channel supports split UTF-8 and multiple frames but refuses malformed bytes",()=>{
  const r=reader(),bytes=Buffer.from('{"text":"🪶é"}\n[]\n');
  for(const byte of bytes) r.stream.write(Buffer.from([byte]));
  assert.deepEqual(r.frames,[{text:"🪶é"},[]]);assert.equal(r.errors.length,0);
  r.stream.write(Buffer.from([34,0xff,34,10]));assert.equal(r.errors[0]?.message,"Malformed Pi channel frame");
});
