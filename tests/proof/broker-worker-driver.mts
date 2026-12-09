import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { BrokerState } from "../../src/service/job-broker-state.ts";
import { brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";
import { brokerTarget } from "../../src/service/job-broker-contract.ts";
import { qualifyBrokerWorker } from "./broker-worker-guest.mts";

assert.equal(process.getuid?.(), 0);
assert.equal(process.argv[1], "/opt/crew-broker-scope/tests/proof/broker-worker-driver.mts");
assert.equal(process.argv[2], "--config");
const configuration = z.strictObject({ directory: z.string().startsWith("/var/lib/crew-broker-scope-proof/"),
  installationId: z.uuid(), instanceId: z.uuid(), policyDigest: z.string().regex(/^[a-f0-9]{64}$/), leases: z.array(brokerWorkspaceLease).length(2) });
const { leases, ...config } = configuration.parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await BrokerState.openRoot({ configuration: { ...config, lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD) }, mode: "initialize" });
const evidence = await qualifyBrokerWorker(leases, state);
const saved = await state.snapshot();
assert.equal(saved.attempts.length, 14);
assert.equal(saved.attempts.filter(attempt => attempt.phase.kind === "completed").length, 10);
assert.equal(saved.attempts.filter(attempt => attempt.phase.kind === "uncertain" && attempt.phase.death).length, 4);
for (const value of evidence.archivedOriginals) {
  const { target } = z.object({ target: brokerTarget }).parse(value);
  assert.equal((await state.lookupTarget(target)).kind, "archived");
}
assert.equal(evidence.archivedOriginals.length, 2);
assert.deepEqual((await state.privateSnapshot()).retiring, []);
process.stdout.write(JSON.stringify({ ...evidence, actualPersistedGateHandoffs: 16, actualRetainedCompletions: 12,
  actualArchivedOriginalCompletions: 2, failedWorkerDeathRetained: 4, startReceipts: "controlled_not_sql_claims" }) + "\n");
