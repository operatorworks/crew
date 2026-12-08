import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubObservation, recoveryGitHubResolutionRequest } from "./recovery-github-contract.ts";
import { currentRecoveryGitHubInventory, requireRecoveryGitHubInventory } from "./recovery-github-store.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";
import { JobStore } from "./job-store.ts";

type Inspector = (repository:z.infer<typeof recoveryGitHubResolutionRequest>["plan"][number]["repository"])=>Promise<unknown>;
const resolution = recoveryGitHubResolutionRequest.extend({acceptanceKey:z.string().min(1).max(100),
  stoppedJobIds:z.array(z.uuid()).max(500000)});
const refuse = ():never=>{throw new RecoveryRefusedError("Keep the restore held; remote resolution is missing or quarantined, stale or changed.");};

async function reviewedJobs(pool:Pool|PoolClient,acceptanceKey:string,input:z.infer<typeof recoveryGitHubResolutionRequest>,inspect:Inspector) {
  const inventory=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(canonicalDigest(inventory)!==input.inventoryDigest || canonicalDigest(input.plan)!==inventory.planDigest)return refuse();
  const jobs=new Set<string>();
  for(const expected of input.plan){
    const original=inventory.repositories.find(value=>githubRepositoryName(value.repository)===githubRepositoryName(expected.repository));
    const observed=recoveryGitHubObservation.parse(await inspect(expected.repository));
    const fresh=reconcileRecoveryGitHub(expected,observed);
    if(!original || canonicalDigest(original)!==canonicalDigest(fresh))return refuse();
    if(fresh.kind!=="quarantined")continue;
    for(const job of expected.jobs)jobs.add(job.jobId);
    const add=(candidate:string)=>{const id=z.uuid().safeParse(candidate);if(id.success)jobs.add(id.data);};
    for(const branch of observed.branches)add(branch.ref.slice("refs/heads/codex/crew-".length));
    for(const value of observed.pulls){
      if(value.marker)add(value.marker.jobId);
      if(value.pull.head.ref.startsWith("codex/crew-"))add(value.pull.head.ref.slice("codex/crew-".length));
    }
  }
  return [...jobs].sort();
}

/** Operator disposition preserves every remote object and every local receipt.
 * It can stop jobs; it grants no remote write or replay authority. */
export async function resolveRecoveryGitHub(pool:Pool,acceptanceKey:string,input:unknown,inspect:Inspector) {
  const request=recoveryGitHubResolutionRequest.parse(input);
  const stoppedJobIds=await reviewedJobs(pool,acceptanceKey,request,inspect);
  const value=resolution.parse({...request,acceptanceKey,stoppedJobIds});
  if(Buffer.byteLength(JSON.stringify(value))>4*1024**2)return refuse();
  const result=await pool.query(`UPDATE birbcrew_ts.recovery_runs r SET github_resolutions=github_resolutions||jsonb_build_array($2::jsonb)
    FROM birbcrew_ts.recovery_control c WHERE c.singleton AND c.phase='restored' AND c.generation=r.generation AND c.accepted_restore_key=$1
    RETURNING r.generation`,[acceptanceKey,JSON.stringify(value)]);
  if(result.rowCount!==1)return refuse();
  return {status:"resolved",disposition:value.disposition,stoppedJobIds,inventoryDigest:value.inventoryDigest};
}

/** Fresh reads precede external activation. The controller lock excludes another
 * operator decision; the SQL transaction rechecks the exact receipt on activation. */
export async function requireResolvedRecoveryGitHub(pool:Pool,acceptanceKey:string,inspect?:Inspector) {
  const inventory=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(inventory.repositories.every(value=>value.kind==="matched"&&!value.issues.length)){
    await requireRecoveryGitHubInventory(pool,acceptanceKey);return null;
  }
  const {rows:[row]}=await pool.query(`SELECT r.github_resolutions->-1 AS resolution FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation WHERE c.singleton AND c.accepted_restore_key=$1`,[acceptanceKey]);
  if(!row?.resolution || !inspect)return refuse();
  const value=resolution.parse(row.resolution);
  if(value.acceptanceKey!==acceptanceKey || canonicalDigest(await reviewedJobs(pool,acceptanceKey,value,inspect))!==canonicalDigest(value.stoppedJobIds))return refuse();
  return value;
}

export async function settleRecoveryGitHubResolution(db:PoolClient,acceptanceKey:string,value:Awaited<ReturnType<typeof requireResolvedRecoveryGitHub>>) {
  if(!value)return;
  const inventory=await currentRecoveryGitHubInventory(db,acceptanceKey);
  const {rows:[row]}=await db.query("SELECT github_resolutions->-1 AS resolution FROM birbcrew_ts.recovery_runs WHERE generation=(SELECT generation FROM birbcrew_ts.recovery_control WHERE singleton)");
  if(canonicalDigest(inventory)!==value.inventoryDigest || canonicalDigest(row?.resolution)!==canonicalDigest(value))return refuse();
  // Called before clearing the SQL hold. Reservation writes require the operator
  // and become visible atomically with the activation and job state events.
  await db.query(`INSERT INTO birbcrew_ts.recovery_reserved_jobs(job_id,generation,acceptance_key,inventory_digest)
    SELECT unnest($1::uuid[]),generation,$2,$3 FROM birbcrew_ts.recovery_control WHERE singleton
    ON CONFLICT(job_id) DO NOTHING`,[value.stoppedJobIds,acceptanceKey,value.inventoryDigest]);
}

export async function stopRecoveryGitHubJobs(db:PoolClient,jobIds:readonly string[]) {
  const {rows}=await db.query<{owner_id:string;job_id:string}>("SELECT owner_id,job_id FROM birbcrew_ts.coding_jobs WHERE job_id=ANY($1::uuid[]) ORDER BY job_id FOR UPDATE",[jobIds]);
  const jobs=new JobStore();
  for(const row of rows){
    const job=await jobs.get(db,row.owner_id,row.job_id);
    if(job.desired!=="stopped")await jobs.transition(db,row.owner_id,row.job_id,{desired:"stopped",work:job.work,execution:job.execution});
  }
}
