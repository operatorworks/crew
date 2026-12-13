import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { nativeDatabase } from "./native-fixtures.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { acceptedRestore, acceptedRestoreKey, acceptedRestoreTransfer } from "../../src/service/recovery-acceptance-contract.ts";
import { restoredAuthorityImport } from "../../src/service/job-authority-import-contract.ts";
import type { PoolClient } from "pg";
import { InstallationRecovery } from "../../src/service/recovery.ts";
import { controlledRestore } from "./recovery-acceptance-fixture.ts";

/** Real SQL metadata and session guards only. The transfer/import facts in this
 * fixture are controlled; Core/fence and actual imported journals have separate gates. */
async function fixture(t: TestContext) {
  const f = await nativeDatabase(t);
  const { rows: [control] } = await f.pool.query("SELECT installation_id,instance_id FROM birbcrew_ts.recovery_control WHERE singleton");
  const generation = randomUUID(), transfer = acceptedRestoreTransfer.parse({ version: 1, installationId: control.installation_id, generation,
    manifestSha256: "a".repeat(64), artifactSourceInstance: control.instance_id, transferredFromInstance: control.instance_id,
    targetInstance: randomUUID(), epoch: 2, inventoryDigest: "b".repeat(64), sqlFloors: [] });
  const key = acceptedRestoreKey(transfer), record = acceptedRestore.parse({ transfer, history: { kind: "unbound" } });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='frozen',generation=$1 WHERE singleton", [generation]);
  await f.pool.query("INSERT INTO birbcrew_ts.recovery_runs(generation) VALUES($1)", [generation]);
  const append = (entry: unknown, name = key) => f.pool.query("UPDATE birbcrew_ts.recovery_runs SET accepted_restores=accepted_restores || jsonb_build_object($2::text,$3::jsonb) WHERE generation=$1", [generation, name, JSON.stringify(entry)]);
  const activatePointer = () => f.pool.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1,phase='restored',accepted_restore_key=$2 WHERE singleton", [transfer.targetInstance, key]);
  return { ...f, generation, transfer, key, record, append, activatePointer };
}

