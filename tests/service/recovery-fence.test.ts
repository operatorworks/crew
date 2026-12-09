import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {FileRecoveryFence,fenceEpochLimit} from '../../src/service/recovery-fence.ts';

async function fixture(t:TestContext){
 const directory=await mkdtemp(join(tmpdir(),'crew-restore-fence-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const fence=new FileRecoveryFence(directory),installation=randomUUID(),source=randomUUID();
 await fence.initialize(installation,source);
 const bytes=async()=>Promise.all(['state.json','epoch.json'].map(name=>readFile(join(directory,name),'utf8')
  .catch((error:unknown)=>{if(error instanceof Error && 'code' in error && error.code==='ENOENT')return null;throw error;})));
 return {directory,fence,installation,source,bytes};
}

test('restore selects an older generation without rolling back authority epochs',async t=>{
 for(const phase of ['active','preparing','held','restored'] as const)await t.test(phase,async t=>{
  const f=await fixture(t),newer=randomUUID(),selected=randomUUID(),target=randomUUID();
  await f.fence.hold(f.installation,f.source,newer);
  if(phase!=='preparing')await f.fence.seal(f.installation,f.source,newer);
  if(phase==='active')await f.fence.activate(f.installation,f.source,newer);
  let source=f.source;
  if(phase==='restored'){
   source=randomUUID();await f.fence.transfer(f.installation,f.source,source,newer,17);
  }
  const expected=await f.fence.observeOwnership(f.installation);assert.equal(expected.phase,phase);
  await f.fence.selectRestoreGeneration({expected,generation:selected});
  assert.deepEqual(await f.fence.observeOwnership(f.installation),{...expected,generation:selected,phase:'held'});
  await assert.rejects(f.fence.verifyActivation(f.installation,source,newer));
  const epoch=await f.fence.transfer(f.installation,source,target,selected,expected.epoch+4);
  assert.equal(epoch,expected.epoch+4);
  assert.equal((await f.fence.observeOwnership(f.installation)).instance,target);
  await assert.rejects(f.fence.verifyOwner(f.installation,source));
 });
});

test('lost selection replies replay without another ownership move',async t=>{
 const f=await fixture(t),expected=await f.fence.observeOwnership(f.installation),generation=randomUUID();
 await f.fence.selectRestoreGeneration({expected,generation});const selected=await f.bytes();
 await f.fence.selectRestoreGeneration({expected,generation});assert.deepEqual(await f.bytes(),selected);
 assert.equal((await f.fence.observeOwnership(f.installation)).epoch,0);
});

test('an older restore cannot forget externally retained stopped job IDs',async t=>{
 const f=await fixture(t),generation=randomUUID(),target=randomUUID(),later=randomUUID(),older=randomUUID(),lost=randomUUID();
 await f.fence.hold(f.installation,f.source,generation);await f.fence.seal(f.installation,f.source,generation);
 await f.fence.transfer(f.installation,f.source,target,generation,1);
 assert.deepEqual(await f.fence.retainStoppedJobs(f.installation,target,generation,[lost]),[lost]);
 await f.fence.activate(f.installation,target,generation);
 const fence=new FileRecoveryFence(f.directory);
 await fence.selectRestoreGeneration({expected:await fence.observeOwnership(f.installation),generation:older});
 await fence.transfer(f.installation,target,later,older,2);
 await assert.rejects(fence.retainStoppedJobs(f.installation,target,generation,[randomUUID()]),/fenced/);
 assert.deepEqual(await fence.retainStoppedJobs(f.installation,later,older,[]),[lost]);
});

test('a stale selection cannot replace another hold or an ownership cycle',async t=>{
 const f=await fixture(t),generation=randomUUID();
 const beforeHold=await f.fence.observeOwnership(f.installation);
 await f.fence.hold(f.installation,f.source,generation);const preparing=await f.bytes();
 await assert.rejects(f.fence.selectRestoreGeneration({expected:beforeHold,generation:randomUUID()}),/observation changed/);
 assert.deepEqual(await f.bytes(),preparing);
 await f.fence.seal(f.installation,f.source,generation);await f.fence.activate(f.installation,f.source,generation);
 const beforeCycle=await f.fence.observeOwnership(f.installation),other=randomUUID();
 await f.fence.hold(f.installation,f.source,generation);await f.fence.seal(f.installation,f.source,generation);
 await f.fence.transfer(f.installation,f.source,other,generation,5);await f.fence.activate(f.installation,other,generation);
 await f.fence.hold(f.installation,other,generation);await f.fence.seal(f.installation,other,generation);
 await f.fence.transfer(f.installation,other,f.source,generation,9);await f.fence.activate(f.installation,f.source,generation);
 assert.deepEqual(await f.fence.observeOwnership(f.installation),{...beforeCycle,epoch:9});
 const cycled=await f.bytes();
 await assert.rejects(f.fence.selectRestoreGeneration({expected:beforeCycle,generation:randomUUID()}),/observation changed/);
 assert.deepEqual(await f.bytes(),cycled);
});

test('an interrupted older restore can retry only the source that actually transferred ownership',async t=>{
 const f=await fixture(t),selected=randomUUID(),firstTarget=randomUUID(),secondTarget=randomUUID();
 await f.fence.hold(f.installation,f.source,selected);
 await f.fence.seal(f.installation,f.source,selected);
 await f.fence.transfer(f.installation,f.source,firstTarget,selected,1);
 await f.fence.activate(f.installation,firstTarget,selected);
 await f.fence.selectRestoreGeneration({expected:await f.fence.observeOwnership(f.installation),generation:selected});
 assert.equal(await f.fence.transfer(f.installation,firstTarget,secondTarget,selected,2),2);
 const reopened=new FileRecoveryFence(f.directory);
 await assert.rejects(reopened.transfer(f.installation,f.source,secondTarget,selected,2),/source differs/);
 assert.equal(await reopened.transfer(f.installation,firstTarget,secondTarget,selected,2),2);
});

test('selection refuses missing authority and exhausted epochs without choosing a generation',async t=>{
 const f=await fixture(t),missing=new FileRecoveryFence(join(f.directory,'absent'));
 await assert.rejects(missing.observeOwnership(f.installation),/authority is missing/);
 await assert.rejects(readFile(join(missing.directory,'state.json')),{code:'ENOENT'});
 const generation=randomUUID(),target=randomUUID();
 await f.fence.hold(f.installation,f.source,generation);await f.fence.seal(f.installation,f.source,generation);
 await f.fence.transfer(f.installation,f.source,target,generation,fenceEpochLimit-1);
 await f.fence.activate(f.installation,target,generation);
 const expected=await f.fence.observeOwnership(f.installation),before=await f.bytes();
 await assert.rejects(f.fence.selectRestoreGeneration({expected,generation:randomUUID()}),/No recovery authority epoch remains/);
 assert.deepEqual(await f.bytes(),before);
});
