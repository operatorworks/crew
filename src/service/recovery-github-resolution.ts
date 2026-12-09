import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubObservation, recoveryGitHubResolutionRequest } from "./recovery-github-contract.ts";
import { appendRecoveryGitHubReview, currentRecoveryGitHubInventory, latestRecoveryGitHubReview, summarizeRecoveryGitHubIssues,
  type recoveryGitHubInventoryReceipt } from "./recovery-github-store.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";
import { JobStore } from "./job-store.ts";
import { JobCommands } from "./job-commands.ts";

type Inspector = (repository:z.infer<typeof recoveryGitHubResolutionRequest>["plan"][number]["repository"])=>Promise<unknown>;
const resolution = recoveryGitHubResolutionRequest.omit({plan:true}).extend({acceptanceKey:z.string().min(1).max(100),
  stoppedJobIds:z.array(z.uuid()).max(500000)}).strip();
const refuse = ():never=>{throw new RecoveryRefusedError("Keep the restore held; remote resolution is missing or quarantined, stale or changed.");};

async function invalidateInventory(pool:Pool,acceptanceKey:string,inventory:z.infer<typeof recoveryGitHubInventoryReceipt>) {
  await appendRecoveryGitHubReview(pool,acceptanceKey,"inventory",{...inventory,invalidated:true});
  return refuse();
}

async function reviewedJobs(pool:Pool,acceptanceKey:string,input:z.infer<typeof recoveryGitHubResolutionRequest>,inspect:Inspector) {
  const {value:inventory,inventoryDigest}=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(inventory.invalidated || inventoryDigest!==input.inventoryDigest || canonicalDigest(input.plan)!==inventory.planDigest)return refuse();
  const jobs=new Set<string>();
  const candidates=new Set<string>();
  for(const expected of input.plan){
    const original=inventory.repositories.find(value=>githubRepositoryName(value.repository)===githubRepositoryName(expected.repository));
    const observed=recoveryGitHubObservation.parse(await inspect(expected.repository));
    if(!original || canonicalDigest(observed)!==original.observationDigest)return invalidateInventory(pool,acceptanceKey,inventory);
    const fresh=reconcileRecoveryGitHub(expected,observed);
    if(canonicalDigest(original)!==canonicalDigest(summarizeRecoveryGitHubIssues(fresh)))
      return invalidateInventory(pool,acceptanceKey,inventory);
    if(fresh.kind!=="quarantined")continue;
    const branchJobs=new Map(expected.jobs.map(job=>[job.branch,job.jobId]));
    const pullJobs=new Map(expected.jobs.flatMap(job=>job.pulls.map(pull=>[pull.number,job.jobId] as const)));
    for(const value of observed.pulls){
      const {pull}=value;
      if((pull.user.id!==expected.principalId && !value.replies.length) ||
        pull.base.repo?.id!==expected.repositoryId || pull.head.repo?.id!==expected.repositoryId)continue;
      const jobId=branchJobs.get(pull.head.ref);
      if(jobId && !pullJobs.has(pull.number))pullJobs.set(pull.number,jobId);
      const lost=/^codex\/crew-(.+)$/.exec(pull.head.ref);
      const id=z.uuid().safeParse(lost?.[1]);
      if(id.success)candidates.add(id.data.toLowerCase());
    }
    for(const issue of fresh.issues){
      if(issue.kind==="branch"){
        const branch=issue.identity.slice("refs/heads/".length);
        const existing=branchJobs.get(branch);
        if(existing)jobs.add(existing);
        const id=z.uuid().safeParse(branch.slice("codex/crew-".length));
        if(id.success)candidates.add(id.data.toLowerCase());
      }else{
        const jobId=pullJobs.get(Number(issue.identity.split("/",1)[0]));
        if(jobId)jobs.add(jobId);
      }
    }
  }
  // Remote observations may identify lost IDs, but cannot extend the set of
  // existing jobs selected by the authenticated repository bindings.
  const {rows}=await pool.query<{job_id:string}>("SELECT job_id FROM birbcrew_ts.coding_jobs WHERE job_id=ANY($1::uuid[])",[[...candidates]]);
  for(const row of rows)candidates.delete(row.job_id);
  return [...new Set([...jobs,...candidates])].sort();
}

