/** Owned remote producer/reader fixture. No real GitHub account or Go key. */
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createServer,Agent} from 'node:https';
import {connect} from 'node:tls';
import {readFile,writeFile,mkdir,chown,chmod,lstat,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const base='/opt/crew-owned-proof',deployment=JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8'));
const load=path=>import(pathToFileURL(join(deployment.release,path)).href);
const {JobGitHub,githubApiVersion}=await load('src/service/job-github.ts');
const {canonicalDigest}=await load('src/service/canonical-json.ts');
const repository={host:'github.com',owner:'fixture',name:'repository'},principal={id:1,login:'fixture'};
const facts={id:2,full_name:'fixture/repository',html_url:'https://github.com/fixture/repository',default_branch:'main'};
const token='owned_remote_recovery_fixture_no_live_access';
const mode=process.argv[2],selection=process.argv[3];
const run=promisify(execFile),self=fileURLToPath(import.meta.url);

if(mode==='client'){
 assert.equal(process.getuid(),2007);
 const input=JSON.parse(await readFile(selection,'utf8')),agent=new Agent({keepAlive:false});
 agent.createConnection=()=>connect({host:'127.0.0.1',port:input.port,servername:'api.github.com',ca:input.certificate});
 const api=await JobGitHub.open({directory:input.directory,token},{agent});
 try{console.log(JSON.stringify(input.action==='publish'?await api.publishDraft(input.plan):await api.recoveryInventory(repository)));}
 finally{await api.close();agent.destroy();}
}else{
 assert.equal(process.getuid(),0);
 assert.equal(self,base+'/restore-remote.mjs');await chmod(self,0o644);
 const transfer=JSON.parse(await readFile(base+'/restore-transfer.json','utf8'));
 const receiver=base+'/post-rpo-remote.git',record=base+'/post-rpo-remote.json';
 const gitEnv={PATH:'/usr/bin:/bin',HOME:base,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
  GIT_DEFAULT_HASH:'sha1',GIT_AUTHOR_NAME:'Owned recovery fixture',GIT_AUTHOR_EMAIL:'owned@crew.invalid',
  GIT_COMMITTER_NAME:'Owned recovery fixture',GIT_COMMITTER_EMAIL:'owned@crew.invalid'};
 const git=(directory,args,input='')=>execFileSync('/usr/bin/git',['--git-dir='+directory,...args],{env:gitEnv,input,encoding:'utf8',timeout:30000,stdio:['pipe','pipe','pipe']}).trim();
 async function server(state,readOnly){
  const directory=base+'/remote-server-'+randomUUID();await mkdir(directory,{mode:0o700});
  const key=join(directory,'key.pem'),certificate=join(directory,'cert.pem');
  execFileSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,'-out',certificate,
   '-subj','/CN=api.github.com','-addext','subjectAltName=DNS:api.github.com'],{env:{PATH:'/usr/bin:/bin',HOME:directory},stdio:'ignore',timeout:10000});
  const pem=await readFile(certificate,'utf8'),seen=[],failures=[];
  const listener=createServer({key:await readFile(key),cert:pem},(request,response)=>{void(async()=>{
   const method=request.method,url=new URL(request.url,'https://api.github.com');seen.push({method,path:url.pathname});
   assert.equal(request.headers.host,'api.github.com');assert.equal(request.headers.authorization,'Bearer '+token);
   assert.equal(request.headers['x-github-api-version'],githubApiVersion);
   const chunks=[];let bytes=0;for await(const chunk of request){bytes+=chunk.length;assert(bytes<=65536);chunks.push(chunk);}
   const raw=Buffer.concat(chunks),body=raw.length?JSON.parse(raw.toString('utf8')):null;
   const send=(value,status=200)=>{response.writeHead(status,{'Content-Type':'application/json'});response.end(JSON.stringify(value));};
   if(method==='GET'){
    assert.equal(body,null);
    if(url.pathname==='/user')return send(principal);
    if(url.pathname==='/repos/fixture/repository')return send(facts);
    if(url.pathname==='/repos/fixture/repository/git/matching-refs/heads/codex/crew-')return send(state.refs.filter(value=>value.ref.startsWith('refs/heads/codex/crew-')));
    if(url.pathname.startsWith('/repos/fixture/repository/git/ref/heads/')){
     const ref='refs/heads/'+url.pathname.slice('/repos/fixture/repository/git/ref/heads/'.length);
     const value=state.refs.find(value=>value.ref===ref);assert(value);return send(value);
    }
    if(url.pathname==='/repos/fixture/repository/pulls'){
     assert.equal(url.searchParams.get('state'),'all');assert.equal(url.searchParams.get('page'),'1');
     const selected=url.searchParams.get('head');
     return send(selected?state.pulls.filter(value=>'fixture:'+value.head.ref===selected):state.pulls);
    }
   }
   assert.equal(readOnly,false,'Restored target must never send a remote write');
   assert.equal(method,'POST');assert.equal(url.pathname,'/repos/fixture/repository/pulls');
   assert.equal(body.draft,true);assert.equal(body.maintainer_can_modify,false);assert.equal(body.base,'main');
   assert.equal(body.title,'Owned post-RPO publication');
   assert.match(body.body,/^Owned post-RPO work\n\n<!-- crew-job:[a-f0-9-]{36} crew-operation:[a-f0-9-]{36} -->$/);
   assert.equal(state.pulls.some(value=>value.head.ref===body.head),false);
   const tip=state.refs.find(value=>value.ref==='refs/heads/'+body.head),baseline=state.refs.find(value=>value.ref==='refs/heads/main');
   assert(tip&&baseline);const number=state.pulls.length+1,now=new Date().toISOString();
   const pull={id:100+number,number,node_id:'PR_owned_remote_'+number,state:'open',draft:true,title:body.title,body:body.body,user:principal,
    head:{ref:body.head,sha:tip.object.sha,repo:facts},base:{ref:'main',sha:baseline.object.sha,repo:facts},
    html_url:facts.html_url+'/pull/'+number,created_at:now,updated_at:now,merged_at:null};
   state.pulls.push(pull);send(pull,201);
  })().catch(()=>{failures.push('invalid_request');if(!response.headersSent)response.writeHead(500);response.end();});});
  await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));const address=listener.address();assert(address&&typeof address!=='string');
  return {port:address.port,certificate:pem,seen,failures,async client(action,plan){
   const owned=base+'/remote-client-'+randomUUID();await mkdir(owned,{mode:0o700});await chown(owned,2007,2007);
   const request=join(owned,'request.json');await writeFile(request,JSON.stringify({directory:owned,port:address.port,certificate:pem,action,plan}),{mode:0o600});await chown(request,2007,2007);
   try{
    const result=await run('/usr/sbin/runuser',['--user','crew-git-command','--',deployment.runtime+'/node',self,'client',request],
     {env:{PATH:'/usr/bin:/bin',HOME:owned,LANG:'C.UTF-8'},encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
    return JSON.parse(result.stdout);
   }finally{await rm(owned,{recursive:true,force:true});}
  },async close(){listener.closeAllConnections();await new Promise(resolve=>listener.close(resolve));await rm(directory,{recursive:true,force:true});}};
 }
 const {default:pg}=await load('node_modules/pg/lib/index.js');
 const pool=new pg.Pool({host:'/run/postgresql',user:'root',database:transfer.postgres.application});
 try{
  if(mode==='source'){
   assert.equal(selection,transfer.generation);
   const {rows}=await pool.query('SELECT job_id FROM birbcrew_ts.coding_jobs ORDER BY job_id');
   const lost=rows.filter(value=>!transfer.jobs.some(job=>job.jobId===value.job_id));assert.equal(lost.length,1);
   const jobs=[transfer.jobs.find(job=>job.kind==='running').jobId,lost[0].job_id];
   const source=base+'/post-rpo-source.git';
   for(const path of [source,receiver,record])await assert.rejects(lstat(path),error=>error.code==='ENOENT');
   git(source,['init','--bare','--template=','--initial-branch=main',source]);git(receiver,['init','--bare','--template=','--initial-branch=main',receiver]);
   const empty=git(source,['mktree']),baseline=git(source,['commit-tree',empty],'Owned baseline\n');
   const blob=git(source,['hash-object','-w','--stdin'],'Owned post-RPO edit\n');
   const tree=git(source,['mktree'],`100644 blob ${blob}\towned.txt\n`),target=git(source,['commit-tree',tree,'-p',baseline],'Owned post-RPO change\n');
   git(source,['update-ref','refs/heads/main',baseline]);for(const jobId of jobs)git(source,['update-ref','refs/heads/codex/crew-'+jobId,target]);
   git(source,['push','--no-verify',receiver,'refs/heads/main',...jobs.map(id=>'refs/heads/codex/crew-'+id)]);
   const refs=['refs/heads/main',...jobs.map(id=>'refs/heads/codex/crew-'+id)].map(ref=>({ref,object:{type:'commit',sha:git(receiver,['rev-parse','--verify',ref])}}));
   const state={version:1,generation:transfer.generation,sourceInstance:transfer.sourceInstance,retainedJob:jobs[0],lostJob:jobs[1],refs,pulls:[],operationIds:[]};
   const api=await server(state,false);
   try{
    for(const jobId of jobs){const operationId=randomUUID();state.operationIds.push(operationId);
     const sent=await api.client('publish',{repository,repositoryId:2,principalId:1,jobId,operationId,head:'codex/crew-'+jobId,base:'main',
      baseCommit:{format:'sha1',hex:baseline},target:{format:'sha1',hex:target},title:'Owned post-RPO publication',text:'Owned post-RPO work'});
     assert.equal(sent.kind,'sent');
    }
    assert.deepEqual(api.failures,[]);assert.equal(api.seen.filter(value=>value.method==='POST').length,2);assert.equal(state.pulls.length,2);
    await writeFile(record,JSON.stringify(state),{mode:0o600,flag:'wx',flush:true});
   }finally{await api.close();}
   console.log(JSON.stringify({actualLocalPush:true,actualCliDraftPosts:2,postRpoJobRetainedSeparately:true}));
  }else if(mode==='verify-source'){
   const state=JSON.parse(await readFile(record,'utf8'));assert.equal(state.generation,selection);
   for(const ref of state.refs)assert.equal(git(receiver,['rev-parse','--verify',ref.ref]),ref.object.sha);
   assert.equal(state.pulls.length,2);console.log(JSON.stringify({originalRemoteRefsAndPullsPreserved:true,recordDigest:canonicalDigest(state)}));
  }else if(mode==='target'){
   const state=JSON.parse(await readFile(record,'utf8')),before=canonicalDigest(state);
   const {InstallationRecovery,readRecoveryManifest}=await load('src/service/recovery.ts');
   const {FileRecoveryFence}=await load('src/service/recovery-fence.ts');
   const recovery=new InstallationRecovery(pool,new FileRecoveryFence('/recovery-authority/fence'));
   const rawDir='/var/lib/crew/restore/'+selection+'/raw';
   const manifest=await readRecoveryManifest(rawDir);assert.equal(state.generation,manifest.generation);
   assert.equal((await recovery.acceptedRestore()).record.history.kind,'bound');
   assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[state.lostJob])).rows[0].n,0);
   assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[state.retainedJob])).rows[0].n,1);
   for(const id of state.operationIds)assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE operation_id=$1',[id])).rows[0].n,0);
   const api=await server(state,true);
   const cliDir=base+'/remote-cli-'+randomUUID();
   await mkdir(cliDir,{mode:0o700});
   try{
    const planFile=join(cliDir,'plan.json');
    const reviewDraftFile=join(cliDir,'review-draft.json');
    const statusFile=join(cliDir,'inventory-status.json');
    const operatorFile=join(cliDir,'operator.mjs');
    const cliPath=join(deployment.release,'src/service/recovery-cli.ts');
    await writeFile(planFile,JSON.stringify([{repository,repositoryId:2,principalId:1,jobs:[]}]),{mode:0o600});
    await writeFile(operatorFile,`import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,chown,mkdir,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
const run=promisify(execFile);
const release=${JSON.stringify(deployment.release)},runtime=${JSON.stringify(deployment.runtime)};
const load=p=>import(pathToFileURL(join(release,p)).href);
const {default:pg}=await load('node_modules/pg/lib/index.js');
const {InstallationRecovery}=await load('src/service/recovery.ts');
const {FileRecoveryFence}=await load('src/service/recovery-fence.ts');
const pool=new pg.Pool({host:'/run/postgresql',user:'root',database:${JSON.stringify(transfer.postgres.application)}});
export const operator={
 recovery:new InstallationRecovery(pool,new FileRecoveryFence('/recovery-authority/fence')),
 hooks:{reconcile:async()=>{}},
 async inspectGitHub(){
  const owned=${JSON.stringify(base)}+'/remote-client-'+randomUUID();
  await mkdir(owned,{mode:0o700});await chown(owned,2007,2007);
  const req=join(owned,'request.json');
  await writeFile(req,JSON.stringify({directory:owned,port:${api.port},certificate:${JSON.stringify(api.certificate)},action:'inventory'}),{mode:0o600});
  await chown(req,2007,2007);await chmod(req,0o600);
  try{
   const result=await run('/usr/sbin/runuser',['--user','crew-git-command','--',runtime+'/node',${JSON.stringify(self)},'client',req],
    {env:{PATH:'/usr/bin:/bin',HOME:owned,LANG:'C.UTF-8'},encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
   return JSON.parse(result.stdout);
  }finally{await rm(owned,{recursive:true,force:true});}
 },
 close:()=>pool.end(),
};
`,{mode:0o600});
    const runCli=async(...cliArgs)=>{
     const result=await run(deployment.runtime+'/node',[cliPath,...cliArgs],
      {env:{PATH:'/usr/bin:/bin',HOME:cliDir,LANG:'C.UTF-8'},encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
     return JSON.parse(result.stdout);
    };
    const invSummary=await runCli('inventory-github',operatorFile,planFile,reviewDraftFile);
    assert.equal(invSummary.status,'quarantined');
    assert.equal(invSummary.reviewDraftWritten,true);
    const statusSummary=await runCli('inventory-github-status',operatorFile,statusFile);
    assert.equal(statusSummary.status,'current');
    assert.equal(statusSummary.reviewed,false);
    assert.equal(statusSummary.receiptWritten,true);
    assert.equal(statusSummary.inventoryDigest,invSummary.inventoryDigest);
    const statusStat=await lstat(statusFile);
    assert.equal(statusStat.isFile(),true);
    assert.equal(statusStat.isSymbolicLink(),false);
    assert.equal(statusStat.uid,0);
    assert.equal(statusStat.mode&0o7777,0o600);
    const statusReceipt=JSON.parse(await readFile(statusFile,'utf8'));
    await assert.rejects(
     runCli('resume',operatorFile,rawDir),
     err=>err&&typeof err.stderr==='string'&&/missing or quarantined/.test(err.stderr),
    );
    assert.equal((await recovery.status()).control.phase,'restored');
    assert.equal((await new FileRecoveryFence('/recovery-authority/fence').observeOwnership(manifest.installation)).phase,'restored');
    const persisted=(await pool.query('SELECT github_inventories->-1 AS receipt FROM birbcrew_ts.recovery_runs WHERE generation=$1',[manifest.generation])).rows[0].receipt;
    assert.deepEqual(statusReceipt,persisted);
    assert.equal(persisted.repositories[0].issues.length,4);assert.equal(canonicalDigest(state),before);
    assert.deepEqual(api.failures,[]);assert(api.seen.length>0&&api.seen.every(value=>value.method==='GET'));
    // Exercise explicit operator GitHub review and activation via the installed
    // CLI using the exact private review draft emitted by inventory-github:
    // quarantine only the affected captured job while preserving the unrelated
    // paused job and leaving all remote refs/PRs untouched.
    const requiredReview=JSON.parse(await readFile(reviewDraftFile,'utf8'));
    assert.equal(requiredReview.inventoryDigest,invSummary.inventoryDigest);
    assert.deepEqual(requiredReview.quarantinedJobs,[state.retainedJob]);
    const lostBranch=state.refs.find(r=>r.ref===`refs/heads/codex/crew-${state.lostJob}`);
    const lostPull=state.pulls.find(p=>p.head.ref===`codex/crew-${state.lostJob}`);
    assert.ok(lostBranch&&lostPull);
    assert.deepEqual(requiredReview.acknowledgedUnmatchedIssues,[
      {repository,kind:'branch',identity:lostBranch.ref,reason:'unknown_or_changed',jobIds:[state.lostJob]},
      {repository,kind:'pull',identity:String(lostPull.number),reason:'unknown_or_changed',jobIds:[state.lostJob]},
    ]);
    const unrelatedJob=transfer.jobs.find(job=>job.jobId!==state.retainedJob);assert(unrelatedJob);
    const unrelatedBefore=(await pool.query('SELECT state FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[unrelatedJob.jobId])).rows[0].state;
    const review=await runCli('review-github',operatorFile,reviewDraftFile);
    assert.equal(review.status,'reviewed');
    // Persist pre-activation verification receipt before irreversible activation
    // so any failure after resume preserves diagnostic evidence (re-running this
    // stage after activation requires a fresh target VM).
    await writeFile(base+'/restore-remote-preactivation.json',JSON.stringify({
     inventoryDigest:invSummary.inventoryDigest,reviewDigest:review.reviewDigest,
     durableQuarantineIssues:4,coreAndFenceActivationRefused:true,remoteRecordDigest:before}),{mode:0o600,flag:'wx',flush:true});
    const resumeSummary=await runCli('resume',operatorFile,rawDir);
    assert.equal(resumeSummary.status,'active');
    assert.equal((await recovery.status()).control.phase,'active');
    assert.equal((await new FileRecoveryFence('/recovery-authority/fence').observeOwnership(manifest.installation)).phase,'active');
    const affectedState=(await pool.query('SELECT state FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[state.retainedJob])).rows[0].state;
    assert.equal(affectedState.work,'blocked');assert.equal(affectedState.execution.kind,'recovery_required');
    const {rows:affectedQuarantines}=await pool.query('SELECT quarantine_id,inventory_digest,review_digest,resolved_at,superseded_at FROM birbcrew_ts.job_restore_quarantines WHERE job_id=$1',[state.retainedJob]);
    assert.equal(affectedQuarantines.length,1);
    assert.equal(affectedQuarantines[0].quarantine_id,affectedState.execution.operationId);
    assert.equal(affectedQuarantines[0].inventory_digest,invSummary.inventoryDigest);
    assert.equal(affectedQuarantines[0].review_digest,review.reviewDigest);
    assert.equal(affectedQuarantines[0].resolved_at,null);assert.equal(affectedQuarantines[0].superseded_at,null);
    const unrelatedState=(await pool.query('SELECT state FROM birbcrew_ts.coding_jobs WHERE job_id=$1',[unrelatedJob.jobId])).rows[0].state;
    assert.equal(unrelatedState.desired,unrelatedJob.kind);
    assert.equal(unrelatedState.work,unrelatedBefore.work);
    assert.equal(canonicalDigest(unrelatedState.execution),canonicalDigest(unrelatedBefore.execution));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM birbcrew_ts.job_restore_quarantines WHERE job_id=$1',[unrelatedJob.jobId])).rows[0].n,0);
    assert.equal(canonicalDigest(state),before);assert(api.seen.every(value=>value.method==='GET'));
    const inhibit=JSON.parse(await readFile('/var/lib/crew/backup-capture/inhibit','utf8'));assert.equal(inhibit.operationId,selection);
    await writeFile(base+'/restore-remote-evidence.json',JSON.stringify({scope:'owned_controlled_remote_quarantine_and_review',
     retainedJobPresent:true,postRpoThirdJobAbsent:true,postRpoOperationIdsAbsent:true,sourceActualLocalPush:true,sourceActualCliDraftPosts:2,
     actualTargetCredentialUidCliReads:true,durableQuarantineIssues:4,coreAndFenceActivationRefused:true,
     explicitOperatorReviewActivated:true,affectedJobQuarantined:true,unrelatedJobPreserved:true,
     restoreInhibitRetained:true,targetRemoteWrites:0,remoteObservationUnchanged:true,remoteRecordDigest:before}),{mode:0o600,flag:'wx',flush:true});
    console.log(JSON.stringify({remoteQuarantine:true,explicitReviewActivated:true,targetRemoteWrites:0}));
   }finally{await rm(cliDir,{recursive:true,force:true});await api.close();}
  }else throw new Error('Unknown owned remote proof mode');
 }finally{await pool.end();}
}
