import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { JobWatchReconciler } from "../../src/service/job-watch-reconciliation.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { codingJson } from "../../src/service/coding-json.ts";
import { jobWatchRegistration } from "../../src/service/job-watch-contract.ts";
import { watchFixture } from "./job-watch-fixture.ts";

test("unavailable workflow wakes do not starve watches beyond the first page",async t=>{
  const f=await watchFixture(t),seen=new Set<string>();
  const {rows:[job]}=await f.pool.query<{memberId:string}>('SELECT member_id AS "memberId" FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[f.key.jobId]);
  await f.store.transaction(db=>f.jobs.wake(db,f.key.ownerId,f.key.jobId));
  for(let index=0;index<64;index++){
    const jobId=randomUUID(),watchId=randomUUID();
    await f.auth.within(f.actor.header,(db,device)=>f.jobs.create(db,device,job.memberId,{jobId,commandId:randomUUID(),title:"Fair wake",text:"Wait for PR feedback"}));
    // Controlled historical publication references qualify wake scheduling only;
    // these rows cannot pass Root's acknowledged-publication first-start gate.
    const registration=jobWatchRegistration.parse({...f.registration,jobId,binding:{...f.registration.binding,jobId,head:`codex/crew-${jobId}`},
      publication:{...f.registration.publication,producer:{...f.registration.publication.producer,jobId}}});
    await f.store.transaction(async db=>{
      await db.query(`INSERT INTO birbcrew_ts.job_watches(owner_id,job_id,watch_id,binding_revision,registration,registration_digest)
        VALUES($1,$2,$3,1,$4,$5)`,[f.key.ownerId,jobId,watchId,codingJson.stringify(registration),canonicalDigest(registration)]);
      await f.jobs.wake(db,f.key.ownerId,jobId);
    });
  }
  const reconciler=new JobWatchReconciler(f.store,async row=>{seen.add(row.watchId);throw new Error("Owned workflow service is unavailable");});
  assert.equal((await reconciler.flush()).unavailable,64);assert.equal(seen.size,64);
  assert.equal((await reconciler.flush()).unavailable,64);assert.equal(seen.size,65);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_watch_wakeups")).rows[0].n,65);
});
