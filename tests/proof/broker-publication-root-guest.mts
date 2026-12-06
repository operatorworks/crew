import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { readFile, readdir, rmdir,writeFile,chown } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { BrokerState } from "../../src/service/job-broker-state.ts";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { BrokerSources } from "../../src/service/job-broker-sources.ts";
import { BrokerSupervision } from "../../src/service/job-broker.ts";
import { BrokerSettlement } from "../../src/service/job-broker-settlement.ts";
import { BrokerLaunchSeals } from "../../src/service/job-broker-launch-fence.ts";
import { BrokerRemovalSession } from "../../src/service/job-broker-removal.ts";
import { brokerOriginalRemovalPlan,brokerOriginalRemovalCertificate } from "../../src/service/job-broker-original-removal-contract.ts";
import { BrokerPublicationScopes } from "../../src/service/job-broker-publication-scopes.ts";
import { JobPhysicalStarts } from "../../src/service/job-physical-start.ts";
import { JobWorkspaces, workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";
import { brokerIntent, brokerTarget, brokerRegistryIdentity, brokerWorkspacePreparation,brokerRetirement,brokerPublicationAncestor,brokerGcTerminalAttempt } from "../../src/service/job-broker-contract.ts";
import { githubCompactPullFor, githubCompactCommentFor, githubPublicationBody } from "../../src/service/job-github-contract.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { brokerLaunchReceipt } from "../../src/service/job-broker-launch-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { publicationRootCommand,publicationRootConfiguration } from "./broker-publication-proof-contract.ts";

assert.equal(process.getuid?.(),0);assert.equal(process.argv[2],"--config");
const configuration=publicationRootConfiguration.parse(JSON.parse(await readFile(process.argv[3],"utf8")));
const state=await BrokerState.openRoot({mode:configuration.mode,configuration:{...configuration.identity,directory:configuration.directory,
  lockDescriptor:Number(process.env.CREW_BROKER_STATE_FD)}});
const processes=await BrokerProcesses.open({cgroupRoot:configuration.cgroupRoot,credentialUid:2000}),sources=new BrokerSources();
const supervision=new BrokerSupervision({state,processes}),settlement=new BrokerSettlement({state,processes});
const pool=new Pool({connectionString:configuration.databaseUrl}),starts=new JobPhysicalStarts(pool),workspaces=new JobWorkspaces(configuration.workspaces);
const coverage=async()=>brokerCoverage.parse({...await supervision.inventory(),preparations:[],artifactReads:[],inflight:[]});
const scopes=new BrokerPublicationScopes({state,processes,sources,starts,coverage,
  verifyOriginal:async target=>(await settlement.verify({target,purpose:"control"})).attempt,
  verifyPublicationOriginal:async target=>(await settlement.verify({target,purpose:"publication"})).attempt});
let initializedJob:string|null=configuration.mode==="open" ? configuration.jobId : null,closed=false;
if(initializedJob)assert.deepEqual((await state.snapshot()).jobs.map(job=>job.jobId),[initializedJob]);

async function workspace(jobId:string,generation:number,adoptionId:string) {
  const lease=await workspaces.allocateBroker(jobId);
  return brokerWorkspacePreparation.parse({version:1,jobId,generation,adoptionId,identity:configuration.identity,
    workspaceLeaseDigest:canonicalDigest(lease),preparedAt:new Date().toISOString()});
}

function controlledPublicationFacts(prepared:z.infer<typeof brokerIntent>["prepared"]) {
  if(prepared.version===3) {
    const target=prepared.recipe.plan.target,ref=`refs/heads/codex/crew-${prepared.source.commit.producer.jobId}`;
    return brokerWorkerFacts.parse({kind:"push",target,ref,readback:{kind:"verified",target,ref}});
  }
  assert.equal(prepared.version,4);if(prepared.version!==4)assert.fail();
  const recipe=prepared.recipe;assert.ok(recipe.kind==="publication_draft" || recipe.kind==="publication_reply");
  if(recipe.kind!=="publication_draft" && recipe.kind!=="publication_reply")assert.fail();
  const {plan}=recipe,name=`${plan.repository.owner}/${plan.repository.name}`,now=new Date().toISOString(),
    user={id:plan.principalId,login:"fixture-principal"},repository={id:plan.repositoryId,full_name:name},body=githubPublicationBody(plan);
  if(recipe.kind==="publication_draft")return brokerWorkerFacts.parse({kind:recipe.kind,pull:githubCompactPullFor({
    id:4321,number:17,node_id:"PR_owned_root",state:"open",draft:true,title:recipe.plan.title,body,user,
    head:{ref:plan.head,sha:plan.target.hex,repo:repository},base:{ref:plan.base,sha:plan.baseCommit.hex,repo:repository},
    html_url:`https://github.com/${name}/pull/17`,created_at:now,updated_at:now,merged_at:null,
  })});
  return brokerWorkerFacts.parse({kind:recipe.kind,comment:githubCompactCommentFor({id:701,node_id:"IC_owned_root",body,user,
    issue_url:`https://api.github.com/repos/${name}/issues/${recipe.plan.number}`,
    html_url:`https://github.com/${name}/pull/${recipe.plan.number}#issuecomment-701`,created_at:now,updated_at:now,
  })});
}

async function archivePhysical(input:{attempt:z.infer<typeof brokerGcTerminalAttempt>;authority:z.infer<typeof brokerOriginalRemovalPlan>["authority"];
  begin(plan:z.infer<typeof brokerOriginalRemovalPlan>):Promise<unknown>;fault:"none"|"partial"|"lost_reply"}) {
  const {attempt}=input,target=brokerTarget.strip().parse(attempt),lease=await workspaces.inspectBroker(target.jobId);
  const unpublished=join(lease.root,"work","publication-preserved-work"),unpublishedBytes="Owned unpublished work survives retirement.\n";
  await writeFile(unpublished,unpublishedBytes);await chown(unpublished,lease.credentialUid,lease.credentialGid);
  assert.equal(attempt.reads?.length??0,0,"This actual publisher fixture creates no Root readers");
  const prepared=await BrokerRemovalSession.prepareOriginal({cgroupRoot:configuration.cgroupRoot,processes,lease,attempt,authority:input.authority});
  try {
    if(input.authority.kind==="closed_publication_chain") {
      const before=await state.privateSnapshot(),{evidenceDigest:_,...body}=prepared.plan;
      const changed={...body,authority:{...input.authority,acknowledgmentDigest:input.authority.acknowledgmentDigest==="0".repeat(64) ? "1".repeat(64) : "0".repeat(64)}};
      await assert.rejects(input.begin(brokerOriginalRemovalPlan.parse({...changed,evidenceDigest:canonicalDigest(changed)})));
      assert.deepEqual(await state.privateSnapshot(),before,"Caller-supplied retirement facts cannot replace the verified SQL acknowledgment");
    }
    await input.begin(prepared.plan);
    if(input.fault==="partial")await rmdir(join(lease.root,"home",attempt.attemptId));
    else {await prepared.session.remove({plan:prepared.plan,processes});await prepared.session.assertAbsent();}
  } finally {await prepared.session.close();}
  if(input.fault!=="none") {
    const verified=await scopes.verifyDischargeResume(target),plan=await state.resumePublicationOriginalRemoval(verified);
    assert.deepEqual(plan,prepared.plan,"Resume must use the exact durable intent after every original pin has closed");
    const resumed=await BrokerRemovalSession.resume({cgroupRoot:configuration.cgroupRoot,plan});
    try {await resumed.remove({plan,processes});await resumed.assertAbsent();}
    finally {await resumed.close();}
  }
  return publishRemovedOriginal(attempt,prepared.plan);
}

async function publishRemovedOriginal(attempt:z.infer<typeof brokerGcTerminalAttempt>,plan:z.infer<typeof brokerOriginalRemovalPlan>) {
  const target=brokerTarget.strip().parse(attempt),unpublished=join(plan.lease.root,"work","publication-preserved-work");
  const body={version:1,plan,absent:{scope:true,home:true,tmp:true,output:true}};
  const certificate=brokerOriginalRemovalCertificate.parse({...body,evidenceDigest:canonicalDigest(body)});
  await processes.proveOriginalRemoval(certificate);await state.finishOriginalRemoval({target,certificate});
  const receipt=await state.publishOriginal({target,neverLaunched:[]});assert.deepEqual(receipt.attempt,attempt);
  assert.equal(await readFile(unpublished,"utf8"),"Owned unpublished work survives retirement.\n");
  return receipt;
}

/** Controlled publication producer; no Git or GitHub operation is performed.
 * Every handle, SQL gate, process exit and death receipt is actual. */
async function launch(intent:z.infer<typeof publicationRootCommand> & {kind:"launch"}) {
  const value=intent.intent,target=brokerTarget.strip().parse(value);assert.equal(target.jobId,initializedJob);
  const records=await pool.query(`SELECT generation::float8 AS generation,adoption_id AS "adoptionId"
    FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 AND generation<=$3 ORDER BY generation`,
    [target.ownerId,target.jobId,target.generation]);
  const rows=z.array(z.strictObject({generation:z.int().positive(),adoptionId:z.uuid()})).parse(records.rows);
  for(const row of rows) {
    const current=(await state.snapshot()).jobs.find(job=>job.jobId===target.jobId);
    if((current?.generation??0)>=row.generation)continue;
    if(current)await supervision.quiesce({jobId:target.jobId,generation:current.generation});
    await state.adopt({jobId:target.jobId,previousGeneration:row.generation-1,adoptionId:row.adoptionId});
  }
  const lease=await workspaces.inspectBroker(target.jobId),nonce=randomBytes(32).toString("hex");
  assert.equal(value.prepared.workspaceLeaseDigest,canonicalDigest(lease));
  const fence=new BrokerLaunchSeals().fence({target:{kind:"original",target},signal:new AbortController().signal});
  assert.equal((await state.reserve(value,fence)).fresh,true);
  const child=spawn(configuration.launcher,[configuration.cgroupRoot,target.attemptId,"2000","2000",configuration.node,
    configuration.worker,nonce,lease.root,String(lease.projectId),lease.rootInode,"mutation",String(process.pid)],
    {env:{},stdio:["pipe","pipe","pipe"]});
  const finished=once(child,"close"),lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let stderr="";child.stderr.on("data",chunk=>{stderr+=chunk.toString();assert.ok(stderr.length<=16384);});
  child.stdin.on("error",()=>{});
  async function line() {
    const timeout=new AbortController();
    try {
      const next=await Promise.race([lines.next(),delay(10000,undefined,{signal:timeout.signal}).then(()=>{throw new Error("owned publication worker deadline");})]);
      assert.equal(next.done,false,stderr);return z.string().parse(next.value);
    } finally {timeout.abort();}
  }
  try {
    const ready=brokerLaunchReceipt.parse(JSON.parse(await line()));assert.equal(ready.pid,child.pid);
    const handle=await processes.observeReady(ready,{lease,mode:"mutation"});
    await state.retainHandle(target,handle);
    const decision=await starts.claim({...target,installationId:configuration.identity.installationId,instanceId:configuration.identity.instanceId,nonce});
    assert.equal(decision.kind,"claimed");
    await state.spendGate(target,decision);await state.openGate(target,child.stdin);
    child.stdin.end(JSON.stringify({outcome:intent.outcome})+"\n");assert.equal(await line(),"started");
    if(intent.outcome==="unknown") {
      await state.markUncertain(target,"result_unproven");
      const death=await processes.terminate(handle);await finished;
      const signal=child.signalCode && constants.signals[child.signalCode];
      await state.recordExit(target,signal ? {kind:"signal",signal} : {kind:"exit",code:child.exitCode});
      await state.recordDeath(target,death);
    } else {
      assert.equal(await line(),"completed");await finished;assert.equal(child.exitCode,0,stderr);
      const death=await processes.proveDeath(handle);await state.recordExit(target,{kind:"exit",code:0});
      const facts=controlledPublicationFacts(value.prepared);
      await state.complete(target,{result:brokerWorkerResult(facts),exit:{kind:"exit",code:0},death,
        outputDigest:createHash("sha256").update("started\ncompleted\n").digest("hex"),
        worker:{version:1,recipeDigest:canonicalDigest(value.prepared.recipe),factsDigest:canonicalDigest(facts),facts}});
    }
    return state.status(target);
  } finally {
    child.stdin.destroy();child.kill("SIGKILL");await finished;await lines.return?.();
  }
}

async function shutdown() {
  if(closed)return;closed=true;
  try {
    for(const authority of (await state.snapshot()).jobs)await supervision.quiesce({jobId:authority.jobId,generation:authority.generation});
    assert.equal(sources.snapshot().entries.length,0);
  } finally {await pool.end();await processes.close();}
  for(const name of await readdir(configuration.cgroupRoot))if(name.startsWith("crew-attempt-")) {
    const path=join(configuration.cgroupRoot,name);assert.equal((await readFile(join(path,"cgroup.procs"),"utf8")).trim(),"");await rmdir(path);
  }
  await rmdir(configuration.cgroupRoot);
}

const input=createInterface({input:process.stdin});
try {
  for await(const text of input) {
    const envelope=z.strictObject({id:z.uuid(),command:publicationRootCommand}).parse(JSON.parse(text));
    try {
      const command=envelope.command;let result:unknown;
      switch(command.kind) {
        case "restart":throw new Error("Only the owned parent may restart its manager");
        case "inventory":result=await coverage();break;
        case "workspace": {
          const authority=(await state.snapshot()).jobs.find(job=>job.jobId===command.scope.jobId);assert.ok(authority);
          assert.equal(authority.phase,"active");assert.equal(authority.generation,command.scope.generation);assert.equal(authority.adoptionId,command.scope.adoptionId);
          result=await workspace(command.scope.jobId,command.scope.generation,command.scope.adoptionId);break;
        }
        case "status":result=await state.status(command.target);break;
        case "archive_leaf": {
          const inspection=await starts.inspectOriginalRetirement(command.target);assert.equal(inspection.kind,"acknowledged");
          if(inspection.kind!=="acknowledged")assert.fail();
          const attempt=brokerRetirement.parse(await state.status(command.target)),authority={kind:"acknowledged" as const,
            completionDigest:canonicalDigest(inspection.completion),acknowledgmentDigest:canonicalDigest(inspection.acknowledgment)};
          result=await archivePhysical({attempt,authority,fault:"none",begin:plan=>state.beginOriginalRemoval({target:command.target,inspection,plan})});break;
        }
        case "archive_ancestor": {
          const verified=await scopes.verifyDischarge(command.target),attempt=brokerPublicationAncestor.parse(await state.publicationOriginal(command.target));
          const receipt=await archivePhysical({attempt,authority:verified.proof.authority,fault:command.fault,begin:plan=>state.beginPublicationOriginalRemoval(verified,plan)});
          assert.equal(receipt.version,2);assert.equal(receipt.attempt.phase.kind,"uncertain");
          await assert.rejects(state.acknowledge(command.target,"0".repeat(64)));
          result=receipt;break;
        }
        case "begin_archive_ancestor": {
          const verified=await scopes.verifyDischarge(command.target),attempt=brokerPublicationAncestor.parse(await state.publicationOriginal(command.target)),
            lease=await workspaces.inspectBroker(command.target.jobId),prepared=await BrokerRemovalSession.prepareOriginal({
              cgroupRoot:configuration.cgroupRoot,processes,lease,attempt,authority:verified.proof.authority});
          try {await state.beginPublicationOriginalRemoval(verified,prepared.plan);await rmdir(join(lease.root,"home",attempt.attemptId));}
          finally {await prepared.session.close();}
          result={target:command.target,planDigest:canonicalDigest(prepared.plan),partialRemoval:true};break;
        }
        case "resume_archive_ancestor": {
          const verified=await scopes.verifyDischargeResume(command.target),plan=await state.resumePublicationOriginalRemoval(verified),
            attempt=brokerPublicationAncestor.parse(await state.publicationOriginal(command.target)),
            resumed=await BrokerRemovalSession.resume({cgroupRoot:configuration.cgroupRoot,plan});
          try {await resumed.remove({plan,processes});await resumed.assertAbsent();}finally {await resumed.close();}
          result=await publishRemovedOriginal(attempt,plan);break;
        }
        case "initialize":
          assert.equal(initializedJob,null);assert.equal(command.databaseUrl,configuration.databaseUrl);
          assert.deepEqual(command.epoch,{installationId:configuration.identity.installationId,instanceId:configuration.identity.instanceId});
          initializedJob=command.scope.jobId;
          await state.adopt({jobId:initializedJob,previousGeneration:0,adoptionId:command.adoptionId});
          result=await workspace(initializedJob,command.scope.generation,command.adoptionId);break;
        case "launch":result=await launch(command);break;
        case "quiesce":await supervision.quiesce(command.scope);result=await coverage();break;
        case "seal": {
          const current=(await state.snapshot()).jobs.find(job=>job.jobId===command.scope.jobId);assert.ok(current);
          if(current.generation===command.scope.generation-1) {
            const proof=await scopes.verifyControl(command.scope,previous=>supervision.quiesce(previous));
            await state.sealPendingPublication(proof);
          } else {
            assert.equal(current.generation,command.scope.generation);assert.equal(current.phase,"quiesced");
            await supervision.quiesce(command.scope);
          }
          result=await coverage();break;
        }
        case "scope":result=await scopes.inspect(command.target);break;
        case "grant":result=await scopes.grant(command.request);break;
        case "adopt": {
          const proof=await scopes.verifyAdoption(command.adoption);const generation=await state.adoptVerifiedPublication(proof);
          result=await workspace(command.adoption.jobId,generation,command.adoption.adoptionId);break;
        }
        case "adopt_model": {
          const proof=await scopes.verifyAdoption(command.adoption);const generation=await state.adoptVerifiedPublication(proof);
          assert.equal((await state.snapshot()).jobs.find(job=>job.jobId===command.adoption.jobId)?.publicationOwner,undefined);
          result=await workspace(command.adoption.jobId,generation,command.adoption.adoptionId);break;
        }
        case "acknowledge":result=await state.acknowledge(command.target,command.resultDigest);break;
        case "closed":result=await scopes.verifyClosed(command.target);break;
        case "shutdown":await shutdown();result={closed:true,ownedScopesReaped:true};break;
        default:{const exhaustive:never=command;throw new Error(String(exhaustive));}
      }
      process.stdout.write(JSON.stringify({kind:"result",id:envelope.id,result})+"\n");
      if(closed)break;
    } catch(error) {
      const message=error instanceof Error ? error.message.slice(0,2048) : "owned Root command failed";
      process.stderr.write(JSON.stringify({event:"owned_publication_root_failed",kind:envelope.command.kind,message,
        stack:error instanceof Error ? error.stack?.slice(0,8192) : null})+"\n");
      process.stdout.write(JSON.stringify({kind:"failed",id:envelope.id,message})+"\n");
    }
    if(closed)break;
  }
} finally {input.close();await shutdown();}
