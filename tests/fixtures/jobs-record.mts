/** Synthetic shared native fixtures. No service/job execution or credentials are represented. */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {EventEncoder} from '@ag-ui/encoder';
import {EventType} from '@ag-ui/core';
import {jobSnapshotSchema,jobEventSchema,jobCommandSchema,createJobSchema,jobArtifactSchema} from '../../packages/client/src/jobs.ts';
import {createMemberSchema} from '../../packages/client/src/contract.ts';
import {notificationInboxSchema} from '../../packages/client/src/notifications.ts';
import {createHash} from 'node:crypto';
import {canonical,canonicalDigest} from '../../src/service/canonical-json.ts';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const ids={job:'10000000-0000-4000-8000-000000000001',member:'10000000-0000-4000-8000-000000000002',episode:'10000000-0000-4000-8000-000000000003',operation:'10000000-0000-4000-8000-000000000004',card:'10000000-0000-4000-8000-000000000005',command:'10000000-0000-4000-8000-000000000006',device:'10000000-0000-4000-8000-000000000007'};
const at='2026-12-01T12:00:00.000Z';
const text='  Fix https://github.com/example/fixture/issues/42\r\nKeep e\u0301 and é distinct. 🐦\n  ';
const job={jobId:ids.job,memberId:ids.member,title:'Fixture issue',revision:4,desired:'running' as const,execution:{kind:'running' as const,operationId:ids.operation,generation:2},work:'implementing' as const,activeEpisode:ids.episode,latestEventSequence:40,repository:'example/fixture',branch:'crew/fixture',pullRequest:null};
const base=jobSnapshotSchema.parse({job,cursor:40,observedAt:at,messages:[{messageId:ids.command,role:'owner',text,phase:'committed',truncated:false},{messageId:'model-1',role:'model',text:'I’m checking the fixture.',phase:'partial',truncated:false}],activeTools:[{operationId:ids.operation,generation:2,name:'Run tests',phase:'running',text:'Checking fixture…',originalBytes:19,truncated:false}],cards:[],omittedMessages:3});
const snapshots=[{name:'running',value:base}];
for(const kind of ['paused','interrupted','stopped'] as const) snapshots.push({name:kind,value:jobSnapshotSchema.parse({...base,job:{...job,desired:kind==='stopped'?'stopped':'paused',execution:{kind}},activeTools:[],messages:[base.messages[0],{...base.messages[1],phase:'abandoned'}]})});
snapshots.push({name:'merged-stopping',value:jobSnapshotSchema.parse({...base,job:{...job,desired:'stopped',work:'merged',execution:{kind:'stopping',operationId:ids.operation,generation:2}},activeTools:[{...base.activeTools[0],phase:'stopping'}]})});
const ownerCard={cardId:ids.card,version:2,operationId:ids.operation,nativeCallId:'fixture-call-1',createdAt:at,expiresAt:null};
snapshots.push({name:'question',value:jobSnapshotSchema.parse({...base,job:{...job,work:'waiting_owner'},cards:[{...ownerCard,kind:'question',question:'Which fixture behavior should the test preserve?'}]})});
snapshots.push({name:'approval',value:jobSnapshotSchema.parse({...base,job:{...job,work:'waiting_owner'},cards:[{...ownerCard,kind:'approval',title:'Publish the fixture change?',detail:'Create one draft pull request in example/fixture.',scopeDigest:'b'.repeat(64)}]})});
snapshots.push({name:'recovery',value:jobSnapshotSchema.parse({...base,job:{...job,work:'blocked',execution:{kind:'recovery_required',operationId:ids.operation}},activeTools:[{...base.activeTools[0],phase:'recovery_required'}],cards:[{kind:'recovery',cardId:ids.card,version:3,jobRevision:4,operationId:ids.operation,attemptHandles:['fixture-attempt-2'],evidenceDigest:'a'.repeat(64),partialEffect:'The prior attempt may have changed files. Process termination is not proven.',terminationProven:false,linkedScope:{kind:'unavailable',reason:'cleanup_pending'},dispositions:['retain_uncertainty_and_stop']}]})});
const scopeArtifactId='10000000-0000-4000-8000-000000000010',scopeDigest='e'.repeat(64),scopePreview='Run npm test in this job’s workspace.';
snapshots.push({name:'recovery-linked',value:jobSnapshotSchema.parse({...base,job:{...job,work:'blocked',execution:{kind:'recovery_required',operationId:ids.operation}},activeTools:[],cards:[{
  kind:'recovery',cardId:ids.card,version:4,jobRevision:4,operationId:ids.operation,attemptHandles:['fixture-attempt-2'],evidenceDigest:'a'.repeat(64),
  partialEffect:'The earlier result remains unknown. A separate operation may duplicate an earlier effect.',terminationProven:true,
  linkedScope:{kind:'available',artifactId:scopeArtifactId,scopeDigest,preview:scopePreview,originalBytes:Buffer.byteLength(scopePreview),truncated:false},
  dispositions:['retain_uncertainty_and_stop','authorize_linked_operation'],
}]})});
const events=[jobEventSchema.parse({jobId:ids.job,sequence:1,provenance:'owner',at,payload:{kind:'message',messageId:ids.command,commandId:ids.command,text}}),jobEventSchema.parse({jobId:ids.job,sequence:41,provenance:'model',at,payload:{kind:'message',messageId:'model-1',commandId:null,text:'I’m checking the fixture.'}})];
const body=jobCommandSchema.parse({commandId:ids.command,action:{kind:'message',text}});
const creation=createJobSchema.parse({jobId:ids.job,commandId:ids.command,title:'Fixture issue',text});
const agent=createMemberSchema.parse({requestId:ids.command,displayName:'Fixture agent',engine:'pi',profile:'go-'+ 'd'.repeat(64),instructions:'  Keep e\u0301 and é distinct.\n\tPreserve whitespace.  '});
const commands=[{name:'agent',bodyCanonical:canonical(agent),payloadCanonical:canonical(agent),payloadDigest:canonicalDigest(agent),instructionDigest:createHash('sha256').update(agent.instructions ?? '').digest('hex')},{name:'message',bodyCanonical:canonical(body),payloadCanonical:canonical(body.action),payloadDigest:canonicalDigest(body.action)},{name:'create',bodyCanonical:canonical(creation),payloadCanonical:canonical({kind:'create',memberId:ids.member,...creation}),payloadDigest:canonicalDigest({kind:'create',memberId:ids.member,...creation})}];
const linked=jobCommandSchema.parse({commandId:ids.command,action:{kind:'resolveRecovery',disposition:'authorize_linked_operation',cardId:ids.card,version:4,operationId:ids.operation,evidenceDigest:'a'.repeat(64),jobRevision:4,acknowledgePossibleDuplication:true,scopeArtifactId,scopeDigest}});
commands.push({name:'linked',bodyCanonical:canonical(linked),payloadCanonical:canonical(linked.action),payloadDigest:canonicalDigest(linked.action)});
const artifacts=[jobArtifactSchema.parse({kind:'test',artifactId:'10000000-0000-4000-8000-000000000008',jobId:ids.job,content:'2 fixture tests passed.',originalBytes:23,truncated:false,treeDigest:'c'.repeat(64),name:'Fixture tests',status:'passed',exitCode:0,durationMillis:121}),jobArtifactSchema.parse({kind:'diff',artifactId:'10000000-0000-4000-8000-000000000009',jobId:ids.job,content:'--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-old\n+new\n',originalBytes:59,truncated:false,treeDigest:'c'.repeat(64),files:['example.txt']})];
artifacts.push(jobArtifactSchema.parse({kind:'recovery_scope',artifactId:scopeArtifactId,jobId:ids.job,content:scopePreview,originalBytes:Buffer.byteLength(scopePreview),truncated:false,treeDigest:null,
  operationId:ids.operation,scopeDigest,request:{kind:'command',cwd:'.',command:'npm test',purpose:'test',timeoutMs:600000}}));
