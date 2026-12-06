import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { brokerPrivateRegistry, brokerPublicRegistry } from "../../../src/service/job-broker-history-contract.ts";
import { BrokerProcesses } from "../../../src/service/job-broker-processes.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import type { brokerHandle } from "../../../src/service/job-broker-process-contract.ts";
import type { startOwnedPublicationGitHub } from "./publication-github.mts";
import type { ownedCheckoutReceiver } from "./ssh-receiver.mts";

async function interruptPublicationScope(input: { kind: "worker" | "manager"; cgroupRoot: string;
  handle: z.infer<typeof brokerHandle>; crashManager(signal: AbortSignal): Promise<void> }, signal: AbortSignal) {
  const { handle } = input;
  if (input.kind === "worker") {
    // Match the retained actor immediately before signalling the owned UID.
    assert.equal((await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(), handle.worker.bootId);
    const stat = await readFile(`/proc/${handle.worker.pid}/stat`, "utf8");
    assert.equal(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19], handle.worker.birth);
    assert.match(await readFile(`/proc/${handle.worker.pid}/status`, "utf8"), /^Uid:\s+2000\s+2000\s+2000\s+2000$/m);
    assert.equal(await readFile(`/proc/${handle.worker.pid}/cgroup`, "utf8"),
      `0::${input.cgroupRoot.slice("/sys/fs/cgroup".length)}/crew-attempt-${handle.attemptId}\n`);
    signal.throwIfAborted(); process.kill(handle.worker.pid, "SIGKILL");
  } else await input.crashManager(signal);
}

const fault = z.strictObject({ jobId: z.uuid(), kind: z.enum(["worker", "manager"]) });

/** Fixture observer only: production owns every launch, gate, receipt and read.
 * The SSH hook has already changed the remote ref when we kill the producer. */
