/** Metadata-only owned fixture. These endpoints and image identities are never
 * used to execute a job, contact GitHub, or start a runtime daemon. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod,chown,lstat,readFile,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {z} from 'zod';
import {jobBrokerConfiguration,jobBrokerPolicyDigest} from '../../../src/service/job-broker-configuration.ts';
import {jobRuntimeConfiguration} from '../../../src/service/job-runtime-service.ts';
export async function configureAuthorityFixture(){
 assert.equal(process.getuid?.(),0);
 const deployment=z.object({installationId:z.uuid(),release:z.string(),runtime:z.string()})
  .parse(JSON.parse(await readFile('/var/lib/crew/deployment.json','utf8')));
 const {release,runtime}=deployment;
 const plan=z.object({poolPath:z.string(),backing:z.object({uuid:z.uuid()})})
  .parse(JSON.parse(await readFile('/etc/crew/public/workspace-filesystem.json','utf8')));
 const workspaces={socket:'/run/crew-workspace/allocator.sock',poolPath:plan.poolPath,poolUuid:plan.backing.uuid,
  device:String((await lstat(plan.poolPath)).dev),policyDigest:'a'.repeat(64),executionGid:2001,writableUid:165534,writableGid:165534};
 const broker=jobBrokerConfiguration.parse({version:1,installationId:deployment.installationId,instanceId:randomUUID(),
  directory:'/var/lib/crew/broker',databaseUrl:'postgresql://root:owned_unused_fixture@127.0.0.1:5432/crew_source',executionUid:2001,clientUids:[2002],workspaces,
  credentials:{credentialUid:2007,github:{kind:'gh_hosts_file',path:'/var/lib/crew/github/owned-unused-hosts.yml',ownerUid:2008,account:'fixture'},ssh:null},
  dispatch:{cgroupRoot:'/sys/fs/cgroup/crew-broker',credentialUid:2007,credentialGid:2007,launcher:runtime+'/job-broker-launch',node:runtime+'/node',
   worker:release+'/src/service/job-broker-worker.ts',readWorker:release+'/src/service/job-push-read-worker.ts',watchWorker:release+'/src/service/job-watch-worker.ts',
   programs:{credentialHelper:runtime+'/job-git-credential',hooksDirectory:'/etc/crew/public/git-hooks'}},api:{socket:'/run/crew-broker/broker.sock',clientGid:2102}});
 const brokerApi={...broker.api,identity:{installationId:broker.installationId,instanceId:broker.instanceId,policyDigest:jobBrokerPolicyDigest(broker)}};
 const config=jobRuntimeConfiguration.parse({version:3,installationId:deployment.installationId,directory:'/var/lib/crew/runtime-state',
  docker:{socket:'/run/user/2001/docker.sock',imageId:'sha256:'+'b'.repeat(64)},workspaces,clientUids:[2002],
  api:{socket:'/run/crew-runtime/runtime.sock',executionUid:2001,executionGid:2001,clientGid:2101},
  egress:{imageId:'sha256:'+'c'.repeat(64),namespace:{rootlessDirectory:dirname(runtime),helper:runtime+'/job-network-guard',home:'/var/lib/crew/execution'},
   ipv4Prefix:'10.240',ipv6Prefix:'fd69:7:6372',dns:'10.240.255.12',controls:['8.8.8.8','2606:4700:4700::1111']},checkout:{broker:brokerApi}});
 await writeFile('/etc/crew/broker.json',JSON.stringify(broker),{mode:0o600,flag:'wx'});await chmod('/etc/crew/broker.json',0o600);
 await writeFile('/etc/crew/runtime.json',JSON.stringify(config),{mode:0o640,flag:'wx'});
 await chown('/etc/crew/runtime.json',0,2001);await chmod('/etc/crew/runtime.json',0o640);
}
