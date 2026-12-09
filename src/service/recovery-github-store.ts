import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import {
  compareRecoveryGitHubIssue,
  recoveryDigest,
  recoveryGitHubPlan,
  recoveryGitHubObservation,
  recoveryGitHubObservationIdentity,
  recoveryGitHubIssue,
  recoveryGitHubMaxAcknowledgedIssues,
  recoveryGitHubMaxQuarantinedJobs,
  recoveryGitHubMaxRepoIssues,
  recoveryGitHubMaxRepositories,
  recoveryGitHubPrivateFileBytes,
  recoveryGitHubQuarantinedIssues,
  recoveryGitHubReviewInput,
  recoveryGitHubSharedRepositories,
  recoveryGitHubStoredJsonBytes,
  recoveryUuid,
  sharedIssuePreview,
  type RecoveryGitHubQuarantinedIssue,
  type SharedRepoIssuePreview,
} from "./recovery-github-contract.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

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
    issues: z.array(recoveryGitHubIssue).max(recoveryGitHubMaxRepoIssues),
  }).refine(repo => (repo.kind === "matched") === (repo.issues.length === 0))).min(1).max(recoveryGitHubMaxRepositories),
});
const reviewReceipt = z.strictObject({
  acceptanceKey: z.string().min(1).max(100),
  bindingDigest: recoveryDigest,
  inventoryDigest: recoveryDigest,
  quarantinedJobs: z.array(recoveryUuid).max(recoveryGitHubMaxQuarantinedJobs),
  acknowledgedUnmatchedIssues: recoveryGitHubQuarantinedIssues,
  scope: z.literal("quarantine_affected_jobs_only"),
});
const invalidationReceipt = z.strictObject({
  acceptanceKey: z.string().min(1).max(100),
  inventoryCountBefore: z.int().nonnegative(),
  repositories: recoveryGitHubSharedRepositories.optional(),
});
const refuse = (): never => { throw new RecoveryRefusedError("Keep the restore held; remote GitHub inventory is missing or quarantined."); };
const refuseReview = (): never => { throw new RecoveryRefusedError("Keep the restore held; explicit remote GitHub review does not match the latest inventory."); };

type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;
type QuarantinedIssue = RecoveryGitHubQuarantinedIssue;
export type { SharedRepoIssuePreview };
export type RestoredGitHubQuarantine = {
  jobId: string;
  ownerId: string;
  issues: QuarantinedIssue[];
  sharedRepositories: z.infer<typeof githubRepositorySchema>[];
};
export type RestoredGitHubActivation =
  | { kind: "clean" }
  | {
    kind: "quarantined";
    inventoryDigest: string;
    reviewDigest: string;
    quarantined: RestoredGitHubQuarantine[];
    sharedPreviewByRepo: Map<string, SharedRepoIssuePreview>;
  };

async function bindings(db: Queryable) {
  const { rows } = await db.query(`SELECT job_id AS "jobId",record->'repository' AS repository FROM birbcrew_ts.job_repository_bindings b
    WHERE NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=b.job_id AND newer.revision>b.revision)
    ORDER BY job_id`);
  return z.array(binding).max(1024).parse(rows);
}

async function capturedJobs(db: Queryable, candidateIds: Iterable<string>) {
  const ids = [...new Set(candidateIds)];
  if (!ids.length) return new Map<string, string>();
  const { rows } = await db.query<{ jobId: string; ownerId: string }>(
    `SELECT job_id AS "jobId",owner_id AS "ownerId" FROM birbcrew_ts.coding_jobs WHERE job_id = ANY($1::uuid[]) ORDER BY job_id`,
    [ids],
  );
  return new Map(rows.map(row => [row.jobId.toLowerCase(), row.ownerId]));
}

function candidateJobIdsForInventory(value: z.infer<typeof receipt>, currentBindings: z.infer<typeof binding>[]) {
  const ids = new Set<string>();
  for (const item of currentBindings) ids.add(item.jobId);
  for (const repo of value.repositories) {
    for (const issue of repo.issues) {
      for (const jobId of issue.jobIds) ids.add(jobId);
    }
  }
  return ids;
}

