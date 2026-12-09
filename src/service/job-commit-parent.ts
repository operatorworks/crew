import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { commitParentEvidence } from "./job-commit-contract.ts";
import { qualifiedCommitPrepared } from "./job-broker-contract.ts";
import { brokerEffectCompletion } from "./job-broker-completion-contract.ts";
import { checkoutSourceSelection } from "./job-checkout-source-contract.ts";
import { effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";

const hold = () => new OperationRefused("operation_conflict");

/** Follow proven parent edges, rather than trusting time ordering or a mutable
 * checkout HEAD. Every recorded commit must belong to one acknowledged chain. */
export async function prepareCommitParent(db: PoolClient, value: { ownerId: string; jobId: string; generation: number },
  original: z.infer<typeof checkoutSourceSelection>, excludedOperationId: string | null) {
  const operations = new JobOperations(), fetched = original.read.completion;
  let parent = commitParentEvidence.parse({ version: 1, kind: "fetch", producer: fetched.target, completionDigest: canonicalDigest(fetched),
    retirementDigest: original.retirementDigest, commit: fetched.evidence.worker.facts.commit });
  const { rows } = await db.query(`SELECT operation_id FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2
    AND kind='commit_candidate' AND prepared_json::jsonb->>'bindingRevision'=$3 AND operation_id IS DISTINCT FROM $4::uuid`,
  [value.ownerId,value.jobId,String(original.bindingRevision),excludedOperationId]);
  type Committed = { completion: z.infer<typeof brokerEffectCompletion>; prepared: z.infer<typeof qualifiedCommitPrepared> };
  const children = new Map<string,{ parent: z.infer<typeof commitParentEvidence>; child: z.infer<typeof commitParentEvidence>; committed: Committed }>();
  const commits = new Set<string>();
  for (const row of rows) {
    const saved = await operations.get(db,{ ownerId: value.ownerId, operationId: z.uuid().parse(row.operation_id) });
    if (saved.state.kind === "cancelled") continue;
    if (!saved.delivered || saved.state.kind !== "completed" || saved.generation === null || saved.generation > value.generation ||
        saved.prepared?.backend !== "broker" || saved.prepared.kind !== "commit_candidate" || saved.prepared.version !== 2 ||
        saved.prepared.authorizationDigest !== original.authorizationDigest) throw hold();
    const completion = brokerEffectCompletion.parse(saved.state), evidence = completion.evidence;
    if (completion.result.isError || evidence.backend !== "broker" || evidence.worker?.facts.kind !== "commit" ||
        canonicalDigest(completion.target) !== canonicalDigest(physicalStartTarget.strip().parse(saved))) throw hold();
    operations.validateCompletionEvidence(saved,completion);
    const { rows: [ack] } = await db.query(`SELECT effect_result_receipt AS receipt,runtime_result_receipt AS legacy,
      birbcrew_ts.job_physical_start_receipt(operation) AS start FROM birbcrew_ts.job_operations operation
      WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`,[value.ownerId,value.jobId,saved.operationId]);
    if (!ack?.receipt || ack.legacy !== null || canonicalDigest(ack.start) !== canonicalDigest(evidence.start)) throw hold();
    const retirement = effectRetirement.parse(codingJson.read(ack.receipt));
    if (!retirementMatchesCompletion(completion,retirement)) throw hold();
    const previous = saved.prepared.parent, key = canonicalDigest(previous.commit), commit = evidence.worker.facts.commit;
    if (children.has(key) || commits.has(canonicalDigest(commit))) throw hold();
    commits.add(canonicalDigest(commit));
    children.set(key,{ parent: previous, committed: { completion, prepared: saved.prepared }, child: commitParentEvidence.parse({ version: 1, kind: "commit", producer: completion.target,
      completionDigest: canonicalDigest(completion), retirementDigest: canonicalDigest(retirement), commit }) });
  }
  let count = 0, latest: Committed | null = null;
  for (;;) {
    const next = children.get(canonicalDigest(parent.commit)); if (!next) break;
    if (++count > children.size || canonicalDigest(next.parent) !== canonicalDigest(parent)) throw hold();
    parent = next.child; latest = next.committed;
  }
  if (count !== children.size) throw hold();
  return latest ? { kind: "commit", parent, ...latest } as const : { kind: "fetch", parent } as const;
}
