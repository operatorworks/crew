import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { codexProcessChannel } from "../../src/service/codex.ts";
import { MemberStore } from "../../src/service/store.ts";
import { TrustedContextStore } from "../../src/service/trusted-context.ts";

const database = process.env.BIRBCREW_TEST_DATABASE_URL;
if (!database) throw new Error("Set BIRBCREW_TEST_DATABASE_URL to a disposable PostgreSQL database.");
const applicationName = "crew-control-loss-" + randomUUID();
const pool = new Pool({ connectionString: database, application_name: applicationName, max: 4 });
try {
  const members = new MemberStore(pool); await members.migrate();
  const ownerId = randomUUID();
  const member = await members.spawn({ ownerId, engine: "codex", profile: "fixture", requestId: randomUUID() });
  const key = { ownerId, conversationId: randomUUID() }; await members.openConversation({ ...key, memberId: member.memberId });
  const store = new TrustedContextStore(pool, { id: "control-loss", tools: [], authorize: async () => true });
  await store.open(key, { scope: "fixture", version: "v1", text: "fixture" });
  await store.submit(key, randomUUID(), "fixture"); const start = await store.begin(key); assert.ok(start);
  if (process.argv[2] === "lease") {
    const blocker = await pool.connect(); await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1,71))",[key.conversationId]);
    const {rows:[owner]} = await blocker.query<{pid:number}>("SELECT pg_backend_pid() AS pid");
    let executed = false;
    const failed = assert.rejects(store.admitted(start.claim,AbortSignal.timeout(5000),async()=>{executed=true;}));
    try {
      let pid: number | undefined;
      for (let attempt=0;attempt<100 && !pid;attempt++) {
        pid=(await pool.query<{pid:number}>("SELECT pid FROM pg_stat_activity WHERE application_name='birbcrew-trusted-native-lease' AND $1=ANY(pg_blocking_pids(pid))",[owner.pid])).rows[0]?.pid;
        if(!pid) await delay(10);
      }
      assert.ok(pid);await pool.query("SELECT pg_terminate_backend($1)",[pid]);
      await Promise.race([failed,delay(1500).then(()=>{throw new Error("lease termination waited for fallback timeout");})]);assert.equal(executed,false);
      process.send?.({kind:"lease-loss",workerSurvived:true});
    } finally {await blocker.query("ROLLBACK");blocker.release();await failed;}
  } else {
  // The fixture also exits if its test parent crashes, so a failed regression cannot orphan it.
  const child = spawn(process.execPath, ["-e", "process.stdin.pause();const parent=+process.argv[1];setInterval(()=>{if(process.ppid!==parent)process.exit()},10)", String(process.pid)],
    { stdio: ["pipe", "pipe", "pipe"] });
  const channel = codexProcessChannel(child); channel.listen({ data() {}, diagnostic() {}, ended() {} });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  const failed = assert.rejects(store.writeNative(start.claim, async signal => {
    const writing = channel.write(Buffer.alloc(2_097_152, 32), signal); entered(); await writing;
  }, AbortSignal.timeout(5000)));
  try {
    await started;
    const { rows } = await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND state='idle in transaction'", [applicationName]);
    assert.equal(rows.length, 1);
    await pool.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
    await Promise.race([failed, delay(2000).then(() => { throw new Error("control loss did not stop the native write"); })]);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    process.send?.({ kind: "control-loss", readerReaped: true });
  } finally { child.kill("SIGKILL"); await failed; }
  }
} finally { await pool.end(); process.disconnect?.(); }
