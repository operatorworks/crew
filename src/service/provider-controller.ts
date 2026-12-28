import {startTurnResolver} from "./provider-resolver.ts";
import {createConnection} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {Pool} from "pg";
import {MemberStore} from "./store.ts";
import {authenticateUnixPeer} from "./unix-peer.ts";
import {reserveValidation,consumeValidation} from "./provider-validation.ts";
import {providerTemplates} from "./provider-templates.ts";
import {z} from "zod";

const outcome = z.enum(["validated","invalid_credential","unsupported_runtime","unavailable"]);

// Read one bounded ASCII line without closing the socket's writable half.
async function line(stream: AsyncIterator<Buffer>) {
  let value = "";
  while (value.length < 32) {
    const next = await stream.next();
    if (next.done || next.value.length + value.length > 32) break;
    value += next.value.toString("ascii");
    if (value.endsWith("\n")) return value.slice(0,-1);
  }
  throw new Error("launcher_unavailable");
}

async function validate(store: MemberStore, profile: string, path: string, signal: AbortSignal) {
  const socket = createConnection({path,signal});
  socket.on("error",() => {});
  socket.setTimeout(35000,() => socket.destroy(new Error("launcher_timeout")));
  try {
    await once(socket,"connect");
    await authenticateUnixPeer(socket,[0],process.env.CREW_PROVIDER_PEER_HELPER);
    const stream = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    socket.write("validate\n");
    if (await line(stream) !== "ready") return;
    const id = await reserveValidation(store,profile);
    if (!id) return;
    const scoped = await consumeValidation(store,id);
    if (!scoped) return;
    socket.write(JSON.stringify({template:scoped.template,secrets:scoped.secrets})+"\n");
    let checking = false;
    const fence = setInterval(async () => {
      if (checking || socket.destroyed) return;
      checking = true;
      try {
        const permitted = await store.pool.query(`SELECT 1 FROM birbcrew_ts.provider_models m
          JOIN birbcrew_ts.installation_maintenance h ON h.singleton AND h.phase='open'
          JOIN birbcrew_ts.recovery_control r ON r.singleton AND r.phase='active'
          WHERE m.profile=$1 AND m.revision=$2 AND m.status='checking' AND m.policy_digest=$3`,
          [profile,scoped.revision,scoped.template.policyDigest]);
        if (!permitted.rowCount) socket.destroy();
      } catch { socket.destroy(); } finally { checking = false; }
    },250);
    let result;
    try { result = outcome.parse(await line(stream)); } finally { clearInterval(fence); }
    const current = (await providerTemplates()).some(t => t.policyDigest === scoped.template.policyDigest);
    if (!current) return;
    await store.pool.query(`UPDATE birbcrew_ts.provider_models SET
      status=CASE WHEN $4='validated' THEN 'checking' ELSE $4 END,
      validated_at=CASE WHEN $4='validated' THEN clock_timestamp() END,
      validation_after=clock_timestamp()+interval '1 minute'
      WHERE profile=$1 AND revision=$2 AND policy_digest=$3 AND status='checking'`,
      [profile,scoped.revision,scoped.template.policyDigest,result]);
  } finally { socket.destroy(); }
}

export async function runProviderController(store: MemberStore, path: string, signal: AbortSignal) {
  await store.requireCurrentSchema();
  while (!signal.aborted) {
    const templates = await providerTemplates();
    await store.pool.query(`UPDATE birbcrew_ts.provider_models SET status='unavailable'
      WHERE status='checking' AND validated_at IS NULL AND probe_consumed_at IS NOT NULL
        AND validation_after<=clock_timestamp()`);
    const {rows} = await store.pool.query(`SELECT profile FROM birbcrew_ts.provider_models
      WHERE validated_at IS NULL AND validation_after<=clock_timestamp() AND status IN ('stored','checking','unavailable')
      AND (policy_digest=ANY($1::text[]) OR (policy_digest=ANY($2::text[]) AND probe_consented_at IS NOT NULL AND probe_consumed_at IS NULL)) ORDER BY validation_after,profile LIMIT 64`,
      [templates.filter(t => t.validation.kind === "read_only").map(t => t.policyDigest),
       templates.filter(t => t.validation.kind === "paid_probe").map(t => t.policyDigest)]);
    for (const row of rows) {
      if (signal.aborted) return;
      // Claim a bounded retry window before starting an isolated process.
      const claimed = await store.pool.query(`UPDATE birbcrew_ts.provider_models
        SET validation_after=clock_timestamp()+interval '1 minute',status='unavailable'
        WHERE profile=$1 AND validated_at IS NULL AND validation_after<=clock_timestamp()
        AND status IN ('stored','checking','unavailable')`,[row.profile]);
      if (!claimed.rowCount) continue;
      try { await validate(store,row.profile,path,signal); }
      catch { /* A failed launcher or result leaves this lane unavailable until reconciliation. */ }
    }
    if (!signal.aborted) await delay(2000,undefined,{signal}).catch(() => {});
  }
}

if (import.meta.main) {
  const stop = new AbortController();
  process.once("SIGTERM",() => stop.abort());
  process.once("SIGINT",() => stop.abort());
  const pool = new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL});
  pool.on("error",() => { process.exitCode = 1; stop.abort(); });
  try {
    const path = process.env.CREW_PROVIDER_VALIDATION_SOCKET;
    if (!process.env.BIRBCREW_DATABASE_URL || !path) throw new Error();
    const store = new MemberStore(pool);
    const close = await startTurnResolver(store,process.env.CREW_PROVIDER_RESOLVER_SOCKET ?? "/run/crew-provider-controller/resolver.sock");
    try { await runProviderController(store,path,stop.signal); } finally { await close(); }
  } catch { process.stderr.write("Provider controller unavailable\n"); process.exitCode=1; }
  finally { await pool.end(); }
}