for (const [index,kind] of ["push_commit","create_draft_pr","reply_to_pr"].entries()) {
  const artifactId="10000000-0000-4000-8000-"+String(20+index).padStart(12,"0"),newOperationId="10000000-0000-4000-8000-"+String(30+index).padStart(12,"0");
  const digest=String(index+1).repeat(64),branch="codex/crew-"+ids.job;
  const postedBody="Exact e\u0301 and é 🪶\u0001\r\nBody preserved.\n\n<!-- crew-job:"+ids.job+" crew-operation:"+newOperationId+" -->";
  const publication=kind==="push_commit" ? {kind,expectedOld:"b".repeat(40),target:"a".repeat(40)} : kind==="create_draft_pr" ?
    {kind,principalId:17,principalLogin:"fixture-bot",title:"Saved exact draft title",postedBody} : {kind,principalId:17,principalLogin:"fixture-bot",number:42,postedBody};
  const workflow=kind==="push_commit" ? {kind:"approval_required",scopeDigest:"c".repeat(64),analysis:"complete",comparisonBase:"b".repeat(40),target:"a".repeat(40)} : {kind:"not_required"};
  const review={version:1,newOperationId,repository:{host:"github.com",owner:"example",name:"fixture"},transport:"https",branch,base:"main",
    commit:"a".repeat(40),commitMessage:"Saved commit message e\u0301 🪶\r\n",tests:[{reportId:ids.operation,name:"Owned test",status:"passed"},
      {reportId:ids.episode,name:"Explicit skipped check",status:"not_run",reason:"Not run in this fixture"}],workflow,publication};
  const warning="The earlier effect may already have happened. This separate operation may duplicate it.",preview="Review the complete saved publication before authorizing a separate operation.";
  const card={kind:"recovery",cardId:ids.card,version:5+index,jobRevision:4,operationId:ids.operation,attemptHandles:[],evidenceDigest:"a".repeat(64),
    partialEffect:warning,terminationProven:true,linkedScope:{kind:"publication_available",artifactId,scopeDigest:digest,preview,originalBytes:Buffer.byteLength(preview),truncated:false},
    dispositions:["retain_uncertainty_and_stop","authorize_new_publication"]};
  snapshots.push({name:"recovery-publication-"+kind,value:jobSnapshotSchema.parse({...base,job:{...job,branch,work:"blocked",execution:{kind:"recovery_required",operationId:ids.operation}},activeTools:[],cards:[card]})});
  artifacts.push(jobArtifactSchema.parse({kind:"publication_recovery_scope",artifactId,jobId:ids.job,operationId:ids.operation,scopeDigest:digest,
    content:warning,originalBytes:Buffer.byteLength(warning),truncated:false,treeDigest:null,review}));
  const command=jobCommandSchema.parse({commandId:ids.command,action:{kind:"resolveRecovery",disposition:"authorize_new_publication",cardId:ids.card,
    version:card.version,jobRevision:4,operationId:ids.operation,evidenceDigest:card.evidenceDigest,acknowledgePossibleDuplication:true,scopeArtifactId:artifactId,
    scopeDigest:digest,workflowApproval:kind==="push_commit" ? {kind:"approve",scopeDigest:"c".repeat(64)} : {kind:"not_required"}}});
  commands.push({name:"authorize-new-"+kind,bodyCanonical:canonical(command),payloadCanonical:canonical(command.action),payloadDigest:canonicalDigest(command.action)});
}
const watchBase={lifecycle:"open",lastCheckedAt:at,nextCheckAt:"2026-12-01T12:01:00.000Z"};
for(const [name,repair,lastRepairOutcome,readFailure] of [
  ["watch-observing",{kind:"watching"},null,null],
  ["watch-owner-queued",{kind:"awaiting_read"},null,null],
  ["watch-repairing",{kind:"repairing",phase:"running",origin:"owner",deadline:"2026-12-01T12:20:00.000Z"},null,null],
  ["watch-retry",{kind:"retry_wait",at:"2026-12-01T12:02:00.000Z"},"timed_out",null],
  ["watch-budget-wait",{kind:"budget_wait",at:"2026-12-02T12:00:00.000Z"},"tool_limit",null],
  ["watch-recovery",{kind:"recovery_required"},"recovery_required",null],
  ["watch-rate-limit",{kind:"watching"},null,"rate_limited"],
] as const)snapshots.push({name,value:jobSnapshotSchema.parse({...base,
  job:{...job,work:name==="watch-recovery"?"blocked":"watching_pr",execution:name==="watch-recovery"?{kind:"recovery_required",operationId:ids.operation}:{kind:"idle"},
    pullRequest:"https://github.com/example/fixture/pull/17"},activeTools:[],watch:{...watchBase,repair,
      ...(lastRepairOutcome?{lastRepairOutcome}:{}),...(readFailure?{readFailure}:{})}})});
