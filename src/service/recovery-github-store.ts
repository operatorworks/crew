import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import {
  recoveryDigest,
  recoveryGitHubPlan,
  recoveryGitHubObservation,
  recoveryGitHubIssue,
  recoveryGitHubMaxAcknowledgedIssues,
  recoveryGitHubQuarantinedIssue,
  recoveryGitHubReviewInput,
  recoveryUuid,
} from "./recovery-github-contract.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

// Conservative compact-JSON limits: perJobIssueByteLimit leaves headroom for
// PostgreSQL jsonb::text whitespace expansion under the 8 MiB SQL CHECK on
// job_restore_quarantines; reviewReceiptByteLimit matches readReferencePrivateJson's
// 1 MiB private file limit so every emitted requiredReview can be submitted via CLI.
const perJobIssueByteLimit = 6 * 1024 ** 2;
const inventoryReceiptByteLimit = 4 * 1024 ** 2;
const reviewReceiptByteLimit = 1024 ** 2;
const maxQuarantinedJobs = 1024;
const binding = z.object({ jobId: recoveryUuid, repository: githubRepositorySchema });
const receipt = z.strictObject({
  acceptanceKey: z.string().min(1).max(100),
  planDigest: recoveryDigest,
  bindingDigest: recoveryDigest,
  repositories: z.array(z.strictObject({
    repository: githubRepositorySchema,
    kind: z.enum(["matched", "quarantined"]),
    scope: z.literal("observation_only"),
    expectedDigest: recoveryDigest,
    observationDigest: recoveryDigest,
    issues: z.array(recoveryGitHubIssue).max(recoveryGitHubMaxAcknowledgedIssues),
  }).refine(repo => (repo.kind === "matched") === (repo.issues.length === 0))).min(1).max(32),
});
const reviewReceipt = z.strictObject({
  acceptanceKey: z.string().min(1).max(100),
  bindingDigest: recoveryDigest,
  inventoryDigest: recoveryDigest,
  quarantinedJobs: z.array(recoveryUuid).max(1024),
  acknowledgedUnmatchedIssues: z.array(recoveryGitHubQuarantinedIssue).max(recoveryGitHubMaxAcknowledgedIssues),
  scope: z.literal("quarantine_affected_jobs_only"),
});
const refuse = (): never => { throw new RecoveryRefusedError("Keep the restore held; remote GitHub inventory is missing or quarantined."); };
const refuseReview = (): never => { throw new RecoveryRefusedError("Keep the restore held; explicit remote GitHub review does not match the latest inventory."); };

type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;
type QuarantinedIssue = z.infer<typeof recoveryGitHubQuarantinedIssue>;
export type RestoredGitHubQuarantine = {
  jobId: string;
  ownerId: string;
  issues: QuarantinedIssue[];
};
export type RestoredGitHubActivation =
  | { kind: "clean" }
  | { kind: "quarantined"; inventoryDigest: string; reviewDigest: string; quarantined: RestoredGitHubQuarantine[] };

function compareIssue(left: QuarantinedIssue, right: QuarantinedIssue) {
  return githubRepositoryName(left.repository).localeCompare(githubRepositoryName(right.repository)) ||
    left.kind.localeCompare(right.kind) ||
    left.identity.localeCompare(right.identity) ||
    left.reason.localeCompare(right.reason) ||
    canonicalDigest(left.jobIds).localeCompare(canonicalDigest(right.jobIds));
}

async function bindings(db: Queryable) {
  const { rows } = await db.query(`SELECT job_id AS "jobId",record->'repository' AS repository FROM birbcrew_ts.job_repository_bindings b
    WHERE NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=b.job_id AND newer.revision>b.revision)
    ORDER BY job_id`);
  return z.array(binding).max(1024).parse(rows);
}

async function capturedJobs(db: Queryable) {
  const { rows } = await db.query<{ jobId: string; ownerId: string }>(`SELECT job_id AS "jobId",owner_id AS "ownerId" FROM birbcrew_ts.coding_jobs ORDER BY job_id`);
  return new Map(rows.map(row => [row.jobId.toLowerCase(), row.ownerId]));
}

