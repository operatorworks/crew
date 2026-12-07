import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {Ajv2020} from 'ajv/dist/2020.js';
import {z} from 'zod';
import {jobSnapshotSchema,jobEventSchema,jobArtifactSchema} from '../../packages/client/src/jobs.ts';
import {notificationInboxSchema} from '../../packages/client/src/notifications.ts';
import {canonical,canonicalDigest} from '../../src/service/canonical-json.ts';
const fixtures=z.strictObject({version:z.literal(1),ids:z.record(z.string(),z.string()),
 snapshots:z.array(z.strictObject({name:z.string(),value:jobSnapshotSchema})),events:z.array(jobEventSchema),
 commands:z.array(z.strictObject({name:z.string(),bodyCanonical:z.string(),payloadCanonical:z.string(),payloadDigest:z.string(),instructionDigest:z.string().optional()})),artifacts:z.array(jobArtifactSchema),notifications:notificationInboxSchema});

test('committed synthetic fixtures match both wire validators and exact command digests',async()=>{
 const value=fixtures.parse(JSON.parse(await readFile(new URL('../fixtures/jobs/native.json',import.meta.url),'utf8')));
 for(const command of value.commands){assert.equal(canonical(JSON.parse(command.bodyCanonical)),command.bodyCanonical);assert.equal(canonicalDigest(JSON.parse(command.payloadCanonical)),command.payloadDigest);}
 const mirrored=await readFile(new URL('../../apps/apple/CrewKit/Tests/CrewCoreTests/Fixtures/native.json',import.meta.url));
 assert.deepEqual(mirrored,await readFile(new URL('../fixtures/jobs/native.json',import.meta.url)));
 assert.equal(value.snapshots.length,19);
 const watchStream=await readFile(new URL('../fixtures/jobs/watch-status.sse',import.meta.url));
 assert.deepEqual(watchStream,await readFile(new URL('../../apps/apple/CrewKit/Tests/CrewCoreTests/Fixtures/watch-status.sse',import.meta.url)));
});

test('pinned-generator schema rewrites preserve nullable and recovery restrictions',async()=>{
 const original=JSON.parse(await readFile(new URL('../../packages/client/openapi.json',import.meta.url),'utf8'));
 const normalized=JSON.parse(execFileSync('python3',['tools/apple/normalize_openapi.py'],{cwd:new URL('../..',import.meta.url),input:JSON.stringify(original),maxBuffer:10*1024*1024,encoding:'utf8'}));
 const input=fixtures.parse(JSON.parse(await readFile(new URL('../fixtures/jobs/native.json',import.meta.url),'utf8')));
 for(const doc of [original,normalized]){
  const validate=new Ajv2020({strict:false,formats:{uuid:true,'date-time':true}}).compile({components:doc.components,$ref:'#/components/schemas/NotificationInbox'});
  assert.equal(validate(input.notifications),true,JSON.stringify(validate.errors));
  assert.equal(validate({...input.notifications,items:[{...input.notifications.items[0],kind:'unknown'}]}),false);
  const {next,...missingCursor}=input.notifications;assert.equal(next,null);assert.equal(validate(missingCursor),false);
 }
 const validators=[original,normalized].map(doc=>new Ajv2020({strict:false,formats:{uuid:true,'date-time':true,uri:true}}).compile({components:doc.components,$ref:'#/components/schemas/JobSnapshot'}));
 const artifactValidators=[original,normalized].map(doc=>new Ajv2020({strict:false,formats:{uuid:true}}).compile({components:doc.components,$ref:'#/components/schemas/JobArtifact'}));
 for(const validate of artifactValidators){
  for(const artifact of input.artifacts) assert.equal(validate(artifact),true,JSON.stringify(validate.errors));
  const scope=input.artifacts.find(artifact=>artifact.kind==='recovery_scope');assert.ok(scope);
  assert.equal(validate({...scope,treeDigest:'a'.repeat(64)}),false);
  assert.equal(validate({...scope,truncated:true}),false);
 }
 for(const validate of validators){
  for(const {value} of input.snapshots) assert.equal(validate(value),true,JSON.stringify(validate.errors));
  const watched=input.snapshots.find(item=>item.name==='watch-budget-wait')?.value;assert.ok(watched?.watch);
  assert.equal(validate({...watched,watch:{...watched.watch,readFailure:'unknown'}}),false);
  assert.equal(validate({...watched,watch:{...watched.watch,lastRepairOutcome:'unknown'}}),false);
  assert.equal(validate({...watched,watch:{...watched.watch,repair:{kind:'budget_wait',at:null}}}),false);
  const recovery=input.snapshots.find(item=>item.name==='recovery')?.value;assert.ok(recovery);
  const card=recovery.cards[0];assert.equal(card.kind,'recovery');
  assert.equal(validate({...recovery,cards:[{...card,dispositions:['authorize_linked_operation']}]}),false);
  assert.equal(validate({...recovery,cards:[{...card,dispositions:[]}]}),false);
  const offered=input.snapshots.find(item=>item.name==='recovery-linked')?.value;assert.ok(offered);
  const offer=offered.cards[0];assert.ok(offer.kind==='recovery');
  assert.equal(validate({...offered,cards:[{...offer,linkedScope:{kind:'unavailable',reason:'cleanup_pending'}}]}),false);
  assert.equal(validate({...offered,cards:[{...offer,dispositions:['retain_uncertainty_and_stop']}]}),false);
  const {repository,...job}=input.snapshots[0].value.job;
  assert.equal(repository,'example/fixture');assert.equal(validate({...input.snapshots[0].value,job}),false);
 }
});