const notifications=notificationInboxSchema.parse({serverId:'10000000-0000-4000-8000-000000000008',items:[{
  notificationId:'10000000-0000-4000-8000-000000000009',jobId:ids.job,eventSequence:12,sequence:1,
  kind:'question',createdAt:at,read:false}],unreadCount:1,next:null});
const document=JSON.stringify({version:1,ids,snapshots,events,commands,artifacts,notifications},null,2)+'\n';
const encoder=new EventEncoder();
const stream=`id: 40\n${encoder.encode({type:EventType.STATE_SNAPSHOT,snapshot:base})}`;
const watched=snapshots.find(snapshot=>snapshot.name==="watch-budget-wait");if(!watched)throw new Error("Missing watched snapshot fixture");
const watchStream=`id: 40\n${encoder.encode({type:EventType.STATE_SNAPSHOT,snapshot:watched.value})}`;
const outputs=new Map([
 ['tests/fixtures/jobs/native.json',document],
 ['tests/fixtures/jobs/snapshot.sse',stream],
 ['apps/apple/CrewKit/Tests/CrewCoreTests/Fixtures/native.json',document],
 ['apps/apple/CrewKit/Tests/CrewCoreTests/Fixtures/snapshot.sse',stream],
 ['tests/fixtures/jobs/watch-status.sse',watchStream],
 ['apps/apple/CrewKit/Tests/CrewCoreTests/Fixtures/watch-status.sse',watchStream],
]);
for(const [path,content] of outputs){const absolute=resolve(root,path);if(process.argv.includes('--check')){if(await readFile(absolute,'utf8')!==content)throw new Error(`Stale native fixture: ${path}`);}else{await mkdir(dirname(absolute),{recursive:true});await writeFile(absolute,content);}}
console.log(process.argv.includes('--check')?'Native fixtures are current':'Recorded synthetic native fixtures');