function analyzeInventory(value: z.infer<typeof receipt>, currentBindings: z.infer<typeof binding>[], captured: Map<string, string>) {
  const byJob = new Map<string, QuarantinedIssue[]>();
  const sharedReposByJob = new Map<string, Map<string, z.infer<typeof githubRepositorySchema>>>();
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
      } else {
        if (issue.jobIds.length === 0 && repoBoundJobs.length > 0) {
          // An unattributed remote PR/ref in a repository with bound jobs must
          // quarantine every bound job in that repository. Store the issue list
          // once in recovery_github_reviews.receipt.acknowledgedUnmatchedIssues
          // and reference the repository from each bound job to avoid O(jobs*issues)
          // write amplification on activation.
          for (const jobId of repoBoundJobs) {
            if (!captured.has(jobId)) continue;
            const repos = sharedReposByJob.get(jobId) ?? new Map<string, z.infer<typeof githubRepositorySchema>>();
            repos.set(repoName, repo.repository);
            sharedReposByJob.set(jobId, repos);
          }
        }
        unmatched.push(qualified);
      }
    }
  }
  const sortedUnmatched = unmatched.toSorted(compareRecoveryGitHubIssue);
  const sharedPreviewByRepo = new Map<string, SharedRepoIssuePreview>();
  for (const repo of value.repositories) {
    const preview = sharedIssuePreview(sortedUnmatched, [repo.repository]);
    if (preview.count > 0) {
      sharedPreviewByRepo.set(githubRepositoryName(repo.repository), preview);
    }
  }
  const quarantinedJobs = [...new Set([...byJob.keys(), ...sharedReposByJob.keys()])].sort();
  const quarantined: RestoredGitHubQuarantine[] = quarantinedJobs.map(jobId => ({
    jobId,
    ownerId: captured.get(jobId)!,
    issues: (byJob.get(jobId) ?? []).toSorted(compareRecoveryGitHubIssue),
    sharedRepositories: [...(sharedReposByJob.get(jobId)?.entries() ?? [])]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, repo]) => repo),
  }));
  return { quarantinedJobs, quarantined, unmatched: sortedUnmatched, sharedPreviewByRepo };
}

function inventoryRequiresReview(value: z.infer<typeof receipt>) {
  return value.repositories.some(repo => repo.issues.length > 0);
}

type LatestInventoryState =
  | { kind: "absent"; currentBindings: z.infer<typeof binding>[] }
  | { kind: "stale" }
  | {
    kind: "current";
    currentBindings: z.infer<typeof binding>[];
    currentBindingDigest: string;
    latest: z.infer<typeof receipt>;
    latestDigest: string;
    captured: Map<string, string> | null;
    review: z.infer<typeof reviewReceipt> | null;
    reviewDigest: string | null;
    matchedReview: NonNullable<ReturnType<typeof matchReview>> | null;
  };

