import assert from "node:assert/strict";
import { readFile,rmdir } from "node:fs/promises";
import { dirname,join } from "node:path";
import { Pool } from "pg";
import { z } from "zod";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import { BrokerState } from "../../src/service/job-broker-state.ts";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobWorkspaces } from "../../src/service/job-workspace-client.ts";
import { readJobBrokerConfiguration } from "../../src/service/job-broker-service.ts";
import { jobBrokerPolicyDigest } from "../../src/service/job-broker-configuration.ts";
import { launchBrokerNative,requireProtectedBrokerProgram } from "../../src/service/job-broker-native-launch.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import type { brokerActor } from "../../src/service/job-broker-process-contract.ts";
import { watchFaultChildInput } from "./broker-watch-proof-contract.ts";

// Owned Root fault writer. Its process is killed after the selected real journal
// transition; it never claims SQL start or opens the worker's input gate.
assert.equal(process.getuid?.(),0);assert.equal(process.argv[2],"--config");
const path=process.argv[3],config=await readJobBrokerConfiguration(path);
const fault=watchFaultChildInput.parse(JSON.parse(await readFile(join(dirname(path),"watch-fault-target.json"),"utf8")));
const identity={installationId:config.installationId,instanceId:config.instanceId,policyDigest:jobBrokerPolicyDigest(config)};
const state=await BrokerState.openRoot({mode:"open",configuration:{directory:config.directory,...identity,lockDescriptor:Number(process.env.CREW_BROKER_STATE_FD)}});
const pool=new Pool({connectionString:config.databaseUrl,max:1,connectionTimeoutMillis:10000,query_timeout:15000});
pool.on("error",()=>process.stderr.write('{"event":"owned.watch.fault_database_failed"}\n'));
const starts=new JobPhysicalStarts(pool),material=await starts.inspectWatchRead({target:fault.target,identity});
const journal=await state.openWatchJournal(await starts.inspectWatchFrontier(identity));
let actors:z.infer<typeof brokerActor>[]=[];
const phase=fault.kind==="cleanup"?"cleanup_recorded":fault.phase;
if(fault.kind==="cleanup"){
  assert.equal(material.state,"discarded");assert.equal(material.claim,null);
  const attempt=(await journal.snapshot()).slots.find(slot=>slot.attempt?.intent.target.readId===fault.target.readId)?.attempt;assert.ok(attempt);
  const processes=await BrokerProcesses.open({cgroupRoot:config.dispatch.cgroupRoot,credentialUid:config.dispatch.credentialUid});
  const prepared=await BrokerRemovalSession.prepareWatchUnclaimed({cgroupRoot:config.dispatch.cgroupRoot,processes,attempt,
    authority:{inspectionDigest:canonicalDigest(material),acknowledgmentDigest:material.observationDigest,claimDigest:null}});
  assert.ok(prepared.plan.pins.children.home);
  await journal.beginRemoval({target:fault.target,inspection:material,plan:prepared.plan});
  // This is an owned fault injection after durable unlink permission. Leave the
  // remaining views and scope for the restarted production cleanup session.
  await rmdir(join(prepared.plan.lease.root,"home",fault.target.readId));
}else{
  assert.equal(material.state,"reserved");assert.equal(material.startEligible,true);assert.equal(material.claim,null);
  const lease=await new JobWorkspaces(config.workspaces).allocateBroker(fault.target.jobId);
  assert.equal(lease.credentialUid,config.dispatch.credentialUid);assert.equal(lease.credentialGid,config.dispatch.credentialGid);
  const reserved=await journal.reserve({target:fault.target,registration:material.registration,lease,
    bootId:(await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim(),createdAt:new Date().toISOString()});
  assert.equal(reserved.kind,"reserved");if(reserved.kind!=="reserved")assert.fail();
  if(fault.phase!=="reserved"){
    await journal.begin(reserved.permit);
    if(fault.phase!=="launching_no_fork"){
      await requireProtectedBrokerProgram(config.dispatch.launcher,true);
      await requireProtectedBrokerProgram(config.dispatch.node,true);
      await requireProtectedBrokerProgram(config.dispatch.watchWorker,false);
      const task={cancellation:new AbortController(),child:null};
      const native=launchBrokerNative({task,attemptId:fault.target.readId,jobId:fault.target.jobId,configuration:config.dispatch,
        worker:config.dispatch.watchWorker,lease,mode:"read_only",recordExit:observed=>journal.recordExit(fault.target,observed)});
      const processes=await BrokerProcesses.open({cgroupRoot:config.dispatch.cgroupRoot,credentialUid:config.dispatch.credentialUid});
      const handle=await processes.observeReady(await native.ready,{lease,mode:"read_only"});
      actors=[handle.supervisor,handle.worker];
      if(fault.phase==="gated_unclaimed")await journal.retainHandle(fault.target,handle);
    }
  }
  const retained=(await journal.snapshot()).slots.find(slot=>slot.attempt?.intent.target.readId===fault.target.readId)?.attempt;
  assert.ok(retained);assert.equal(retained.phase.kind,fault.phase==="reserved"?"reserved":fault.phase==="gated_unclaimed"?"gated":"launching");
  assert.equal((await starts.inspectWatchRead({target:fault.target,identity})).claim,null);
}
process.stdout.write(JSON.stringify({phase,targetDigest:canonicalDigest(fault.target),actors})+"\n");
process.stderr.write('{"event":"owned.watch.fault_ready"}\n');
setTimeout(()=>process.exit(2),30000);
await new Promise<never>(()=>{});
