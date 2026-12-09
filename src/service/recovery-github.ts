import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubExpected, recoveryGitHubObservation, recoveryUuid, type recoveryGitHubIssue } from "./recovery-github-contract.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

const branchPrefix = "codex/crew-";
const refPrefix = `refs/heads/${branchPrefix}`;
function branchJobId(refOrBranch: string) {
  const suffix = refOrBranch.startsWith(refPrefix) ? refOrBranch.slice(refPrefix.length) :
    refOrBranch.startsWith(branchPrefix) ? refOrBranch.slice(branchPrefix.length) : null;
  if (!suffix) return null;
  const parsed = recoveryUuid.safeParse(suffix);
  return parsed.success ? parsed.data : null;
}
function sortedIds(values: Array<string | null | undefined>) {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
}

/** Compare authenticated captured evidence with a fresh complete inventory.
 * This returns private operator review data; it cannot resume a job, publish,
 * merge, delete or repair any remote object. */
export function reconcileRecoveryGitHub(expectedInput: unknown, observedInput: unknown) {
  const expected = recoveryGitHubExpected.parse(expectedInput), observed = recoveryGitHubObservation.parse(observedInput);
  const name = githubRepositoryName(expected.repository);
  if (observed.repository.id !== expected.repositoryId || observed.repository.full_name.toLowerCase() !== name ||
      observed.principal.id !== expected.principalId) throw new RecoveryRefusedError("Keep the restore held; GitHub identity changed.");
  const jobs = new Map(expected.jobs.map(job => [job.jobId, job]));
  const issues: Array<z.infer<typeof recoveryGitHubIssue>> = [];
  const seenBranches = new Set<string>(), seenPulls = new Set<number>();
  for (const branch of observed.branches) {
    if (seenBranches.has(branch.ref)) throw new RecoveryRefusedError("Keep the restore held; duplicate GitHub reference.");
    seenBranches.add(branch.ref);
    const parsedId = branchJobId(branch.ref);
    const job = parsedId ? jobs.get(parsedId) : undefined;
    if (!job || branch.ref !== `refs/heads/${job.branch}` || branch.object.sha !== job.commit)
      issues.push({ kind: "branch", identity: branch.ref, reason: "unknown_or_changed", jobIds: sortedIds([parsedId]) });
  }
  for (const value of observed.pulls) {
    const { pull, marker } = value;
    if (seenPulls.has(pull.id)) throw new RecoveryRefusedError("Keep the restore held; duplicate GitHub pull request.");
    seenPulls.add(pull.id);
    const markerJobId = marker ? marker.jobId : null;
    const headJobId = pull.head.repo?.id === expected.repositoryId ? branchJobId(pull.head.ref) : null;
    const expectedPullOwners = expected.jobs.filter(knownJob => knownJob.pulls.some(known => known.id === pull.id || known.number === pull.number)).map(knownJob => knownJob.jobId);
    const job = markerJobId ? jobs.get(markerJobId) : undefined;
    const captured = job?.pulls.find(known => known.id === pull.id && known.number === pull.number);
    if (!job || !captured || !marker || captured.operationId !== marker.operationId || pull.head.ref !== job.branch ||
        pull.head.repo?.id !== expected.repositoryId || pull.base.repo?.id !== expected.repositoryId || pull.user.id !== expected.principalId ||
        pull.head.sha !== job.commit || canonicalDigest(pull) !== captured.contentDigest) {
      // A known captured PR's attribution is its repository-qualified captured
      // owner(s), never an untrusted/edited marker pointing at another clean job.
      const attribution = expectedPullOwners.length > 0 ? sortedIds(expectedPullOwners) : sortedIds([markerJobId, headJobId]);
      issues.push({ kind: "pull", identity: String(pull.number), reason: "unknown_or_changed", jobIds: attribution });
    }
  }
  for (const job of expected.jobs) {
    const id = job.jobId;
    if (job.commit !== null && !seenBranches.has(`refs/heads/${job.branch}`))
      issues.push({ kind: "branch", identity: `refs/heads/${job.branch}`, reason: "missing", jobIds: [id] });
    for (const pull of job.pulls) if (!seenPulls.has(pull.id))
      issues.push({ kind: "pull", identity: String(pull.number), reason: "missing", jobIds: [id] });
  }
  return { kind: issues.length ? "quarantined" : "matched", scope: "observation_only", repository: expected.repository,
    expectedDigest: canonicalDigest(expected), observationDigest: canonicalDigest(observed), issues } as const;
}
