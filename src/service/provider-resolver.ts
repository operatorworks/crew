import {createServer,type Socket} from "node:net";
import {lstat,chmod,unlink} from "node:fs/promises";
import {once} from "node:events";
import type {MemberStore} from "./store.ts";
import {authenticateUnixPeer} from "./unix-peer.ts";
import {consumeTurnLaunch} from "./provider-turn.ts";
import {z} from "zod";

async function requestLine(socket: Socket) {
  let input = "";
  for await (const chunk of socket.iterator({destroyOnReturn:false})) {
    if (input.length + chunk.length > 48) throw new Error("invalid_launch");
    input += chunk.toString("ascii");
    if (input.endsWith("\n")) return input.slice(0,-1);
  }
  throw new Error("invalid_launch");
}

export async function startTurnResolver(store: MemberStore, path: string) {
  const existing = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("resolver_path_unavailable");
    await unlink(path);
  }
  const clients = new Set<Socket>();
  const server = createServer(socket => {
    clients.add(socket);
    socket.on("error",() => socket.destroy());
    socket.once("close",() => clients.delete(socket));
    socket.setTimeout(10000,() => socket.destroy());
    async function resolve() {
      await authenticateUnixPeer(socket,[0],process.env.CREW_PROVIDER_PEER_HELPER);
      const request = await requestLine(socket);
      if (request === "health") { socket.end("available\n"); return; }
      if (request.startsWith("stopped ")) {
        const id = z.uuid().parse(request.slice(8));
        await store.transaction(async db => {
          await db.query(`UPDATE birbcrew_ts.native_launches n SET stopped=true FROM birbcrew_ts.provider_turn_launches l
            WHERE l.launch_id=$1 AND (n.conversation_id,n.request_id,n.token)=(l.conversation_id,l.request_id,l.token)`,[id]);
          await db.query(`UPDATE birbcrew_ts.text_runtime_cleanup_proofs p SET confirmed_at=clock_timestamp()
            FROM birbcrew_ts.provider_turn_launches l WHERE l.launch_id=$1 AND p.confirmed_at IS NULL
            AND (p.conversation_id,p.request_id,p.token)=(l.conversation_id,l.request_id,l.token)`,[id]);
        });
        socket.end("stopped\n");
        return;
      }
      const id = z.uuid().parse(request);
      const {rows:[member]} = await store.pool.query(`SELECT m.owner_id AS "ownerId",m.member_id AS "memberId",
        l.conversation_id AS "conversationId",m.profile,m.engine,l.purpose FROM birbcrew_ts.provider_turn_launches l
        JOIN birbcrew_ts.conversations c USING(conversation_id)
        JOIN birbcrew_ts.members m USING(owner_id,member_id,profile)
        WHERE launch_id=$1 AND NOT consumed AND expires_at>clock_timestamp()`,[id]);
      if (!member) throw new Error();
      socket.write(JSON.stringify(member)+"\n");
      if (await requestLine(socket) !== "consume") throw new Error();
      const descriptor = await consumeTurnLaunch(store,id);
      if (!descriptor || socket.destroyed) throw new Error();
      socket.setTimeout(180000);
      socket.write(JSON.stringify(descriptor)+"\n");
      // Losing the controller, the selected row, or its poller lease
      // disconnects the launcher and cancels the isolated runner.
      let checking = false;
      const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const active = await store.pool.query(`SELECT 1 FROM birbcrew_ts.provider_turn_launches l
            JOIN birbcrew_ts.provider_models b USING(profile,revision,poller_id)
            JOIN birbcrew_ts.installation_maintenance h ON h.singleton AND h.phase='open'
            JOIN birbcrew_ts.recovery_control r ON r.singleton AND r.phase='active'
            WHERE launch_id=$1 AND consumed AND b.status='ready' AND lease_until>clock_timestamp()`,[id]);
          if (!active.rowCount) socket.destroy();
        } catch { socket.destroy(); } finally { checking = false; }
      },250);
      socket.once("close",() => clearInterval(timer));
    }
    void resolve().catch(() => socket.destroy());
  });
  server.maxConnections = 64;
  server.listen(path);
  await once(server,"listening");
  await chmod(path,0o600);
  return async () => {
    const done = once(server,"close");
    server.close();
    for (const socket of clients) socket.destroy();
    await done;
  };
}
