import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { githubRepositorySchema } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubPlan, recoveryGitHubObservation } from "./recovery-github-contract.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";

const binding = z.object({jobId:z.uuid(),repository:githubRepositorySchema});
const issue = z.strictObject({kind:z.enum(["branch","pull"]),identity:z.string().max(512),reason:z.enum(["unknown_or_changed","missing"])});
export const recoveryGitHubInventoryReceipt = z.strictObject({acceptanceKey:z.string().min(1).max(100),planDigest:z.string().regex(/^[a-f0-9]{64}$/),
  bindingDigest:z.string().regex(/^[a-f0-9]{64}$/),repositories:z.array(z.strictObject({repository:githubRepositorySchema,
    kind:z.enum(["matched","quarantined"]),scope:z.literal("observation_only"),expectedDigest:z.string().regex(/^[a-f0-9]{64}$/),
    observationDigest:z.string().regex(/^[a-f0-9]{64}$/),issues:z.array(issue).max(12800)})).max(32)});
const refuse = (): never => {throw new RecoveryRefusedError("Keep the restore held; remote GitHub inventory is missing or quarantined.");};

async function bindings(pool:Pool|PoolClient) {
  const {rows}=await pool.query(`SELECT job_id AS "jobId",record->'repository' AS repository FROM birbcrew_ts.job_repository_bindings b
    WHERE NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=b.job_id AND newer.revision>b.revision)
    ORDER BY job_id`);
  return z.array(binding).max(1024).parse(rows);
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
  const {rows:[stored]}=await pool.query(`SELECT r.github_inventories AS inventories FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation
    WHERE c.singleton AND c.phase='restored' AND c.accepted_restore_key=$1`,[acceptanceKey]);
  if(!stored)return refuse();
  const expectedDigests=new Map<string,string>();
  for(const expected of plan)expectedDigests.set(githubRepositoryName(expected.repository),canonicalDigest(expected));
  for(const prior of z.array(recoveryGitHubInventoryReceipt).parse(stored.inventories)){
    if(prior.acceptanceKey!==acceptanceKey)continue;
    // Retrying cannot forget a previously reviewed repository or rewrite the
    // authenticated captured evidence to make newer effects appear matched.
    if(prior.repositories.some(value=>expectedDigests.get(githubRepositoryName(value.repository))!==value.expectedDigest))return refuse();
  }
  const repositories=[];
  for(const expected of plan)repositories.push(reconcileRecoveryGitHub(expected,recoveryGitHubObservation.parse(await inspect(expected.repository))));
  if(canonicalDigest(await bindings(pool))!==canonicalDigest(before))return refuse();
  const value=recoveryGitHubInventoryReceipt.parse({acceptanceKey,planDigest:canonicalDigest(plan),bindingDigest:canonicalDigest(before),repositories});
  if(Buffer.byteLength(JSON.stringify(value))>4*1024**2)return refuse();
  const changed=await pool.query(`UPDATE birbcrew_ts.recovery_runs r SET github_inventories=github_inventories||jsonb_build_array($2::jsonb)
    FROM birbcrew_ts.recovery_control c WHERE c.singleton AND c.phase='restored' AND c.generation=r.generation AND c.accepted_restore_key=$1
    RETURNING r.generation`,[acceptanceKey,JSON.stringify(value)]);
  if(changed.rowCount!==1)return refuse();
  return {status:repositories.some(value=>value.kind==="quarantined")?"quarantined":"recorded",repositories:repositories.length,inventoryDigest:canonicalDigest(value)};
}

export async function currentRecoveryGitHubInventory(pool:Pool|PoolClient,acceptanceKey:string) {
  const {rows:[row]}=await pool.query(`SELECT r.github_inventories->-1 AS receipt FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation WHERE c.singleton AND c.accepted_restore_key=$1`,[acceptanceKey]);
  if(!row?.receipt)return refuse();
  const value=recoveryGitHubInventoryReceipt.parse(row.receipt);
  if(value.acceptanceKey!==acceptanceKey||value.bindingDigest!==canonicalDigest(await bindings(pool)))return refuse();
  return value;
}

export async function requireRecoveryGitHubInventory(pool:Pool|PoolClient,acceptanceKey:string) {
  const value=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(value.repositories.some(repository=>repository.kind!=="matched"||repository.issues.length))return refuse();
}
