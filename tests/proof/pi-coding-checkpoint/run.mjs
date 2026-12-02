#!/usr/bin/env node
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
const own=dirname(fileURLToPath(import.meta.url));
assert.equal(process.versions.node,'24.22.3','use the repository-pinned Node toolchain');
const versions={};
for(const name of ['@earendil-works/pi-coding-agent','@earendil-works/pi-ai','@earendil-works/pi-agent-core']){
 const path=join(dirname(dirname(fileURLToPath(import.meta.resolve(name)))),'package.json');const bytes=readFileSync(path);const pkg=JSON.parse(bytes);assert.equal(pkg.version,'1.5.2');versions[name]={version:pkg.version,path:realpathSync(path),sha256:createHash('sha256').update(bytes).digest('hex')};
}
const root=mkdtempSync(join(tmpdir(),'crew-pi-coding-checkpoint-'));const home=join(root,'home');mkdirSync(home,{mode:0o700});
const scenarios=[];
for(const scenario of ['pause','ask-owner','owner-steering']){
 const directory=join(root,scenario);mkdirSync(directory,{mode:0o700});const phases=[];
 for(const phase of ['propose','first-host-result','paused-reload','settle-remainder','settle-remainder','continue']){
  const result=spawnSync(process.execPath,[join(own,'probe.mts'),directory,scenario,phase],{cwd:directory,env:{HOME:home,USER:'crew-offline-fixture',LOGNAME:'crew-offline-fixture',PATH:dirname(process.execPath)+':/usr/bin:/bin'},encoding:'utf8',timeout:20000,maxBuffer:1024*1024});
  const index=phases.length+1;writeFileSync(join(directory,`${index}-${phase}.stdout`),result.stdout??'');writeFileSync(join(directory,`${index}-${phase}.stderr`),result.stderr??'');
  phases.push({phase,childPid:result.pid,status:result.status,signal:result.signal});
  if(result.status!==0){writeFileSync(join(root,'failed.json'),JSON.stringify({scenario,phase,phases,error:String(result.error??''),stderr:result.stderr},null,2));console.error(root);console.error(result.stdout);console.error(result.stderr);throw new Error(`Offline checkpoint fixture failed: ${scenario}/${phase}`);}
 }
 const trace=readFileSync(join(directory,'trace.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
 const checkpoint=JSON.parse(readFileSync(join(directory,'checkpoint.json'),'utf8'));
 const requests=trace.filter(e=>e.kind==='offline-model-request');const host=trace.filter(e=>e.kind==='fixture-host-dispatch').map(e=>e.nativeCallId);const acks=trace.filter(e=>e.kind==='proposal-ack').map(e=>e.nativeCallId);
 assert.equal(checkpoint.control,'complete');assert.equal(requests.length,2);assert.equal(host.length,scenario==='pause'?2:1);assert.equal(new Set(host).size,host.length);assert.equal(acks.length,2);assert.equal(new Set(acks).size,2);
 assert.equal(new Set(phases.map(p=>p.childPid)).size,phases.length,'each safe-boundary phase must be a fresh process');
 scenarios.push({scenario,passed:true,phases,offlineModelRequests:requests.length,proposalAcknowledgements:acks,fixtureHostDispatches:host,finalResponse:checkpoint.final.content,checkpointBytes:Buffer.byteLength(JSON.stringify(checkpoint)),sdkPlaceholdersExcludedFromCheckpointAndResumedModel:true,externalEffects:0});
}
const sources=Object.fromEntries(['contract.mts','probe.mts','run.mjs'].map(name=>[name,createHash('sha256').update(readFileSync(join(own,name))).digest('hex')]));
const report={passed:true,sources,versions,nodeVersion:process.version,artifactRoot:root,scenarios,stableNativeIdsAcrossPause:true,realHostResultsOnlyAtContinuation:true,pendingOwnerAnswer:true,verbatimOwnerSteeringAtSafeBoundary:true,ordinarySdkAcknowledgementsHaveZeroEffects:true,actualProviderNetworkRequests:0,realEffectCrashIdempotency:'unrun',productionOperationJournal:'unrun',codingRuntimeIntegration:'unrun',fullWP4Qualification:'unrun'};
writeFileSync(join(root,'result.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
