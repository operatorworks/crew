import { spawn } from "node:child_process";
import { lstat,realpath } from "node:fs/promises";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const peer=z.strictObject({pid:z.int().positive(),uid:z.int().nonnegative(),gid:z.int().nonnegative()});
const descriptor=z.object({_handle:z.object({fd:z.int().nonnegative()})});
const defaultHelper=fileURLToPath(new URL("../../.proof/bin/job-peer-credentials",import.meta.url));

export class UnixPeerRefused extends Error {
  constructor(){super("unix_peer_unverified");this.name="UnixPeerRefused";}
}

/** The Node version is pinned because its Unix socket descriptor is internal.
 * Duplicate that live descriptor into a credential-free native reader; a path,
 * HTTP header, request body or caller-supplied numeric UID proves no identity. */
export async function authenticateUnixPeer(socket:Socket,allowedUids:readonly number[],helper=defaultHelper){
  if(process.version!=="v24.22.3" || socket.destroyed)throw new UnixPeerRefused();
  const info=await lstat(helper),uid=process.getuid?.();
  if(!info.isFile() || info.nlink!==1 || (info.uid!==0 && info.uid!==uid) || (info.mode&0o022) || !(info.mode&0o100) || await realpath(helper)!==helper)throw new UnixPeerRefused();
  if(socket.destroyed)throw new UnixPeerRefused();
  const fd=descriptor.parse(socket)._handle.fd;
  const result=await new Promise<string>((resolve,reject)=>{
    // spawn duplicates fd synchronously before control returns to the event
    // loop. The reader keeps that connection even if its original socket ends.
    const child=spawn(helper,[],{env:{},stdio:["ignore","pipe","pipe",fd]});
    let output="",bytes=0;
    const timer=setTimeout(()=>child.kill("SIGKILL"),2000);
    child.once("error",()=>{clearTimeout(timer);reject(new UnixPeerRefused());});
    child.once("close",code=>{clearTimeout(timer);if(code!==0 || bytes>4096)reject(new UnixPeerRefused());else resolve(output);});
    const {stdout,stderr}=child;if(!stdout || !stderr){child.kill("SIGKILL");reject(new UnixPeerRefused());return;}
    stdout.on("data",(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>4096)child.kill("SIGKILL");else output+=chunk.toString("utf8");});
    stderr.on("data",(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>4096)child.kill("SIGKILL");});
  });
  const actual=peer.parse(JSON.parse(result));
  if(!allowedUids.includes(actual.uid))throw new UnixPeerRefused();
  return actual;
}