async function latestInventoryAndReview(pool: Pool, acceptanceKey: string): Promise<LatestInventoryState> {
  const currentBindings = await bindings(pool);
  const { rows: [row] } = await pool.query<{
    receipt: unknown; inventoryCount: number; reviewStatus: string | null; reviewDigest: string | null; reviewReceipt: unknown;
  }>(`SELECT r.github_inventories->-1 AS receipt,
    jsonb_array_length(r.github_inventories)::int AS "inventoryCount",
    latest_rev.status AS "reviewStatus",
    latest_rev.review_digest AS "reviewDigest",
    latest_rev.receipt AS "reviewReceipt"
    FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation
    LEFT JOIN LATERAL (
      SELECT rev.status,rev.review_digest,rev.receipt FROM birbcrew_ts.recovery_github_reviews rev
      WHERE rev.generation=r.generation AND rev.acceptance_key=$1 ORDER BY rev.review_id DESC LIMIT 1
    ) latest_rev ON true
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1`, [acceptanceKey]);
  if (!row) return { kind: "absent", currentBindings };
  if (row.reviewStatus === "invalidated") {
    const marker = invalidationReceipt.parse(row.reviewReceipt);
    if (marker.acceptanceKey !== acceptanceKey || row.inventoryCount <= marker.inventoryCountBefore) {
      return { kind: "stale" };
    }
  }
  if (!row.receipt) return { kind: "absent", currentBindings };
  const parsedReceipt = receipt.safeParse(row.receipt);
  if (!parsedReceipt.success) return { kind: "stale" };
  const latest = parsedReceipt.data;
  const currentBindingDigest = canonicalDigest(currentBindings);
  if (latest.acceptanceKey !== acceptanceKey || latest.bindingDigest !== currentBindingDigest) {
    return { kind: "stale" };
  }
  const latestDigest = canonicalDigest(latest);
  const needsReview = inventoryRequiresReview(latest);
  const captured = needsReview ? await capturedJobs(pool, candidateJobIdsForInventory(latest, currentBindings)) : null;
  const parsedReview = needsReview && row.reviewStatus === "reviewed" ? reviewReceipt.safeParse(row.reviewReceipt) : null;
  let review: z.infer<typeof reviewReceipt> | null = null;
  let reviewDigest: string | null = null;
  let matchedReview: NonNullable<ReturnType<typeof matchReview>> | null = null;
  if (parsedReview?.success && captured &&
      parsedReview.data.acceptanceKey === acceptanceKey &&
      parsedReview.data.bindingDigest === currentBindingDigest &&
      parsedReview.data.inventoryDigest === latestDigest) {
    const computedDigest = canonicalDigest(parsedReview.data);
    if (row.reviewDigest === computedDigest) {
      const matched = matchReview(latest, currentBindings, captured, parsedReview.data);
      if (matched) {
        review = parsedReview.data;
        reviewDigest = computedDigest;
        matchedReview = matched;
      }
    }
  }
  return { kind: "current", currentBindings, currentBindingDigest, latest, latestDigest, captured, review, reviewDigest, matchedReview };
}

function buildReviewArtifacts(latest: z.infer<typeof receipt>, analysis: ReturnType<typeof analyzeInventory>) {
  if (analysis.quarantinedJobs.length > recoveryGitHubMaxQuarantinedJobs || analysis.unmatched.length > recoveryGitHubMaxAcknowledgedIssues) return null;
  if (!analysis.quarantined.every(item =>
    item.issues.length <= recoveryGitHubMaxAcknowledgedIssues &&
    Buffer.byteLength(JSON.stringify(item.issues)) <= recoveryGitHubStoredJsonBytes
  )) return null;
  const inventoryDigest = canonicalDigest(latest);
  const draft = {
    inventoryDigest,
    quarantinedJobs: analysis.quarantinedJobs,
    acknowledgedUnmatchedIssues: analysis.unmatched,
  };
  const stored = reviewReceipt.parse({
    ...draft,
    acceptanceKey: latest.acceptanceKey,
    bindingDigest: latest.bindingDigest,
    scope: "quarantine_affected_jobs_only",
  });
  // Apply each storage boundary to the exact representation it receives:
  // draft+newline for readReferencePrivateJson and stored JSON for the 8 MiB SQL CHECK.
  if (Buffer.byteLength(JSON.stringify(draft) + "\n") > recoveryGitHubPrivateFileBytes) return null;
  if (Buffer.byteLength(JSON.stringify(stored)) > recoveryGitHubStoredJsonBytes) return null;
  return { draft, stored };
}

function matchReview(latest: z.infer<typeof receipt>, currentBindings: z.infer<typeof binding>[], captured: Map<string, string>,
  supplied: { quarantinedJobs: string[]; acknowledgedUnmatchedIssues: QuarantinedIssue[] }) {
  const analysis = analyzeInventory(latest, currentBindings, captured);
  const artifacts = buildReviewArtifacts(latest, analysis);
  if (!artifacts) return null;
  const suppliedJobs = [...supplied.quarantinedJobs].sort();
  const suppliedUnmatched = [...supplied.acknowledgedUnmatchedIssues].toSorted(compareRecoveryGitHubIssue);
  if (canonicalDigest(suppliedJobs) !== canonicalDigest(analysis.quarantinedJobs) ||
      canonicalDigest(suppliedUnmatched) !== canonicalDigest(analysis.unmatched)) {
    return null;
  }
  return { analysis, artifacts };
}