function analyzeInventory(value: z.infer<typeof receipt>, currentBindings: z.infer<typeof binding>[], captured: Map<string, string>) {
  const byJob = new Map<string, QuarantinedIssue[]>();
  const unmatched: QuarantinedIssue[] = [];
  const boundRepoByJob = new Map(currentBindings.map(item => [item.jobId, githubRepositoryName(item.repository)]));
  for (const repo of value.repositories) {
    const repoName = githubRepositoryName(repo.repository);
    const repoBoundJobs = currentBindings.filter(item => githubRepositoryName(item.repository) === repoName).map(item => item.jobId);
    for (const issue of repo.issues) {
      const qualified: QuarantinedIssue = { ...issue, repository: repo.repository };
      // Match captured jobs bound to this repository or unbound at capture time
      // (a captured job may have bound this repository and pushed post-RPO),
      // while never attributing a ref to a job bound to a different repository.
      const matchedJobs = issue.jobIds.filter(id => {
        if (!captured.has(id)) return false;
        const boundRepo = boundRepoByJob.get(id);
        return boundRepo === undefined || boundRepo === repoName;
      });
      if (matchedJobs.length > 0) {
        for (const jobId of matchedJobs) {
          const list = byJob.get(jobId) ?? [];
          list.push(qualified);
          byJob.set(jobId, list);
        }
      } else if (issue.jobIds.length === 0 && repoBoundJobs.length > 0) {
        // An unattributed remote PR/ref in a repository with bound jobs must
        // quarantine every bound job in that repository rather than guessing.
        for (const jobId of repoBoundJobs) {
          if (!captured.has(jobId)) continue;
          const list = byJob.get(jobId) ?? [];
          list.push(qualified);
          byJob.set(jobId, list);
        }
        unmatched.push(qualified);
      } else {
        unmatched.push(qualified);
      }
    }
  }
  const quarantinedJobs = [...byJob.keys()].sort();
  const quarantined: RestoredGitHubQuarantine[] = quarantinedJobs.map(jobId => ({
    jobId,
    ownerId: captured.get(jobId)!,
    issues: (byJob.get(jobId) ?? []).toSorted(compareIssue),
  }));
  return { quarantinedJobs, quarantined, unmatched: unmatched.toSorted(compareIssue) };
}

function inventoryRequiresReview(value: z.infer<typeof receipt>) {
  return value.repositories.some(repo => repo.kind === "quarantined" || repo.issues.length > 0);
}

async function latestInventoryAndReview(pool: Pool, acceptanceKey: string) {
  const currentBindings = await bindings(pool);
  const { rows: [row] } = await pool.query<{
    receipt: unknown; inventoryCount: number; reviewStatus: string | null; reviewReceipt: unknown;
  }>(`SELECT r.github_inventories->-1 AS receipt,
    jsonb_array_length(r.github_inventories)::int AS "inventoryCount",
    latest_rev.status AS "reviewStatus",
    latest_rev.receipt AS "reviewReceipt"
    FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation
    LEFT JOIN LATERAL (
      SELECT rev.status,rev.receipt FROM birbcrew_ts.recovery_github_reviews rev
      WHERE rev.generation=r.generation AND rev.acceptance_key=$1 ORDER BY rev.review_id DESC LIMIT 1
    ) latest_rev ON true
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1`, [acceptanceKey]);
  const review = row?.reviewStatus === "reviewed" ? row.reviewReceipt : null;
  const invalidatedAtCount = row?.reviewStatus === "invalidated" && typeof (row.reviewReceipt as { inventoryCountBefore?: unknown })?.inventoryCountBefore === "number"
    ? (row.reviewReceipt as { inventoryCountBefore: number }).inventoryCountBefore
    : null;
  return { currentBindings, row, review, invalidatedAtCount };
}

function analysisFitsReviewBounds(latest: z.infer<typeof receipt>, analysis: ReturnType<typeof analyzeInventory>) {
  if (analysis.quarantinedJobs.length > maxQuarantinedJobs || analysis.unmatched.length > recoveryGitHubMaxAcknowledgedIssues) return false;
  if (!analysis.quarantined.every(item =>
    item.issues.length <= recoveryGitHubMaxAcknowledgedIssues &&
    Buffer.byteLength(JSON.stringify(item.issues)) <= perJobIssueByteLimit
  )) return false;
  const inventoryDigest = canonicalDigest(latest);
  const candidate = {
    acceptanceKey: latest.acceptanceKey,
    bindingDigest: latest.bindingDigest,
    inventoryDigest,
    quarantinedJobs: analysis.quarantinedJobs,
    acknowledgedUnmatchedIssues: analysis.unmatched,
    scope: "quarantine_affected_jobs_only" as const,
  };
  const draft = {
    inventoryDigest,
    quarantinedJobs: analysis.quarantinedJobs,
    acknowledgedUnmatchedIssues: analysis.unmatched,
  };
  // Measure both the stored DB receipt and the exact compact JSON+newline
  // bytes written by `recovery-cli.ts inventory-github` for readReferencePrivateJson.
  return Buffer.byteLength(JSON.stringify(candidate)) <= reviewReceiptByteLimit &&
    Buffer.byteLength(JSON.stringify(draft) + "\n") <= reviewReceiptByteLimit;
}

