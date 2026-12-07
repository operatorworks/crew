import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp,rm } from "node:fs/promises";
import { createConnection,createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { authenticateUnixPeer,UnixPeerRefused } from "../../src/service/unix-peer.ts";

test("Unix control authentication reads actual kernel credentials and ignores supplied identity bytes",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"crew-unix-peer-")),path=join(directory,"control.sock"),pending=new Set<Promise<void>>();
  const uid=process.getuid?.(),gid=process.getgid?.();assert.ok(uid!==undefined && gid!==undefined);
  let allowed=uid;
  const server=createServer(socket=>{
    socket.on("data",()=>{});
    const work=(async()=>{try{socket.end(JSON.stringify(await authenticateUnixPeer(socket,[allowed])));}catch(error){assert.ok(error instanceof UnixPeerRefused);socket.end("denied");}})();
    pending.add(work);void work.finally(()=>pending.delete(work));
  });
  server.listen(path);await once(server,"listening");
  t.after(async()=>{await Promise.all(pending);await new Promise<void>(done=>server.close(()=>done()));await rm(directory,{recursive:true,force:true});});
  async function request(){
    const client=createConnection(path),chunks:Buffer[]=[];client.on("data",chunk=>chunks.push(chunk));
    await once(client,"connect");client.write('{"uid":0,"pid":1,"header":"trusted-root"}');await once(client,"end");client.destroy();return Buffer.concat(chunks).toString();
  }
  assert.deepEqual(JSON.parse(await request()),{pid:process.pid,uid,gid});
  allowed=uid+1;assert.equal(await request(),"denied");
});

test("TCP sockets cannot pass the Unix peer credential boundary",async t=>{
  const pending=new Set<Promise<void>>();
  const server=createServer(socket=>{
    const work=(async()=>{await assert.rejects(authenticateUnixPeer(socket,[0,process.getuid?.()??0]),UnixPeerRefused);socket.end("denied");})();
    pending.add(work);void work.finally(()=>pending.delete(work));
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
  t.after(async()=>{await Promise.all(pending);await new Promise<void>(done=>server.close(()=>done()));});
  const client=createConnection(address.port,"127.0.0.1"),chunks:Buffer[]=[];client.on("data",chunk=>chunks.push(chunk));await once(client,"end");client.destroy();
  assert.equal(Buffer.concat(chunks).toString(),"denied");
});
