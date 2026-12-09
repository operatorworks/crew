import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubPlan, recoveryGitHubObservation } from "./recovery-github-contract.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

const binding = z.object({jobId:z.uuid(),repository:githubRepositorySchema});
const issue = z.strictObject({kind:z.enum(["branch","pull","reply"]),identity:z.string().max(512),reason:z.enum(["unknown_or_changed","missing"])});
export const recoveryGitHubInventoryReceipt = z.strictObject({acceptanceKey:z.string().min(1).max(100),planDigest:z.string().regex(/^[a-f0-9]{64}$/),
  bindingDigest:z.string().regex(/^[a-f0-9]{64}$/),invalidated:z.literal(true).optional(),
  repositories:z.array(z.strictObject({repository:githubRepositorySchema,
    kind:z.enum(["matched","quarantined"]),scope:z.literal("observation_only"),expectedDigest:z.string().regex(/^[a-f0-9]{64}$/),
    observationDigest:z.string().regex(/^[a-f0-9]{64}$/),issues:z.array(issue).max(12800),
    issueCount:z.int().nonnegative().optional()})).max(32)});
const refuse = (): never => {throw new RecoveryRefusedError("Keep the restore held; remote GitHub inventory is missing or quarantined.");};

export function summarizeRecoveryGitHubIssues(finding:ReturnType<typeof reconcileRecoveryGitHub>) {
  return {...finding,issues:finding.issues.slice(0,64),issueCount:finding.issues.length};
}

export async function latestRecoveryGitHubReview(db:Pool|PoolClient,acceptanceKey:string,kind:"inventory"|"resolution") {
  const {rows:[row]}=await db.query<{revision:string;receipt:unknown}>(`SELECT r.revision::text, r.receipt FROM birbcrew_ts.recovery_github_reviews r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation
    WHERE c.singleton AND c.accepted_restore_key=$1 AND r.acceptance_key=$1 AND r.kind=$2
    ORDER BY r.revision DESC LIMIT 1`,[acceptanceKey,kind]);
  return row;
}

export async function appendRecoveryGitHubReview(db:Pool,acceptanceKey:string,kind:"inventory"|"resolution",receipt:unknown) {
  const body=JSON.stringify(receipt);
  // An observation can contain 6,400 refs and 6,400 pulls for each of 32 repositories.
  const maximumMiB=kind==="resolution"?20:4;
  if(Buffer.byteLength(body)>maximumMiB*1024**2)return refuse();
  const changed=await db.query<{revision:string}>(`INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,kind,receipt)
    SELECT generation,$1,$2,$3::jsonb FROM birbcrew_ts.recovery_control WHERE singleton AND phase='restored' AND accepted_restore_key=$1
    RETURNING revision::text`,[acceptanceKey,kind,body]);
  if(changed.rowCount!==1)return refuse();
  return changed.rows[0].revision;
}

async function bindings(pool:Pool|PoolClient) {
  const {rows}=await pool.query(`SELECT job_id AS "jobId",record->'repository' AS repository FROM birbcrew_ts.job_repository_bindings b
    WHERE NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=b.job_id AND newer.revision>b.revision)
    ORDER BY job_id LIMIT 32769`);
  return z.array(binding).max(32*1024).parse(rows);
}

/** Called under InstallationRecovery's controller lock. The operator supplies
 * authenticated capture evidence and delegates reads to its credential process.
 * No application service receives that credential or may write this receipt. */
export async function recordRecoveryGitHubInventory(pool:Pool,acceptanceKey:string,input:unknown,
  inspect:(repository:z.infer<typeof recoveryGitHubPlan>[number]["repository"])=>Promise<unknown>) {
  const plan=recoveryGitHubPlan.parse(input),before=await bindings(pool);
  for(const expected of plan){
    const ids=before.filter(value=>githubRepositoryName(value.repository)===githubRepositoryName(expected.repository)).map(value=>value.jobId).sort();
    if(canonicalDigest(ids)!==canonicalDigest(expected.jobs.map(value=>value.jobId).sort()))return refuse();
  }
  if(before.some(value=>!plan.some(expected=>githubRepositoryName(value.repository)===githubRepositoryName(expected.repository))))return refuse();
  const saved=await latestRecoveryGitHubReview(pool,acceptanceKey,"inventory");
  const prior=saved===undefined?null:recoveryGitHubInventoryReceipt.parse(saved.receipt);
  const expectedDigests=new Map(plan.map(expected=>[githubRepositoryName(expected.repository),canonicalDigest(expected)]));
  // A newer receipt keeps every older repository and captured-evidence digest.
  if(prior?.repositories.some(value=>expectedDigests.get(githubRepositoryName(value.repository))!==value.expectedDigest))return refuse();
  const repositories=[];
  for(const expected of plan)repositories.push(summarizeRecoveryGitHubIssues(
    reconcileRecoveryGitHub(expected,recoveryGitHubObservation.parse(await inspect(expected.repository)))));
  if(canonicalDigest(await bindings(pool))!==canonicalDigest(before))return refuse();
  const value=recoveryGitHubInventoryReceipt.parse({acceptanceKey,planDigest:canonicalDigest(plan),bindingDigest:canonicalDigest(before),repositories});
  const revision=saved && canonicalDigest(prior)===canonicalDigest(value)
    ? saved.revision
    : await appendRecoveryGitHubReview(pool,acceptanceKey,"inventory",value);
  return {status:repositories.some(value=>value.kind==="quarantined")?"quarantined":"recorded",repositories:repositories.length,
    inventoryDigest:canonicalDigest({revision,receipt:value})};
}

export async function currentRecoveryGitHubInventory(pool:Pool|PoolClient,acceptanceKey:string) {
  const saved=await latestRecoveryGitHubReview(pool,acceptanceKey,"inventory");
  if(!saved)return refuse();
  const value=recoveryGitHubInventoryReceipt.parse(saved.receipt);
  if(value.acceptanceKey!==acceptanceKey||value.bindingDigest!==canonicalDigest(await bindings(pool)))return refuse();
  return {value,inventoryDigest:canonicalDigest({revision:saved.revision,receipt:value})};
}