async function recordInvalidationMarker(
  pool: Pool,
  acceptanceKey: string,
  repositories?: z.infer<typeof githubRepositorySchema>[],
) {
  await pool.query(
    `INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,status,inventory_digest,review_digest,receipt)
     SELECT c.generation,$1,'invalidated',NULL,NULL,
       jsonb_build_object('acceptanceKey',$1::text,'inventoryCountBefore',jsonb_array_length(r.github_inventories))
         || CASE WHEN $2::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('repositories',$2::jsonb) END
     FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.generation=c.generation
     WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1`,
    [acceptanceKey, repositories ? JSON.stringify(repositories) : null],
  );
}

/** Called under InstallationRecovery's controller lock. The operator supplies
 * authenticated capture evidence and delegates reads to its credential process.
 * No application service receives that credential or may write this receipt. */
export type RecoveryGitHubIdentityCallback = (observed: unknown) => Promise<void>;

export async function recordRecoveryGitHubInventory(pool: Pool, acceptanceKey: string, input: unknown,
  inspect: (repository: z.infer<typeof recoveryGitHubPlan>[number]["repository"], onIdentityVerified?: RecoveryGitHubIdentityCallback) => Promise<unknown>) {
  const plan = recoveryGitHubPlan.parse(input), before = await bindings(pool);
  for (const expected of plan) {
    const ids = before.filter(value => githubRepositoryName(value.repository) === githubRepositoryName(expected.repository)).map(value => value.jobId).sort();
    if (canonicalDigest(ids) !== canonicalDigest(expected.jobs.map(value => value.jobId).sort())) return refuse();
  }
  if (before.some(value => !plan.some(expected => githubRepositoryName(value.repository) === githubRepositoryName(expected.repository)))) return refuse();
  // Also require any replacement inventory for this acceptance to cover every
  // repository previously inventoried OR started in a prior failed attempt so an
  // operator cannot drop an unbound repository where earlier work was observed.
  const { rows: [priorReposRow] } = await pool.query<{ repos: unknown }>(
    `SELECT COALESCE(jsonb_agg(DISTINCT repo_obj), '[]'::jsonb) AS repos FROM (
       SELECT repo->'repository' AS repo_obj
       FROM birbcrew_ts.recovery_runs r
       JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation
       CROSS JOIN LATERAL jsonb_array_elements(r.github_inventories) AS inv
       CROSS JOIN LATERAL jsonb_array_elements(inv->'repositories') AS repo
       WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1
         AND inv->>'acceptanceKey'=$1
       UNION
       SELECT repo_el AS repo_obj
       FROM birbcrew_ts.recovery_github_reviews rev
       JOIN birbcrew_ts.recovery_control c ON c.generation=rev.generation
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(rev.receipt->'repositories', '[]'::jsonb)) AS repo_el
       WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1
         AND rev.acceptance_key=$1 AND rev.status='invalidated'
     ) seen`, [acceptanceKey]);
  const priorRepos = z.array(githubRepositorySchema).parse(priorReposRow?.repos ?? []).map(githubRepositoryName);
  const planRepos = new Set(plan.map(expected => githubRepositoryName(expected.repository)));
  if (priorRepos.some(repoName => !planRepos.has(repoName))) return refuse();
  // Fail-closed: durably record that an inventory attempt started BEFORE
  // inspecting GitHub (without locking in unverified repository names yet, so a
  // misspelled extra repository can be corrected on retry).
  await recordInvalidationMarker(pool, acceptanceKey);
  const priorRepoSet = new Set(priorRepos);
  const boundRepoSet = new Set(before.map(item => githubRepositoryName(item.repository)));
  const repositories = [];
  for (const expected of plan) {
    const repoName = githubRepositoryName(expected.repository);
    const persistVerifiedUnboundRepo: RecoveryGitHubIdentityCallback = async candidate => {
      const identityCheck = recoveryGitHubObservationIdentity.safeParse(candidate);
      if (!identityCheck.success) return;
      const identityVerified = identityCheck.data.repository.id === expected.repositoryId
        && identityCheck.data.repository.full_name.toLowerCase() === repoName
        && identityCheck.data.principal.id === expected.principalId;
      if (identityVerified && !boundRepoSet.has(repoName) && !priorRepoSet.has(repoName)) {
        await recordInvalidationMarker(pool, acceptanceKey, [expected.repository]);
        priorRepoSet.add(repoName);
      }
    };
    const rawObservation = await inspect(expected.repository, persistVerifiedUnboundRepo);
    // Also persist right after inspect returns for 1-arg callers that don't invoke
    // onIdentityVerified before ref/pull pagination.
    await persistVerifiedUnboundRepo(rawObservation);
    const observation = recoveryGitHubObservation.parse(rawObservation);
    const reconciled = reconcileRecoveryGitHub(expected, observation);
    repositories.push(reconciled);
  }
  if (canonicalDigest(await bindings(pool)) !== canonicalDigest(before)) return refuse();
  const parsedReceipt = receipt.safeParse({ acceptanceKey, planDigest: canonicalDigest(plan), bindingDigest: canonicalDigest(before), repositories });
  if (!parsedReceipt.success) return refuse();
  const value = parsedReceipt.data;
  if (Buffer.byteLength(JSON.stringify(value)) > recoveryGitHubStoredJsonBytes) return refuse();
  // Verify computed quarantine/acknowledgment bounds BEFORE persisting so a
  // recorded inventory can always be explicitly reviewed and activated.
  const analysis = analyzeInventory(value, before, await capturedJobs(pool, candidateJobIdsForInventory(value, before)));
  const artifacts = buildReviewArtifacts(value, analysis);
  if (!artifacts) return refuse();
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
    ...(quarantined ? { requiredReview: artifacts.draft } : {}),
  };
}