test("accepted restore metadata is append-only, capture-distinct and survives activation", async t => {
  const f = await fixture(t);
  await assert.rejects(f.append({ ...f.record, transfer: { ...f.transfer, generation: randomUUID() } }), { code: "23514" });
  await assert.rejects(f.append(f.record, "caller-chosen-key"), { code: "23514" });
  await assert.rejects(f.append({ ...f.record, transfer: { ...f.transfer,
    sqlFloors: [{ jobId: randomUUID(), generation: 1, adoptionId: randomUUID() }] } }), { code: "23514" });
  await f.append(f.record); await f.append(f.record);
  await f.activatePointer();
  const imported = restoredAuthorityImport.parse({ version: 1, installationId: f.transfer.installationId, generation: f.generation,
    manifestSha256: f.transfer.manifestSha256, epoch: f.transfer.epoch,
    sourceBroker: { installationId: f.transfer.installationId, instanceId: f.transfer.artifactSourceInstance, policyDigest: "c".repeat(64) },
    targetBroker: { installationId: f.transfer.installationId, instanceId: f.transfer.targetInstance, policyDigest: "d".repeat(64) },
    sourceRuntimePolicyDigest: "e".repeat(64), targetRuntimePolicyDigest: "f".repeat(64), floors: [] });
  const bound = acceptedRestore.parse({ ...f.record, history: { kind: "bound", binding: { imported, importDigest: canonicalDigest(imported),
    selector: { restoreOperationId: randomUUID(), brokerRootId: "broker", runtimeRootId: "runtime" } } } });
  await assert.rejects(f.append({ ...bound, history: { ...bound.history, binding: { imported, importDigest: "0".repeat(64),
    selector: { restoreOperationId: randomUUID(), brokerRootId: "broker", runtimeRootId: "runtime" } } } }), { code: "23514" });
  await f.append(bound); await f.append(bound);
  await assert.rejects(f.append(f.record), { code: "23514" });
  await assert.rejects(f.append({ ...bound, transfer: { ...f.transfer, manifestSha256: "0".repeat(64) } }), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.recovery_runs SET accepted_restores='{}' WHERE generation=$1", [f.generation]), { code: "23514" });
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.recovery_runs WHERE generation=$1", [f.generation]), { code: "23514" });
  // recovery_github_reviews references recovery_runs, so a plain TRUNCATE is refused by the foreign key (0A000)
  // before any trigger runs. TRUNCATE ... CASCADE also truncates recovery_github_reviews, and with accepted
  // restore metadata present, recovery_runs' own append-only trigger refuses it first.
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.recovery_runs"), { code: "0A000" });
  await assert.rejects(f.pool.query("TRUNCATE birbcrew_ts.recovery_runs CASCADE"),
    { code: "23514", message: "Accepted restore history cannot be truncated or detached" });
  await assert.rejects(f.pool.query("DELETE FROM birbcrew_ts.recovery_control"), { code: "23514" });
  await f.pool.query("UPDATE birbcrew_ts.recovery_control SET phase='active',generation=NULL WHERE singleton");
  await f.append(bound); // An exact metadata replay makes no change while active.
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.recovery_control SET accepted_restore_key=NULL WHERE singleton"), { code: "23514" });
  await assert.rejects(f.pool.query("UPDATE birbcrew_ts.recovery_control SET instance_id=$1 WHERE singleton", [randomUUID()]), { code: "23514" });
  const row = (await f.pool.query("SELECT completed_at,manifest_sha256,accepted_restores FROM birbcrew_ts.recovery_runs WHERE generation=$1", [f.generation])).rows[0];
  assert.equal(row.completed_at, null); assert.equal(row.manifest_sha256, null);
  assert.deepEqual(row.accepted_restores, { [f.key]: bound });
});

test("an ordinary SQL session cannot self-assert a restore acceptance", async t => {
  const f = await fixture(t), role = "crew_restore_test_" + randomUUID().replaceAll("-", ""), connection = await f.pool.connect();
  await f.pool.query(`CREATE ROLE ${role} NOLOGIN`);
  try {
    await f.pool.query(`GRANT USAGE ON SCHEMA birbcrew_ts TO ${role}`);
    await f.pool.query(`GRANT SELECT,UPDATE ON birbcrew_ts.recovery_runs TO ${role}`);
    await connection.query(`SET SESSION AUTHORIZATION ${role}`);
    await assert.rejects(connection.query("UPDATE birbcrew_ts.recovery_runs SET accepted_restores=jsonb_build_object($2::text,$3::jsonb) WHERE generation=$1",
      [f.generation, f.key, JSON.stringify(f.record)]), { code: "42501" });
  } finally {
    await connection.query("RESET SESSION AUTHORIZATION"); connection.release();
    await f.pool.query(`DROP OWNED BY ${role}`); await f.pool.query(`DROP ROLE ${role}`);
  }
  assert.deepEqual((await f.pool.query("SELECT accepted_restores FROM birbcrew_ts.recovery_runs WHERE generation=$1", [f.generation])).rows[0].accepted_restores, {});
});

test("a lost acceptance COMMIT reply retries the committed transfer without drawing another epoch", async t => {
  const { pool } = await nativeDatabase(t), f = await controlledRestore(t, pool);
  const patched = new WeakSet<PoolClient>(), loss = new Error("Controlled lost COMMIT reply");
  let cut = true;
  const intercept = (client: PoolClient) => {
    if (patched.has(client)) return;
    patched.add(client);
    const query = client.query;
    t.mock.method(client, "query", function (...args: unknown[]) {
      const reply: unknown = Reflect.apply(query, client, args);
      if (args[0] === "COMMIT" && cut) {
        cut = false;
        return Promise.resolve(reply).then(() => { throw loss; });
      }
      return reply;
    });
  };
  pool.on("acquire", intercept); t.after(() => pool.off("acquire", intercept));
  const transfer = t.mock.method(f.fence, "transfer");
  await assert.rejects(f.accept(), error => error === loss);
  assert.equal(cut, false); assert.equal(transfer.mock.callCount(), 1);
  const committed = await f.recovery.acceptedRestore(); assert.ok(committed);
  const before = await pool.query("SELECT last_value,is_called FROM birbcrew_ts.audit_events_event_id_seq");
  const restarted = new InstallationRecovery(pool, f.fence);
  const receipt = await restarted.acceptRestore(f.bundle, f.pins, f.target);
  assert.equal(receipt.acceptanceKey, committed.key); assert.equal(receipt.epoch, committed.record.transfer.epoch);
  assert.equal(receipt.phase, "restored"); assert.equal(transfer.mock.callCount(), 1);
  await restarted.resume(f.hooks, f.manifest);
  const activeIdentity = await pool.query("SELECT last_value,is_called FROM birbcrew_ts.audit_events_event_id_seq");
  assert.equal((await restarted.acceptRestore(f.bundle, f.pins, f.target)).phase, "active");
  assert.equal(transfer.mock.callCount(), 1);
  assert.deepEqual((await pool.query("SELECT last_value,is_called FROM birbcrew_ts.audit_events_event_id_seq")).rows, activeIdentity.rows);
  assert.deepEqual(activeIdentity.rows, before.rows);
  // A later live epoch, even with the same target, cannot replay the old receipt.
  t.mock.method(f.fence, "observeOwnership", async (installation: string) => ({ installation, instance: f.target, phase: "active", generation: null,
    epoch: committed.record.transfer.epoch + 1 }));
  await assert.rejects(restarted.acceptRestore(f.bundle, f.pins, f.target), /no longer matches live ownership/);
  assert.equal(transfer.mock.callCount(), 1);
});

test("Core binds only the exact closed import and protected history selector while the target is held", async t => {
  const { pool } = await nativeDatabase(t), f = await controlledRestore(t, pool);
  await f.accept();
  const { key, binding, observations } = await f.historyBinding();
  const bind = (observed: { broker: unknown; runtime: unknown; selector: unknown }) => f.recovery.bindRestoredHistory({ key, binding }, async () => observed);
  await assert.rejects(bind({ ...observations, selector: { ...observations.selector, restoreOperationId: randomUUID() } }), /protected selector/);
  await assert.rejects(bind({ ...observations, runtime: { ...observations.runtime, restoredFrom: undefined } }), /exact closed import/);
  const wrongImport = restoredAuthorityImport.parse({ ...binding.imported, floors: [{ jobId: randomUUID(), generation: 1, adoptionId: randomUUID() }] });
  await assert.rejects(f.recovery.bindRestoredHistory({ key, binding: { ...binding, imported: wrongImport, importDigest: canonicalDigest(wrongImport) } },
    async () => observations), /SQL floors/);
  assert.equal((await f.recovery.acceptedRestore())?.record.history.kind, "unbound");
  const bound = await bind(observations);
  assert.equal(bound.history.kind, "bound");
  await f.recovery.resume(f.hooks, f.manifest);
  // Durable exact replay does not reopen journals which may have advanced.
  assert.deepEqual(await new InstallationRecovery(pool, f.fence).bindRestoredHistory({ key, binding }, async () => {
    throw new Error("An exact committed replay must not re-inspect later journals");
  }), bound);
  await assert.rejects(f.recovery.bindRestoredHistory({ key, binding: { ...binding,
    selector: { ...binding.selector, restoreOperationId: randomUUID() } } }, async () => observations), /already bound differently/);
});
