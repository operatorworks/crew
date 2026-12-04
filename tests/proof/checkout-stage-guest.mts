import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { checkoutStageName } from "../../src/service/job-checkout-contract.ts";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import type { workspaceLease } from "../../src/service/job-workspace-contract.ts";
import type { checkoutStageObserver } from "../../src/service/job-checkout-stage-contract.ts";
import { z } from "zod";

/** Actual allocator API, Root journal, process-group death and kernel pool lock.
 * The protected fixture wrapper pauses a read-only verification call after the
 * stage intent, before mutation. Production has no injected callback or retry. */
export async function qualifyCheckoutStages(input: { client: JobWorkspaces; lease: z.infer<typeof workspaceLease>; scope: z.infer<typeof checkoutStageObserver>;
  state: string; helper: string; programs: string; restart(helper: string | null): Promise<number> }) {
  const { client, lease, scope } = input, journal = join(input.state, "jobs", lease.jobId + ".json");
  const request = { ...scope, operationId: randomUUID(), attemptId: randomUUID(), leaseDigest: canonicalDigest(lease) };
  const created = await client.prepareCheckoutStage(request); assert.equal(created.kind, "created"); if (created.kind !== "created") assert.fail();
  const directory = join(lease.root, checkoutStageName(request.attemptId)), metadata = await lstat(directory, { bigint: true });
  assert.equal(metadata.uid, 65536n); assert.equal(metadata.gid, 65536n); assert.equal(metadata.mode & 0o7777n, 0o700n);
  assert.deepEqual(created.receipt.staged, { inode: metadata.ino.toString(), birthtimeNs: metadata.birthtimeNs.toString() });
  assert.deepEqual(await readdir(directory), []);
  const saved = await readFile(journal); assert.equal(JSON.parse(saved.toString()).version, 3);
  await input.restart(null);
  assert.deepEqual(await client.prepareCheckoutStage(request), { ...created, kind: "retained" });
  assert.deepEqual(await client.inspectCheckoutStage(request, scope), { ...created, kind: "retained" });
  assert.deepEqual(await readFile(journal), saved);
  for (const invalid of [{ ...request, leaseDigest: "0".repeat(64) }, { ...request, adoptionId: randomUUID() },
    { ...request, generation: 2 }, { ...request, operationId: randomUUID() }, { ...request, directory: "/etc" }]) await assert.rejects(client.prepareCheckoutStage(invalid));
  assert.deepEqual(await readFile(journal), saved);
  // V3 records cannot silently fall back to a legacy record if history is lost.
  const damaged = JSON.parse(saved.toString()); delete damaged.checkouts; await writeFile(journal, JSON.stringify(damaged));
  try { await assert.rejects(client.inspectCheckoutStage(request, scope)); assert.deepEqual(await readFile(journal), Buffer.from(JSON.stringify(damaged))); }
  finally { await writeFile(journal, saved); }
  const collision = { ...request, operationId: randomUUID(), attemptId: randomUUID() }, occupied = join(lease.root, checkoutStageName(collision.attemptId));
  await mkdir(occupied, { mode: 0o700 }); await chown(occupied, 65536, 65536); await writeFile(join(occupied, "owner-work"), "Keep preexisting bytes\n");
  await assert.rejects(client.prepareCheckoutStage(collision));
  assert.deepEqual(await client.prepareCheckoutStage(collision), { kind: "unproven", request: collision });
  assert.equal(await readFile(join(occupied, "owner-work"), "utf8"), "Keep preexisting bytes\n");
  const interrupted = { ...request, operationId: randomUUID(), attemptId: randomUUID() }, observed = join(input.state, "checkout-verify-paused"), wrapper = join(input.programs, "checkout-verify-pause");
  await writeFile(wrapper, `#!/bin/sh
set -eu
if [ "$1" = verify ]; then
 printf ready > ${observed}
 while :; do sleep 1; done
fi
exec ${input.helper} "$@"
`, { mode: 0o555 }); await chmod(wrapper, 0o555);
  await input.restart(wrapper);
  const pending = client.prepareCheckoutStage(interrupted).then(() => false, () => true);
  for (let tries = 0;; tries++) {
    try { await lstat(observed); break; } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || tries >= 200) throw error; }
    await delay(10);
  }
  let returned = false;
  const sealing = client.controlCandidates({ action: "seal", scope: { jobId: scope.jobId, generation: scope.generation } }).finally(() => { returned = true; }).catch(() => null);
  await delay(50); assert.equal(returned, false, "Seal must join the active stage preparation, including its verification descriptor");
  await input.restart(null); assert.equal(await pending, true); await sealing;
  assert.deepEqual(await client.prepareCheckoutStage(interrupted), { kind: "unproven", request: interrupted });
  assert.deepEqual(await client.inspectCheckoutStage(interrupted, scope), { kind: "unproven", request: interrupted });
  await assert.rejects(lstat(join(lease.root, checkoutStageName(interrupted.attemptId))), error => error instanceof Error && "code" in error && error.code === "ENOENT");
  await client.controlCandidates({ action: "seal", scope: { jobId: scope.jobId, generation: scope.generation } });
  const sealedJournal = await readFile(journal), late = { ...request, operationId: randomUUID(), attemptId: randomUUID() };
  await assert.rejects(client.prepareCheckoutStage(late)); await assert.rejects(client.prepareCheckoutStage(request));
  assert.deepEqual(await readFile(journal), sealedJournal);
  assert.deepEqual(await client.inspectCheckoutStage(request, scope), { ...created, kind: "retained" });
  await rm(directory, { recursive: true }); await rm(occupied, { recursive: true });
  return { actualPrivateAllocatorStage: true, lostReplyAndRestartRetainedOriginalReceipt: true, missingV3HistoryHeld: true,
    staleOrChangedRequestRefused: true, occupiedStagePreserved: true, intentNeverRecreated: true, pendingSealWaitedForStageIO: true,
    actualAllocatorKilledBeforeMutation: true, sealedPreparationHasNoSideEffects: true, historicalInspectionAfterSeal: true };
}
