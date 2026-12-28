import {createConnection} from "node:net";
import {once} from "node:events";
import {authenticateUnixPeer} from "./unix-peer.ts";
import {runnerResultSchema} from "./supervisor.ts";
import type {Checkpoint} from "./domain.ts";

export async function runManagedLaunch(id: string, text: string, checkpoint: Checkpoint | null,
  projectContext: string | undefined, signal: AbortSignal) {
  const path = process.env.CREW_PROVIDER_TURN_SOCKET;
  if (!path) throw new Error("managed_launcher_unavailable");
  const socket = createConnection({path,signal});
  socket.on("error",() => {});
  try {
    await once(socket,"connect");
    await authenticateUnixPeer(socket,[0],process.env.CREW_PROVIDER_PEER_HELPER);
    socket.write(JSON.stringify({id,text,checkpoint,projectContext})+"\n");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of socket) {
      size += chunk.length;
      if (size > 5*1024*1024) throw new Error("managed_result_unavailable");
      chunks.push(chunk);
    }
    const result = runnerResultSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
    if (result.kind === "delegated") throw new Error("managed_result_unavailable");
    return result;
  } finally { socket.destroy(); }
}

export async function qualifyManagedLauncher(path: string, engine?: string) {
  const socket = createConnection({path,signal:AbortSignal.timeout(15000)});
  socket.on("error",() => {});
  try {
    await once(socket,"connect");
    await authenticateUnixPeer(socket,[0],process.env.CREW_PROVIDER_PEER_HELPER);
    socket.write(JSON.stringify(engine ? {purpose:"qualify",engine} : {purpose:"health"})+"\n");
    let reply = "";
    for await (const chunk of socket) {
      if (reply.length + chunk.length > 32) throw new Error("managed_launcher_unavailable");
      reply += chunk.toString("ascii");
    }
    if (reply !== (engine ? "qualified\n" : "available\n")) throw new Error("managed_launcher_unavailable");
  } finally { socket.destroy(); }
}