/** Explicit operator review of the latest quarantined remote GitHub inventory.
 * Names every affected captured job to quarantine on activation and explicitly
 * acknowledges every lost/unmatched remote object without touching remote state. */
export async function recordRecoveryGitHubReview(pool: Pool, acceptanceKey: string, input: unknown) {
  const parsed = recoveryGitHubReviewInput.parse(input);
  const state = await latestInventoryAndReview(pool, acceptanceKey);
  if (state.kind === "absent") return refuse();
  if (state.kind === "stale") return refuseReview();
  const { currentBindings, latest, latestDigest, captured, reviewDigest: existingReviewDigest } = state;
  if (parsed.inventoryDigest !== latestDigest || !inventoryRequiresReview(latest) || !captured) return refuseReview();
  const matched = matchReview(latest, currentBindings, captured, parsed);
  if (!matched) return refuseReview();
  const value = matched.artifacts.stored;
  const valueDigest = canonicalDigest(value);
  const result = {
    status: "reviewed" as const,
    inventoryDigest: latestDigest,
    reviewDigest: valueDigest,
    quarantinedJobs: value.quarantinedJobs,
    acknowledgedUnmatchedIssues: value.acknowledgedUnmatchedIssues.length,
  };
  if (existingReviewDigest === valueDigest) return result;
  const changed = await pool.query(`INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,inventory_digest,review_digest,receipt)
    SELECT c.generation,$1,$2,$3,$4::jsonb FROM birbcrew_ts.recovery_control c
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1 RETURNING review_id`,
    [acceptanceKey, latestDigest, valueDigest, JSON.stringify(value)]);
  if (changed.rowCount !== 1) return refuseReview();
  return result;
}

export async function inspectRecoveryGitHubInventory(pool: Pool, acceptanceKey: string) {
  const state = await latestInventoryAndReview(pool, acceptanceKey);
  if (state.kind !== "current") return { status: state.kind } as const;
  const { latest, latestDigest, matchedReview } = state;
  return {
    status: "current" as const,
    inventoryDigest: latestDigest,
    reviewed: matchedReview !== null,
    receipt: latest,
  };
}

export async function requireRecoveryGitHubInventory(pool: Pool, acceptanceKey: string): Promise<RestoredGitHubActivation> {
  const state = await latestInventoryAndReview(pool, acceptanceKey);
  if (state.kind === "absent") {
    if (state.currentBindings.length) return refuse();
    return { kind: "clean" };
  }
  if (state.kind === "stale") return refuse();
  const { latest, latestDigest, reviewDigest, matchedReview } = state;
  if (!inventoryRequiresReview(latest)) return { kind: "clean" };
  if (!reviewDigest || !matchedReview) return refuse();
  return {
    kind: "quarantined",
    inventoryDigest: latestDigest,
    reviewDigest,
    quarantined: matchedReview.analysis.quarantined,
    sharedPreviewByRepo: matchedReview.analysis.sharedPreviewByRepo,
  };
}