function matchReview(latest: z.infer<typeof receipt>, currentBindings: z.infer<typeof binding>[], captured: Map<string, string>,
  supplied: { quarantinedJobs: string[]; acknowledgedUnmatchedIssues: QuarantinedIssue[] }) {
  const analysis = analyzeInventory(latest, currentBindings, captured);
  if (!analysisFitsReviewBounds(latest, analysis)) return null;
  const suppliedJobs = [...supplied.quarantinedJobs].sort();
  const suppliedUnmatched = [...supplied.acknowledgedUnmatchedIssues].toSorted(compareIssue);
  if (canonicalDigest(suppliedJobs) !== canonicalDigest(analysis.quarantinedJobs) ||
      canonicalDigest(suppliedUnmatched) !== canonicalDigest(analysis.unmatched)) {
    return null;
  }
  return { analysis, suppliedJobs, suppliedUnmatched };
}

/** Called under InstallationRecovery's controller lock. The operator supplies
 * authenticated capture evidence and delegates reads to its credential process.
 * No application service receives that credential or may write this receipt. */
export async function recordRecoveryGitHubInventory(pool: Pool, acceptanceKey: string, input: unknown,
  inspect: (repository: z.infer<typeof recoveryGitHubPlan>[number]["repository"]) => Promise<unknown>) {
  const plan = recoveryGitHubPlan.parse(input), before = await bindings(pool);
  for (const expected of plan) {
    const ids = before.filter(value => githubRepositoryName(value.repository) === githubRepositoryName(expected.repository)).map(value => value.jobId).sort();
    if (canonicalDigest(ids) !== canonicalDigest(expected.jobs.map(value => value.jobId).sort())) return refuse();
  }
  if (before.some(value => !plan.some(expected => githubRepositoryName(value.repository) === githubRepositoryName(expected.repository)))) return refuse();
  // Fail-closed: durably record that a new inventory attempt started BEFORE
  // inspecting GitHub so an interrupted, refused, or oversized re-inventory
  // can never leave a prior inventory or earlier review usable for activation.
  await pool.query(`INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,status,inventory_digest,review_digest,receipt)
    SELECT c.generation,$1,'invalidated',NULL,NULL,
      jsonb_build_object('acceptanceKey',$1::text,'inventoryCountBefore',jsonb_array_length(r.github_inventories))
    FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.generation=c.generation
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1
      AND jsonb_array_length(r.github_inventories)>0`, [acceptanceKey]);
  const repositories = [];
  for (const expected of plan) repositories.push(reconcileRecoveryGitHub(expected, recoveryGitHubObservation.parse(await inspect(expected.repository))));
  if (canonicalDigest(await bindings(pool)) !== canonicalDigest(before)) return refuse();
  const value = receipt.parse({ acceptanceKey, planDigest: canonicalDigest(plan), bindingDigest: canonicalDigest(before), repositories });
  if (Buffer.byteLength(JSON.stringify(value)) > inventoryReceiptByteLimit) return refuse();
  // Verify computed quarantine/acknowledgment bounds BEFORE persisting so a
  // recorded inventory can always be explicitly reviewed and activated.
  const analysis = analyzeInventory(value, before, await capturedJobs(pool));
  if (!analysisFitsReviewBounds(value, analysis)) return refuse();
  const changed = await pool.query(`UPDATE birbcrew_ts.recovery_runs r SET github_inventories=github_inventories||jsonb_build_array($2::jsonb)
    FROM birbcrew_ts.recovery_control c WHERE c.singleton AND c.phase='restored' AND c.generation=r.generation AND c.accepted_restore_key=$1
    RETURNING r.generation`, [acceptanceKey, JSON.stringify(value)]);
  if (changed.rowCount !== 1) return refuse();
  const inventoryDigest = canonicalDigest(value);
  const quarantined = inventoryRequiresReview(value);
  return {
    status: quarantined ? "quarantined" as const : "recorded" as const,
    repositories: repositories.length,
    inventoryDigest,
    ...(quarantined ? {
      requiredReview: {
        inventoryDigest,
        quarantinedJobs: analysis.quarantinedJobs,
        acknowledgedUnmatchedIssues: analysis.unmatched,
      },
    } : {}),
  };
}

