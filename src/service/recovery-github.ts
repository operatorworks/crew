import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubExpected, recoveryGitHubObservation } from "./recovery-github-contract.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

/** Compare authenticated captured evidence with a fresh complete inventory.
 * This returns private operator review data; it cannot resume a job, publish,
 * merge, delete or repair any remote object. */
export function reconcileRecoveryGitHub(expectedInput: unknown, observedInput: unknown) {
  const expected = recoveryGitHubExpected.parse(expectedInput), observed = recoveryGitHubObservation.parse(observedInput);
  const name = githubRepositoryName(expected.repository);
  if (observed.repository.id !== expected.repositoryId || observed.repository.full_name.toLowerCase() !== name ||
      observed.principal.id !== expected.principalId) throw new RecoveryRefusedError("Keep the restore held; GitHub identity changed.");
  const jobs = new Map(expected.jobs.map(job => [job.jobId,job]));
  const issues: Array<{kind:"branch"|"pull"|"reply";identity:string;reason:"unknown_or_changed"|"missing"}> = [];
  const seenBranches = new Set<string>(), seenPulls = new Set<number>();
  for (const branch of observed.branches) {
    if (seenBranches.has(branch.ref)) throw new RecoveryRefusedError("Keep the restore held; duplicate GitHub reference.");
    seenBranches.add(branch.ref);
    const job = jobs.get(branch.ref.slice("refs/heads/codex/crew-".length));
    if (!job || branch.ref !== `refs/heads/${job.branch}` || branch.object.sha !== job.commit)
      issues.push({kind:"branch",identity:branch.ref,reason:"unknown_or_changed"});
  }
  for (const value of observed.pulls) {
    const {pull,marker} = value;
    if (seenPulls.has(pull.id)) throw new RecoveryRefusedError("Keep the restore held; duplicate GitHub pull request.");
    seenPulls.add(pull.id);
    const job = marker ? jobs.get(marker.jobId) : undefined, captured = job?.pulls.find(known => known.id === pull.id && known.number === pull.number);
    if (!job || !captured || !marker || captured.operationId !== marker.operationId || pull.head.ref !== job.branch ||
        pull.head.repo?.id !== expected.repositoryId || pull.base.repo?.id !== expected.repositoryId || pull.user.id !== expected.principalId ||
        pull.head.sha !== job.commit || canonicalDigest(pull) !== captured.contentDigest)
      issues.push({kind:"pull",identity:String(pull.number),reason:"unknown_or_changed"});
    const expectedReplies=new Map(captured?.replies?.map(reply=>[reply.id,reply]));
    const seenReplies=new Set<number>();
    for(const reply of value.replies){
      if(seenReplies.has(reply.id))throw new RecoveryRefusedError("Keep the restore held; duplicate GitHub reply.");
      seenReplies.add(reply.id);
      const known=expectedReplies.get(reply.id);
      if(!known || !job || reply.marker?.jobId!==job.jobId || reply.marker.operationId!==known.operationId || reply.contentDigest!==known.contentDigest)
        issues.push({kind:"reply",identity:`${pull.number}/${reply.id}`,reason:"unknown_or_changed"});
    }
    for(const id of expectedReplies.keys()){
      if(!seenReplies.has(id))issues.push({kind:"reply",identity:`${pull.number}/${id}`,reason:"missing"});
    }
  }
  for (const job of expected.jobs) {
    if (job.commit !== null && !seenBranches.has(`refs/heads/${job.branch}`))issues.push({kind:"branch",identity:`refs/heads/${job.branch}`,reason:"missing"});
    for (const pull of job.pulls)if (!seenPulls.has(pull.id))issues.push({kind:"pull",identity:String(pull.number),reason:"missing"});
  }
  return {kind:issues.length ? "quarantined" : "matched",scope:"observation_only",repository:expected.repository,
    expectedDigest:canonicalDigest(expected),observationDigest:canonicalDigest(observed),issues};
}