export async function startPublicationFault(input: { fault: unknown; registryPath: string; cgroupRoot: string; output: string;
  receiver: Awaited<ReturnType<typeof ownedCheckoutReceiver>>; publication: Pick<Awaited<ReturnType<typeof startOwnedPublicationGitHub>>, "metadataBarrier">; crashManager(signal: AbortSignal): Promise<void>;
  restartManager(signal: AbortSignal): Promise<void> }) {
  const selected = fault.parse(input.fault), barrier = await input.receiver.armPushBarrier(), cancellation = new AbortController();
  const signal = cancellation.signal;
  let stage = "waiting_for_original_push";
  const readRegistry = async () => brokerPublicRegistry(brokerPrivateRegistry.parse(JSON.parse(await readFile(input.registryPath, "utf8"))));
  const run = (async () => {
    const deadline = performance.now() + 600000;
    for (;;) {
      signal.throwIfAborted();
      const registry = await readRegistry();
      if (registry.attempts.some(attempt => attempt.jobId === selected.jobId && attempt.prepared.kind === "push_commit" && attempt.phase.kind === "running")) break;
      assert.ok(performance.now() < deadline, "Actual publication did not start before the fixture deadline");
      await delay(20, undefined, { signal });
    }
    stage = "waiting_for_remote_mutation";
    const mutation = await barrier.observed({ timeoutMs: 30000, signal });
    assert.equal(mutation.ref, `refs/heads/codex/crew-${selected.jobId}`);
    assert.equal(mutation.receivePackInvocations, 1);
    const registry = await readRegistry();
    const original = registry.attempts.find(attempt => attempt.jobId === selected.jobId && attempt.prepared.kind === "push_commit" && attempt.phase.kind === "running");
    assert.ok(original?.prepared.kind === "push_commit" && original.prepared.version === 3 && original.phase.kind === "running");
    assert.equal(original.prepared.recipe.plan.target.hex, mutation.target);
    const { handle } = original.phase;
    const processes = await BrokerProcesses.open({ cgroupRoot: input.cgroupRoot, credentialUid: 2000 });
    try {
      stage = `killing_${selected.kind}`;
      await interruptPublicationScope({ ...input, kind: selected.kind, handle }, signal);
      stage = "proving_original_whole_scope_death";
      let death: Awaited<ReturnType<BrokerProcesses["proveDeath"]>> | undefined;
      const deathDeadline = performance.now() + 10000;
      while (!death) {
        signal.throwIfAborted();
        try { death = await processes.proveDeath(handle); }
        catch (error) { if (performance.now() >= deathDeadline) throw error; await delay(10, undefined, { signal }); }
      }
      assert.equal(death.attemptId, handle.attemptId); assert.equal(death.cgroupInode, handle.cgroupInode);
      await barrier.release();
      stage = "restarting_original_manager";
      if (selected.kind === "manager") await input.restartManager(signal);
      await writeFile(join(input.output, "publication-after-mutation-fault.json"), JSON.stringify({
        kind: selected.kind, actualRemoteMutationBeforeClientCompletion: true, mutation, originalTarget: {
          jobId: original.jobId, generation: original.generation, operationId: original.operationId, attemptId: original.attemptId },
        originalHandle: handle, independentWholeScopeDeath: death, noReplacementWrite: true,
      }));
      const metadata = [];
      for (const kind of ["create_draft_pr", "reply_to_pr"] as const) {
        stage = `waiting_for_${kind}_mutation`;
        const response = input.publication.metadataBarrier(kind); await response.observed(signal);
        const original = (await readRegistry()).attempts.find(attempt => attempt.jobId === selected.jobId && attempt.prepared.kind === kind && attempt.phase.kind === "running");
        assert.ok(original?.prepared.version === 4 && original.phase.kind === "running");
        const handle = original.phase.handle; stage = `killing_${kind}_${selected.kind}`;
        await interruptPublicationScope({ ...input, kind: selected.kind, handle }, signal);
        let death: Awaited<ReturnType<BrokerProcesses["proveDeath"]>> | undefined;
        const deadline = performance.now() + 10000;
        while (!death) {
          signal.throwIfAborted();
          try { death = await processes.proveDeath(handle); }
          catch (error) { if (performance.now() >= deadline) throw error; await delay(10, undefined, { signal }); }
        }
        await response.release();
        if (selected.kind === "manager") await input.restartManager(signal);
        metadata.push({ kind, original, handle, death });
        await writeFile(join(input.output, `${kind}-after-mutation-fault.json`), JSON.stringify({
          kind: selected.kind, original, independentWholeScopeDeath: death,
          actualRemoteMutationBeforeClientCompletion: true, noReplacementWrite: true,
        }));
      }
      return { original, handle, mutation, death, metadata };
    } finally { await processes.close(); }
  })();
  // Preserve early failures without an unhandled rejection while the journey runs.
  const outcome = run.then(value => ({ kind: "completed" as const, value }), async (error: unknown) => {
    await writeFile(join(input.output, "publication-after-mutation-failure.json"), JSON.stringify({
      kind: selected.kind, stage, cancelled: signal.aborted, errorName: error instanceof Error ? error.name : "unknown",
    }));
    return { kind: "failed" as const, error };
  });
  outcome.catch(() => {});
  return {
    async verify() {
      const result = await outcome; if (result.kind === "failed") throw result.error;
      const { original } = result.value, retained = (await readRegistry()).attempts.find(attempt => attempt.attemptId === original.attemptId);
      assert.ok(retained?.phase.kind === "retired" && retained.phase.reconciliation);
      const completion = retained.phase.reconciliation.retired.receipt.completion;
      assert.equal(canonicalDigest(completion.evidence.original.handle), canonicalDigest(result.value.handle));
      if (selected.kind === "manager") assert.deepEqual(completion.evidence.original.exit, { kind: "unobserved" });
      else {
        const exit = completion.evidence.original.exit;
        assert.notEqual(exit.kind, "unobserved"); assert.ok(exit.kind === "signal" || exit.kind === "exit" && exit.code !== 0);
      }
      assert.deepEqual(completion.evidence.read.exit, { kind: "exit", code: 0 });
      assert.equal(completion.evidence.original.death.cgroupInode, result.value.death.cgroupInode);
      for (const fault of result.value.metadata) {
        const retained = (await readRegistry()).attempts.find(attempt => attempt.attemptId === fault.original.attemptId);
        assert.ok(retained?.phase.kind === "retired" && retained.phase.reconciliation);
        const completion = retained.phase.reconciliation.retired.receipt.completion;
        assert.equal(completion.version, 4); assert.equal(completion.evidence.kind, "publication_readback");
        assert.deepEqual(completion.evidence.original.handle, fault.handle);
        assert.equal(completion.evidence.original.death.cgroupInode, fault.death.cgroupInode);
        if (selected.kind === "manager") assert.deepEqual(completion.evidence.original.exit, { kind: "unobserved" });
        else assert.notEqual(completion.evidence.original.exit.kind, "unobserved");
        assert.deepEqual(completion.evidence.read.exit, { kind: "exit", code: 0 });
        const reader = retained.reads?.find(read => read.permission.probeId === completion.evidence.read.permission.probeId);
        assert.equal(reader?.physical?.kind, "removed");
        await writeFile(join(input.output, `${fault.kind}-after-mutation-retirement.json`), JSON.stringify({
          kind: selected.kind, completion, fullSemanticRetirement: retained.phase.reconciliation,
          actualSeparateReadonlyNativeCompletion: true, winningReaderPhysicallyRemoved: true, originalExitNeverInferredFromRemoteState: true,
        }));
      }
      assert.equal(await input.receiver.receivePackInvocations(), 1);
      await writeFile(join(input.output, "publication-after-mutation-retirement.json"), JSON.stringify({
        kind: selected.kind, completion, fullSemanticRetirement: retained.phase.reconciliation,
        actualSeparateReadonlyNativeCompletion: true, receivePackInvocations: 1, originalExitNeverInferredFromRemoteState: true,
      }));
    },
    async close() { cancellation.abort(); try { await outcome; } finally { await barrier.release(); } },
  };
}