/** Explicit operator review of the latest quarantined remote GitHub inventory.
 * Names every affected captured job to quarantine on activation and explicitly
 * acknowledges every lost/unmatched remote object without touching remote state. */
export async function recordRecoveryGitHubReview(pool: Pool, acceptanceKey: string, input: unknown) {
  const parsed = recoveryGitHubReviewInput.parse(input);
  const { currentBindings, row, review: existingReview, invalidatedAtCount } = await latestInventoryAndReview(pool, acceptanceKey);
  if (!row?.receipt) return refuse();
  if (invalidatedAtCount !== null && row.inventoryCount <= invalidatedAtCount) return refuseReview();
  const latest = receipt.parse(row.receipt);
  const latestDigest = canonicalDigest(latest);
  if (latest.acceptanceKey !== acceptanceKey || latest.bindingDigest !== canonicalDigest(currentBindings) || parsed.inventoryDigest !== latestDigest)
    return refuseReview();
  if (!inventoryRequiresReview(latest)) return refuseReview();
  const matched = matchReview(latest, currentBindings, await capturedJobs(pool), parsed);
  if (!matched) return refuseReview();
  const value = reviewReceipt.parse({
    acceptanceKey,
    bindingDigest: latest.bindingDigest,
    inventoryDigest: latestDigest,
    quarantinedJobs: matched.suppliedJobs,
    acknowledgedUnmatchedIssues: matched.suppliedUnmatched,
    scope: "quarantine_affected_jobs_only",
  });
  if (Buffer.byteLength(JSON.stringify(value)) > reviewReceiptByteLimit) return refuseReview();
  const valueDigest = canonicalDigest(value);
  const result = {
    status: "reviewed" as const,
    inventoryDigest: latestDigest,
    reviewDigest: valueDigest,
    quarantinedJobs: matched.suppliedJobs,
    acknowledgedUnmatchedIssues: matched.suppliedUnmatched.length,
  };
  if (existingReview && canonicalDigest(reviewReceipt.parse(existingReview)) === valueDigest) return result;
  const changed = await pool.query(`INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,inventory_digest,review_digest,receipt)
    SELECT c.generation,$1,$2,$3,$4::jsonb FROM birbcrew_ts.recovery_control c
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1 RETURNING review_id`,
    [acceptanceKey, latestDigest, valueDigest, JSON.stringify(value)]);
  if (changed.rowCount !== 1) return refuseReview();
  return result;
}

export async function requireRecoveryGitHubInventory(pool: Pool, acceptanceKey: string): Promise<RestoredGitHubActivation> {
  const { currentBindings: current, row, review: latestReview, invalidatedAtCount } = await latestInventoryAndReview(pool, acceptanceKey);
  if (!row?.receipt) {
    if (current.length) return refuse();
    return { kind: "clean" };
  }
  if (invalidatedAtCount !== null && row.inventoryCount <= invalidatedAtCount) return refuse();
  const value = receipt.parse(row.receipt);
  const currentBindingDigest = canonicalDigest(current);
  if (value.acceptanceKey !== acceptanceKey || value.bindingDigest !== currentBindingDigest) return refuse();
  const latestDigest = canonicalDigest(value);
  if (!inventoryRequiresReview(value)) return { kind: "clean" };
  if (!latestReview) return refuse();
  const review = reviewReceipt.parse(latestReview);
  if (review.acceptanceKey !== acceptanceKey || review.bindingDigest !== currentBindingDigest || review.inventoryDigest !== latestDigest)
    return refuse();
  const matched = matchReview(value, current, await capturedJobs(pool), review);
  if (!matched) return refuse();
  return {
    kind: "quarantined",
    inventoryDigest: latestDigest,
    reviewDigest: canonicalDigest(review),
    quarantined: matched.analysis.quarantined,
  };
}
