import {providerEngines} from "./provider-bindings.ts";
import type {ResolvedTemplate} from "./provider-templates.ts";
import {createConnection} from "node:net";
import {once} from "node:events";
import {authenticateUnixPeer} from "./unix-peer.ts";
import {runnerResultSchema} from "./supervisor.ts";
import type {Checkpoint} from "./domain.ts";

async function exchange(id: string, text: string, checkpoint: Checkpoint | null,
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
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } finally { socket.destroy(); }
}

export async function runManagedLaunch(...args:Parameters<typeof exchange>) {
  const result = runnerResultSchema.parse(await exchange(...args));
  if (result.kind !== "complete") throw new Error("managed_result_unavailable");
  return result;
}

export async function recoverManagedProposal(...args:Parameters<typeof exchange>) {
  const reply = await exchange(...args);
  if (reply === null) return null;
  const result = runnerResultSchema.parse(reply);
  if (result.kind !== "pending") throw new Error("managed_recovery_unavailable");
  return result;
}

export async function qualifyManagedLauncher(path: string, template?: ResolvedTemplate) {
  const socket = createConnection({path,signal:AbortSignal.timeout(15000)});
  socket.on("error",() => {});
  try {
    await once(socket,"connect");
    await authenticateUnixPeer(socket,[0],process.env.CREW_PROVIDER_PEER_HELPER);
    socket.write(JSON.stringify(template ? {purpose:"qualify",engine:providerEngines[template.provider],template} : {purpose:"health"})+"\n");
    let reply = "";
    for await (const chunk of socket) {
      if (reply.length + chunk.length > 33) throw new Error("managed_launcher_unavailable");
      reply += chunk.toString("ascii");
    }
    if (template ? reply !== "qualified\n" : !/^[0-9a-f]{32}\n$/.test(reply)) throw new Error("managed_launcher_unavailable");
    return reply.trim();
  } finally { socket.destroy(); }
}
