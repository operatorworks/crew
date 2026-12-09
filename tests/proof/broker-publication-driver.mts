import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { chmod, chown, mkdir, readFile, readdir, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";
import { brokerCoverage } from "../../src/service/job-broker-api-contract.ts";
import { publicationRootCommand, publicationProofEndpoint,publicationRootConfiguration } from "./broker-publication-proof-contract.ts";

const endpoint=publicationProofEndpoint;
const response=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("command"),id:z.uuid(),command:publicationRootCommand}),
  z.strictObject({kind:z.enum(["done","failed"]),message:z.string()}),
]);
const reply=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("result"),id:z.uuid(),result:z.unknown()}),
  z.strictObject({kind:z.literal("failed"),id:z.uuid(),message:z.string().max(2048)}),
]);

export async function qualifyPublicationAuthority(input:{endpoint:z.infer<typeof endpoint>;workspaces:z.infer<typeof workspaceClientConfiguration>}) {
  assert.equal(process.getuid?.(),0);
  const prefix="/opt/crew-candidate-allocator",id=randomUUID(),base=`/var/lib/crew-publication-${id}`,
    cgroupRoot=`/sys/fs/cgroup/crew-publication-${id}`;
  const selected=endpoint.parse(input.endpoint),counts=new Map<string,number>();
  let child:ReturnType<typeof spawn>|null=null,finished:Promise<unknown[]>|null=null;
  let replies:AsyncIterableIterator<string>|null=null,stderr="",shutdown=false;
  let mounted=false;
  const config=join(base,"configuration.json");
  function startManager() {
    const next=spawn(prefix+"/bin/job-broker-service-launch",[join(base,"state"),prefix+"/bin/node",
      prefix+"/tests/proof/broker-publication-root-guest.mts",config],{env:{},stdio:["pipe","pipe","pipe"]});
    const nextFinished:Promise<unknown[]>=once(next,"close"),output=next.stdout;assert.ok(output);
    const nextReplies=createInterface({input:output})[Symbol.asyncIterator]();next.stdin?.on("error",()=>{});
    next.stderr?.on("data",chunk=>{stderr+=chunk.toString();assert.ok(stderr.length<=65536);});
    return {child:next,finished:nextFinished,replies:nextReplies};
  }
  async function exchange(body:unknown) {
    const result=await fetch(selected.endpoint,{method:"POST",headers:{authorization:`Bearer ${selected.token}`,"Content-Type":"application/json"},
      body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});
    assert.equal(result.status,200);return result.json();
  }
  try {
    for(const path of ["/","/opt",prefix,join(prefix,"bin"),join(prefix,"tests"),join(prefix,"tests/proof"),"/var","/var/lib","/run","/etc"]) {
      await chown(path,0,0);await chmod(path,0o755);
    }
    await chown("/etc/resolv.conf",0,0);await chmod("/etc/resolv.conf",0o644);
    await mkdir(base,{mode:0o700});await mkdir(join(base,"state"),{mode:0o700});
    execFileSync("/bin/mount",["-t","cgroup2","none","/sys/fs/cgroup"],{env:{},timeout:10000});mounted=true;
    await writeFile("/sys/fs/cgroup/cgroup.subtree_control","+cpu +memory +pids");
    await mkdir(cgroupRoot,{mode:0o700});await writeFile(join(cgroupRoot,"cgroup.subtree_control"),"+cpu +memory +pids");
    for(;;) {
      const message=response.parse(await exchange({kind:"next"}));
      if(message.kind!=="command") {assert.equal(message.kind,"done",message.message+"\n"+stderr);break;}
      const {command}=message;counts.set(command.kind,(counts.get(command.kind)??0)+1);
      process.stderr.write(JSON.stringify({event:"owned_publication_command",kind:command.kind,ordinal:counts.get(command.kind)})+"\n");
      if(command.kind==="initialize") {
        assert.equal(child,null);
        await writeFile(config,JSON.stringify(publicationRootConfiguration.parse({mode:"initialize",jobId:command.scope.jobId,directory:join(base,"state"),identity:{...command.epoch,policyDigest:"e".repeat(64)},
          databaseUrl:command.databaseUrl,workspaces:input.workspaces,cgroupRoot,launcher:prefix+"/bin/job-broker-launch",
          node:prefix+"/bin/node",worker:prefix+"/tests/proof/broker-publication-hold-worker.mjs"})),{mode:0o600});
        await chmod(config,0o600);
        ({child,finished,replies}=startManager());
      }
      if(command.kind==="restart") {
        const previous:ReturnType<typeof spawn>|null=child;assert.ok(previous && finished && replies);
        previous.kill("SIGKILL");await finished;assert.equal(previous.signalCode,"SIGKILL");await replies.return?.();
        const saved=publicationRootConfiguration.parse(JSON.parse(await readFile(config,"utf8")));
        await writeFile(config,JSON.stringify({...saved,mode:"open"}),{mode:0o600});({child,finished,replies}=startManager());
        assert.ok(child.stdin && replies);
        const probeId=randomUUID(),readyTimeout=new AbortController();child.stdin.write(JSON.stringify({id:probeId,command:{kind:"inventory"}})+"\n");
        try {
          const ready=await Promise.race([replies.next(),delay(120000,undefined,{signal:readyTimeout.signal}).then(()=>{throw new Error("Reopened Root readiness deadline");})]);
          assert.equal(ready.done,false,stderr);const result=reply.parse(JSON.parse(z.string().parse(ready.value)));
          assert.equal(result.id,probeId);assert.equal(result.kind,"result",stderr);if(result.kind!=="result")assert.fail();
          const coverage=brokerCoverage.parse(result.result);
          assert.deepEqual({installationId:coverage.registry.installationId,instanceId:coverage.registry.instanceId,policyDigest:coverage.registry.policyDigest},saved.identity);
          assert.deepEqual(coverage.registry.jobs.map(job=>job.jobId),[saved.jobId]);
        } finally {readyTimeout.abort();}
        await exchange({kind:"result",id:message.id,result:{previousPid:previous.pid,previousManagerReaped:true,reopenedSameJournal:true}});continue;
      }
      assert.ok(child?.stdin && replies);
      child.stdin.write(JSON.stringify({id:message.id,command})+"\n");
      const timeout=new AbortController();
      try {
        const next:IteratorResult<string>=await Promise.race([replies.next(),delay(120000,undefined,{signal:timeout.signal}).then(()=>{throw new Error("owned Root reply deadline");})]);
        if(next.done) {await exchange({kind:"failed",id:message.id,message:stderr.slice(-2048)||"Owned Root process exited before its reply"});continue;}
        const result=reply.parse(JSON.parse(z.string().parse(next.value)));assert.equal(result.id,message.id);
        await exchange(result);
        if(command.kind==="shutdown") {shutdown=true;await finished;assert.equal(child.exitCode,0,stderr);}
      } finally {timeout.abort();}
    }
    assert.equal(shutdown,true);
    if(selected.scenario==="stop") {
      assert.equal(counts.get("launch"),1);assert.equal(counts.get("adopt"),1);assert.equal(counts.get("seal"),2);assert.equal(counts.get("grant"),2);
      return {actualRootProcessClosure:true,actualIndependentSqlGates:1,stopCanceledChild:true,rootSealedAssignedGeneration:true,
        unstartedChildNeverLaunched:true,originalUnknownPreserved:true,controlledPublicationProducer:true,ownedProducerManagerReaped:true};
    }
    assert.equal(counts.get("launch"),3);assert.equal(counts.get("adopt"),4);assert.equal(counts.get("seal"),4);
    assert.equal(counts.get("grant"),selected.scenario==="controller" ? 3 : 4);assert.equal(counts.get("closed"),3);assert.equal(counts.get("adopt_model"),2);
    if(selected.scenario==="cold") {
      assert.equal(counts.get("archive_leaf"),1);assert.equal(counts.get("archive_ancestor"),2);
      assert.equal(counts.get("begin_archive_ancestor"),1);assert.equal(counts.get("resume_archive_ancestor"),1);assert.equal(counts.get("restart"),1);
    }
    return {actualRootProcessClosure:true,actualIndependentSqlGates:3,twoAppliedOwnerConsents:true,grantReplayReadOnly:true,
      actualNamedAdoptions:2,unknownAncestorsRemainUnknown:true,closedChainRequiresFullSuccessfulLeafAck:true,
      ordinaryAdoptionBeforeAckRefused:true,ordinaryModelAdoptionAfterFullAck:true,pauseAndInterruptPreservedConsent:true,
      freshWorkflowApprovals:selected.scenario==="workflow",
      controlledPublicationProducer:true,ownedProducerManagerReaped:true};
  } finally {
    child?.kill("SIGKILL");if(finished)await finished;
    for(const name of await readdir(cgroupRoot).catch(error=>{if(error.code==="ENOENT")return [];throw error;}))if(name.startsWith("crew-attempt-")) {
      const path=join(cgroupRoot,name);await writeFile(join(path,"cgroup.kill"),"1");
      for(let count=0;count<100 && (await readFile(join(path,"cgroup.procs"),"utf8")).trim();count++)await delay(10);
      assert.equal((await readFile(join(path,"cgroup.procs"),"utf8")).trim(),"");await rmdir(path);
    }
    await rmdir(cgroupRoot).catch(error=>{if(error.code!=="ENOENT")throw error;});
    if(mounted)execFileSync("/bin/umount",["/sys/fs/cgroup"],{env:{},timeout:10000});
  }
}