/** Operator disposition preserves every remote object and every local receipt.
 * It can stop jobs; it grants no remote write or replay authority. */
export async function resolveRecoveryGitHub(pool:Pool,acceptanceKey:string,input:unknown,inspect:Inspector) {
  const request=recoveryGitHubResolutionRequest.parse(input);
  const stoppedJobIds=await reviewedJobs(pool,acceptanceKey,request,inspect);
  const value=resolution.parse({...request,acceptanceKey,stoppedJobIds});
  const prior=await latestRecoveryGitHubReview(pool,acceptanceKey,"resolution");
  if(!prior||canonicalDigest(prior.receipt)!==canonicalDigest(value))await appendRecoveryGitHubReview(pool,acceptanceKey,"resolution",value);
  return {status:"resolved",disposition:value.disposition,stoppedJobIds,inventoryDigest:value.inventoryDigest};
}

/** Fresh reads precede external activation. The controller lock excludes another
 * operator decision; the SQL transaction rechecks the exact receipt on activation. */
export async function requireResolvedRecoveryGitHub(pool:Pool,acceptanceKey:string,inspect?:Inspector) {
  const {value:inventory,inventoryDigest}=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(inventory.invalidated)return refuse();
  let approved:z.infer<typeof resolution>|null=null;
  if(inventory.repositories.some(value=>value.kind!=="matched"||value.issues.length)){
    const saved=await latestRecoveryGitHubReview(pool,acceptanceKey,"resolution");
    if(!saved||!inspect)return refuse();
    approved=resolution.parse(saved.receipt);
    if(approved.acceptanceKey!==acceptanceKey||approved.inventoryDigest!==inventoryDigest)return refuse();
  }
  for(const saved of inventory.repositories){
    if(!inspect)return refuse();
    const observed=recoveryGitHubObservation.parse(await inspect(saved.repository));
    if(canonicalDigest(observed)!==saved.observationDigest)return invalidateInventory(pool,acceptanceKey,inventory);
  }
  return approved?{kind:"resolved" as const,inventoryDigest,resolution:approved}:{kind:"matched" as const,inventoryDigest};
}

export async function settleRecoveryGitHubResolution(db:PoolClient,acceptanceKey:string,value:Awaited<ReturnType<typeof requireResolvedRecoveryGitHub>>,
  stoppedJobIds:readonly string[]) {
  const {inventoryDigest}=await currentRecoveryGitHubInventory(db,acceptanceKey);
  if(inventoryDigest!==value.inventoryDigest)return refuse();
  if(value.kind==="resolved"){
    const saved=await latestRecoveryGitHubReview(db,acceptanceKey,"resolution");
    if(!saved||canonicalDigest(saved.receipt)!==canonicalDigest(value.resolution))return refuse();
  }
  // Called before clearing the SQL hold. Reservation writes require the operator
  // and become visible atomically with the activation and job state events.
  await db.query(`INSERT INTO birbcrew_ts.recovery_reserved_jobs(job_id,generation,acceptance_key,inventory_digest)
    SELECT unnest($1::uuid[]),generation,$2,$3 FROM birbcrew_ts.recovery_control WHERE singleton
    ON CONFLICT(job_id) DO NOTHING`,[stoppedJobIds,acceptanceKey,value.inventoryDigest]);
}

export async function stopRecoveryGitHubJobs(db:PoolClient,jobIds:readonly string[]) {
  const {rows}=await db.query<{owner_id:string;job_id:string}>("SELECT owner_id,job_id FROM birbcrew_ts.coding_jobs WHERE job_id=ANY($1::uuid[]) ORDER BY job_id FOR UPDATE",[jobIds]);
  const jobs=new JobStore(), commands=new JobCommands();
  for(const row of rows){
    const job=await jobs.get(db,row.owner_id,row.job_id);
    if(job.desired!=="stopped")await jobs.transition(db,row.owner_id,row.job_id,{desired:"stopped",work:job.work,execution:job.execution});
    await commands.settleRestoreStop(db,{ownerId:row.owner_id,jobId:row.job_id});
  }
}
