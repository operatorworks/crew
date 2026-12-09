import { z } from "zod";
import type { Pool, PoolClient } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { githubRepositoryName } from "./job-github-contract.ts";
import { recoveryGitHubObservation, recoveryGitHubResolutionRequest } from "./recovery-github-contract.ts";
import { currentRecoveryGitHubInventory } from "./recovery-github-store.ts";
import { reconcileRecoveryGitHub } from "./recovery-github.ts";
import { RecoveryRefusedError } from "./recovery-fence.ts";
import { JobStore } from "./job-store.ts";
import { JobCommands } from "./job-commands.ts";

type Inspector = (repository:z.infer<typeof recoveryGitHubResolutionRequest>["plan"][number]["repository"])=>Promise<unknown>;
const resolution = recoveryGitHubResolutionRequest.extend({acceptanceKey:z.string().min(1).max(100),
  stoppedJobIds:z.array(z.uuid()).max(500000)});
const refuse = ():never=>{throw new RecoveryRefusedError("Keep the restore held; remote resolution is missing or quarantined, stale or changed.");};

async function reviewedJobs(pool:Pool|PoolClient,acceptanceKey:string,input:z.infer<typeof recoveryGitHubResolutionRequest>,inspect:Inspector) {
  const inventory=await currentRecoveryGitHubInventory(pool,acceptanceKey);
  if(canonicalDigest(inventory)!==input.inventoryDigest || canonicalDigest(input.plan)!==inventory.planDigest)return refuse();
  const jobs=new Set<string>();
  const candidates=new Set<string>();
  for(const expected of input.plan){
    const original=inventory.repositories.find(value=>githubRepositoryName(value.repository)===githubRepositoryName(expected.repository));
    const observed=recoveryGitHubObservation.parse(await inspect(expected.repository));
    const fresh=reconcileRecoveryGitHub(expected,observed);
    if(!original || canonicalDigest(original)!==canonicalDigest(fresh))return refuse();
    if(fresh.kind!=="quarantined")continue;
    for(const job of expected.jobs)jobs.add(job.jobId);
    const add=(candidate:string)=>{const id=z.uuid().safeParse(candidate);if(id.success)candidates.add(id.data.toLowerCase());};
    for(const branch of observed.branches)add(branch.ref.slice("refs/heads/codex/crew-".length));
    for(const value of observed.pulls){
      const {pull,marker}=value;
      if(marker && pull.user.id===expected.principalId && pull.base.repo?.id===expected.repositoryId &&
        pull.head.repo?.id===expected.repositoryId && pull.head.ref===`codex/crew-${marker.jobId}`)add(marker.jobId);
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
  if(Buffer.byteLength(JSON.stringify(value))>4*1024**2)return refuse();
  const result=await pool.query(`UPDATE birbcrew_ts.recovery_runs r SET github_resolutions=CASE
    WHEN github_resolutions->-1=$2::jsonb THEN github_resolutions ELSE github_resolutions||jsonb_build_array($2::jsonb) END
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
    for(const saved of inventory.repositories){
      if(!inspect)return refuse();
      const observed=recoveryGitHubObservation.parse(await inspect(saved.repository));
      if(canonicalDigest(observed)!==saved.observationDigest)return refuse();
    }
    return {kind:"matched" as const,inventoryDigest:canonicalDigest(inventory)};
  }
  const {rows:[row]}=await pool.query(`SELECT r.github_resolutions->-1 AS resolution FROM birbcrew_ts.recovery_runs r
    JOIN birbcrew_ts.recovery_control c ON c.generation=r.generation WHERE c.singleton AND c.accepted_restore_key=$1`,[acceptanceKey]);
  if(!row?.resolution || !inspect)return refuse();
  const value=resolution.parse(row.resolution);
  if(value.acceptanceKey!==acceptanceKey || canonicalDigest(await reviewedJobs(pool,acceptanceKey,value,inspect))!==canonicalDigest(value.stoppedJobIds))return refuse();
  return {kind:"resolved" as const,inventoryDigest:value.inventoryDigest,resolution:value};
}

export async function settleRecoveryGitHubResolution(db:PoolClient,acceptanceKey:string,value:Awaited<ReturnType<typeof requireResolvedRecoveryGitHub>>) {
  const inventory=await currentRecoveryGitHubInventory(db,acceptanceKey);
  if(canonicalDigest(inventory)!==value.inventoryDigest)return refuse();
  if(value.kind==="matched")return;
  const {rows:[row]}=await db.query("SELECT github_resolutions->-1 AS resolution FROM birbcrew_ts.recovery_runs WHERE generation=(SELECT generation FROM birbcrew_ts.recovery_control WHERE singleton)");
  if(!row?.resolution || canonicalDigest(row.resolution)!==canonicalDigest(value.resolution))return refuse();
  // Called before clearing the SQL hold. Reservation writes require the operator
  // and become visible atomically with the activation and job state events.
  await db.query(`INSERT INTO birbcrew_ts.recovery_reserved_jobs(job_id,generation,acceptance_key,inventory_digest)
    SELECT unnest($1::uuid[]),generation,$2,$3 FROM birbcrew_ts.recovery_control WHERE singleton
    ON CONFLICT(job_id) DO NOTHING`,[value.resolution.stoppedJobIds,acceptanceKey,value.inventoryDigest]);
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
