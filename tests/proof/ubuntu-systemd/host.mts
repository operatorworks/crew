import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VM, createHttpHooks } from '@earendil-works/gondolin';
import { z } from 'zod';
import { createProofPackageStager, stageServiceImports } from '../service-imports.mts';
import {sharedRecoveryAuthority} from '../shared-recovery-authority.mts';

const arguments_=process.argv.slice(2);
assert.ok(arguments_.length>=2);
const [directory, qemuPath] = arguments_.slice(0,2).map(value => resolve(value));
const fixtureDirectory=arguments_[2] && !arguments_[2].startsWith('--') ? resolve(arguments_[2]) : undefined;
const extra=arguments_.slice(fixtureDirectory?3:2),reboot=extra.includes('--reboot'),active=extra.includes('--active'),encryptionFailure=extra.includes('--encryption-failure'),restoreTarget=extra.includes('--restore-target'),externalFence=extra.includes('--external-fence'),remoteQuarantine=extra.includes('--remote-quarantine'),remoteResolution=extra.includes('--remote-resolution');
assert.ok(new Set(extra).size===extra.length && extra.every(flag=>['--reboot','--active','--encryption-failure','--restore-target','--external-fence','--remote-quarantine','--remote-resolution'].includes(flag)));
assert.ok(!(reboot || active || encryptionFailure) || fixtureDirectory);
const liveRestore=Boolean(restoreTarget&&fixtureDirectory);
assert.ok(!remoteQuarantine || liveRestore);assert.ok(!remoteResolution||remoteQuarantine);
assert.ok(!liveRestore || active&&externalFence&&!encryptionFailure);
assert.ok(!externalFence || fixtureDirectory);
assert.ok(!externalFence || !reboot);
assert.ok(directory && qemuPath); assert.equal(process.versions.node, '24.22.3');
process.env.PATH = dirname(qemuPath) + ':' + (process.env.PATH ?? '');
const runDirectory=await mkdtemp(join(directory,'qualification-'));
const hashBytes=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const names=['Dockerfile','build.py','assemble.mjs','host.mts','guest.sh','storage.py','storage-lock.py','restore-storage.py','restore-stage.py','restore-state.py','restore-databases.py','restore-target.py','live-restore-source.py','live-restore-target.py','retire-metadata.py','authority-import.py','authority-adopt.mts','authority-initialize.mts','authority-configuration.mts','restore-history.mts','restore-remote.mjs','restore-auth.mts','restore-services.mjs','capture.py','capture.mts','capture-host.mts','capture-artifacts.mts','capture-operator.mts','capture-live.mjs','source-workload.mjs','source-encryption.mjs','capture-interruption.py','broker-diagnostic.mjs','runtime-diagnostic.mjs','temporal-credentials.py'];
const inputs=new Map(await Promise.all(names.map(async name=>[name,await readFile(new URL(name,import.meta.url))] as const)));
const provenance=z.object({installationCommit:z.string().regex(/^[a-f0-9]{40}$/),
  fullRelease:z.boolean().default(false),
  inputs:z.record(z.string().regex(/^(?:deploy\/vm|tests\/proof\/ubuntu-systemd)\/[a-zA-Z0-9._-]+$/),z.string().regex(/^[a-f0-9]{64}$/))})
  .parse(JSON.parse(await readFile(join(directory,'provenance.json'),'utf8')));
for(const [path,digest] of Object.entries(provenance.inputs))
  assert.equal(hashBytes(await readFile(new URL('../../../'+path,import.meta.url))),digest,'Image input changed: '+path);
const manifest = z.object({ buildId:z.uuid(),assets:z.record(z.string(),z.string()),
  checksums:z.record(z.string(),z.string()) }).parse(JSON.parse(await readFile(join(directory,'assets/manifest.json'),'utf8')));
for (const key of ['kernel','initramfs','rootfs']) {
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(join(directory,'assets',manifest.assets[key])))hash.update(chunk);
  assert.equal(hash.digest('hex'),manifest.checksums[key]);
}
const imageFixture=z.object({imageId:z.string().regex(/^sha256:[a-f0-9]{64}$/),archive:z.string().startsWith('/'),
  archiveSha256:z.string().regex(/^[a-f0-9]{64}$/),inputs:z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)),
  checkoutInputs:z.object({inputs:z.array(z.object({path:z.string(),digest:z.string().regex(/^[a-f0-9]{64}$/)}))}).optional()});
const liveImages:Record<string,z.infer<typeof imageFixture>>={};
if(fixtureDirectory){
  assert.equal(provenance.fullRelease,true,'Live services require an actual complete immutable installation');
  for(const name of ['tools','proxy']){
    const fixture=imageFixture.parse(JSON.parse(await readFile(join(fixtureDirectory,name+'-image.json'),'utf8')));
    const hash=createHash('sha256');for await(const chunk of createReadStream(fixture.archive))hash.update(chunk);
    assert.equal(hash.digest('hex'),fixture.archiveSha256);
    for(const [path,digest] of [...Object.entries(fixture.inputs),...(fixture.checkoutInputs?.inputs.map(x=>[x.path,x.digest] as const)??[])])
      assert.equal(hashBytes(await readFile(new URL('../../../'+path,import.meta.url))),digest,'Owned image source changed: '+path);
    liveImages[name]=fixture;
  }
}
async function birth(pid:number) {
  try {const text=await readFile(`/proc/${pid}/stat`,'utf8');return text.slice(text.lastIndexOf(')')+2).split(' ')[19];}
  catch(error){if(error instanceof Error && 'code' in error && error.code==='ENOENT')return null;throw error;}
}
type ProcessBirth={pid:number;birth:string};
type GuestOptions=NonNullable<Parameters<typeof VM.create>[0]>;
type Guest={vm:VM;pid:number|null;birth:string|null;options:GuestOptions;disk:string|null;history:ProcessBirth[]};
const externalAuthorities:Array<{storage:string;authority:Awaited<ReturnType<typeof sharedRecoveryAuthority>>}>=[];
const guests:Guest[]=[],reboots:Array<{before:ProcessBirth;after:ProcessBirth;oldBootId:string;newBootId:string;machineId:string;disk:string}>=[];
async function recordGuest(guest:Guest){
  guest.pid=z.int().positive().parse(guest.vm.getHostPid());guest.birth=await birth(guest.pid);assert.ok(guest.birth);
  if(guest.disk){
    const args=(await readFile(`/proc/${guest.pid}/cmdline`,'utf8')).split('\0');
    assert.ok(args.some(value=>value.startsWith('file='+guest.disk+',format=qcow2,')),'Selected owned disk must be attached');
  }
  guest.history.push({pid:guest.pid,birth:guest.birth});
}
const authorityObservation=z.object({realLauncherUid:z.int(),closedFloorImported:z.literal(true),sameTaskReplayNoWrite:z.literal(true),
  ordinarySuccessorAdopted:z.literal(true),staleImportPreservedNewerBytes:z.literal(true),lineageDigest:z.string().regex(/^[a-f0-9]{64}$/)});
const evidence=z.object({bootId:z.uuid(),machineId:z.string().regex(/^[a-f0-9]{32}$/),workerSocketDenied:z.literal(true),
  temporalCredentials:z.object({actualSystemdServiceCredentialAccepted:z.literal(true),ordinaryPrivateFileAccepted:z.literal(true),
    ordinaryGroupAndWorldReadableRejected:z.literal(true),sealedReadonlyAclAccepted:z.literal(true),
    missingServiceContextRejected:z.literal(true),writableCredentialMountRejected:z.literal(true),aclGrantingAnotherServiceRejected:z.literal(true)}),
  liveSource:z.object({installedSourceFactory:z.literal(true),installationCommit:z.string().regex(/^[a-f0-9]{40}$/),
    actualBrokerRuntimeAllocatorAndTemporal:z.literal(true),actualRuntimeDirectoryBoundary:z.literal(true),privateExportRefusedBeforeMaintenance:z.literal(true),actualWorkerUidSqlDrainer:z.literal(true),matchingCaptureSealed:z.literal(true),
    sourceAutomaticallyResumed:z.literal(true),recoveryReplayIdle:z.literal(true),missedAndPendingClear:z.literal(true),
    actualCaptureRecoverStatusUnits:z.literal(true),installedCliSealedAnotherGeneration:z.literal(true),
    coldServicesAfterInterruptedCaptureRecovered:z.literal(true),
    actualVmRebootRecovery:z.literal(true).optional(),
    workload:z.enum(['empty_coding_workload','active_native_jobs']),
    activeNativeAndWatchWorkload:z.enum(['not_exercised','native_running_pause_and_stop']),generation:z.uuid()}).optional(),
  sourceWorkload:z.object({actualProductionNativeUnderWorkerUnit:z.literal(true),
    actualSourceMaintenanceCancelledUnstartedCommand:z.literal(true),ownerPausePreserved:z.literal(true),
    runningJobReconciledOnce:z.literal(true),actualAcknowledgedSourceCommands:z.literal(2),newCommandStarts:z.literal(0),activeStop:z.literal('passed'),
    ownerStopPreserved:z.literal(true),actualNativeStopThroughInstalledCaptureUnit:z.literal(true),stopNativeChildReaped:z.literal(true),
    activeWatch:z.literal('not_exercised')}).optional(),
  sourceEncryption:z.object({actualKeyRemovedAfterQuiescence:z.literal(true),sourceResumedBeforeEncryptionSucceeded:z.literal(true),
    pendingRawPreserved:z.literal(true),priorGoodCipherPreserved:z.literal(true),actualInstalledStatusReportedPending:z.literal(true),
    sameRawGenerationEncryptedOnRecovery:z.literal(true)}).optional(),
  restoreStage:z.object({actualCapturedWorkspaceAndSdkBytesStaged:z.literal(true),actualThreeDatabaseArtifactsStaged:z.literal(true),
    fullImageAllocationPreserved:z.literal(true),sourceOwnershipRecordedWithoutPublishing:z.literal(true),existingDestinationPreserved:z.literal(true),
    unsafePathsLinksDuplicatesAndExpansionRefused:z.literal(true),failedStagesNotPublished:z.literal(true),scope:z.literal('private_staging_only'),
    ciphertextAuthentication:z.literal('caller_prerequisite'),servicePublicationSqlRestoreAndActivation:z.literal('not_exercised')}),
  restoreState:z.object({actualCapturedBytesAndMetadataPreserved:z.literal(true),newLogicalInodes:z.literal(true),
    hardlinksSymlinksAndEmptyDirectoriesPreserved:z.literal(true),rootPrivateContainerPreserved:z.literal(true),
    sourceStagedBytesPreserved:z.literal(true),existingDestinationPreserved:z.literal(true),
    traversalChainedLinkEscapeCorruptionAndLimitsRefused:z.literal(true),failedContainersNotPublished:z.literal(true),
    scope:z.literal('private_state_materialization'),servicePathsAuthorityAndActivation:z.literal('not_exercised')}),
  restoreDatabases:z.object({distinctTargetCluster:z.literal(true),actualThreeCapturedDatabasesRestored:z.literal(true),
    actualCrewAndTemporalReadback:z.literal(true),dispatchAndPublicServicesStayedClosed:z.literal(true),
    sourceClusterForeignInhibitForeignDatabaseAndCorruptionRefused:z.literal(true),boundedDecoderFailureLeftEmptyDatabase:z.literal(true),
    failedRenameTransactionRolledBack:z.literal(true),interruptedCoordinatorResumedWithoutReimport:z.literal(true),
    completedReplayPreservedDatabaseOids:z.literal(true),lostDatabaseCreationReplyRecovered:z.literal(true),
    scope:z.literal('database_import_primitive'),sourceFencingAndActivation:z.literal('not_exercised')}),
  operatorGuards:z.object({actualSqlAndFence:z.literal(true),directFreezeCaptureResumeRefusedBeforeMutation:z.literal(true),
    sourceOperatorCannotAcceptRestore:z.literal(true),foreignHoldPreserved:z.literal(true),statusReportsHeldAndMissed:z.literal(true),
    unknownDatabaseClientRefused:z.literal(true),controllerRequiresItsActualKernelDatabaseLock:z.literal(true),liveSourceCoordinator:z.literal('not_exercised')}),
  hostArtifacts:z.object({actualAgeAndEd25519:z.literal(true),artifactBoundaryOnly:z.literal(true),
    sourceSqlCoordinator:z.literal('not_exercised'),remoteReceipts:z.literal('owned_fixture_inputs'),
    originalSnapshotTimePreserved:z.literal(true),missingSigningKeyPreservesRaw:z.literal(true),authenticationNeedsOnlyPublicKey:z.literal(true),
    actualUploaderDirectoryLockHonored:z.literal(true),corruptCipherAndForeignReceiptPreventDeletion:z.literal(true),
    twoVerifiedLocalBundlesRetained:z.literal(true),unuploadedAndUnreleasedPreserved:z.literal(true),pruneReplaySafe:z.literal(true),
    sameDeviceDifferentMountRefusedBeforeCapture:z.literal(true),actualPartialDeletionRecoveredByNewHelperProcess:z.literal(true),
    partialCleanupRequiresTwoOtherVerifiedBundles:z.literal(true)}),
  hostLifecycle:z.object({physicalHostPrimitive:z.literal(true),sqlHoldOrchestrator:z.literal('not_exercised'),
    ownInhibitReplay:z.literal(true),foreignInhibitPreserved:z.literal(true),actualPid1WorkspaceStopAndStart:z.literal(true),
    uncommittedBytesAndInodePreserved:z.literal(true),additionalDedicatedServiceStoppedAndResumed:z.literal(true),
    unregisteredWorkerAccountRefused:z.literal(true),unregisteredRootRuntimeRefused:z.literal(true),unrelatedOpaqueMappingAllowed:z.literal(true),sourceLockHeldThroughout:z.literal(true),helperRetainsLockAfterParentScopeCloses:z.literal(true),
    cleanupControlJobJoined:z.literal(true),foreignActiveCleanupEnvironmentRefused:z.literal(true),
    foreignActiveBackendPermissionRefused:z.literal(true),backendPermissionRemovedBeforeClosure:z.literal(true),applicationStopLeavesStorageAvailable:z.literal(true)}),
  capture:z.object({actualThreeDatabaseRestore:z.literal(true),officialTemporalSchemas:z.literal(true),
    rawImageBytesAndInnerInodePreserved:z.literal(true),closedSdkWalRestored:z.literal(true),
    frozenTimestampPreserved:z.literal(true),sourceRemainsFrozen:z.literal(true),generation:z.uuid(),
    postgresSystemIdentifier:z.string().regex(/^[0-9]+$/),manifestSha256:z.string().regex(/^[a-f0-9]{64}$/)}),
  authorities:z.object({metadataFixture:z.literal(true),sqlRestore:z.literal('not_exercised'),
    backends:z.object({broker:authorityObservation.extend({realLauncherUid:z.literal(0)}),runtime:authorityObservation.extend({realLauncherUid:z.literal(2001)})})}),
  runtime:z.object({
  actualRootlessContainer:z.literal(true),actualSystemdProcessScope:z.string(),actualResourceLimits:z.literal(true),actualSeccomp:z.literal(true)}),
  storage:z.object({productionPrepareTwice:z.literal(true),productionUnmountTwice:z.literal(true),unexpectedMountAliasPreserved:z.literal(true),
    unmountReopenPreservedPrivateBytesAndInode:z.literal(true),
    commandChildRetainsVolumeLockAfterParentDeath:z.literal(true),competingStorageOperationRefusedUntilChildExit:z.literal(true),
    ownedStorageParentAndChildReaped:z.literal(true),privateSha256:z.string().regex(/^[a-f0-9]{64}$/),poolDevice:z.int(),dataDevice:z.int(),rootDevice:z.int(),loopDevice:z.literal('/dev/loop0'),
    rawRestoreOnDifferentVolumeUuid:z.literal(true),restoredBackingInodeChanged:z.literal(true),restoredPrivateBytesAndInodePreserved:z.literal(true),
    invalidReceiptsPreservedUnclaimedBytes:z.literal(true),sparseRestoredImageRefusedWithoutRepair:z.literal(true),
    interruptedRestorationResumed:z.literal(true),ordinaryPreparationRefusedDuringRestore:z.literal(true),
    sameReceiptReplay:z.literal(true),changedGenerationRefused:z.literal(true)})});
const observations:Array<z.infer<typeof evidence>>=[];
const targetEvidence=z.object({newTargetKernelAndMachine:z.literal(true),freshPostgresIdentityAndOuterVolume:z.literal(true),
  actualAuthenticatedDecryptionAndMatchingDatabases:z.literal(true),actualCapturedStatePublishedAndWalOpenedByServiceUid:z.literal(true),
  actualWorkspacePrivateBytesAndInnerInodePreserved:z.literal(true),wrongManifestAndForeignStatePreserved:z.literal(true),
  lostStateMoveReplyAndInterruptedImageClaimRecovered:z.literal(true),completedRetryPreservedDirectoriesImageAndDatabaseOids:z.literal(true),
  startupInhibitRetainedAndConsumersClosed:z.literal(true),sourceInstance:z.uuid(),scope:z.literal('closed_target_preparation'),
  historyBinding:z.object({actualRestoredSqlFloors:z.literal(true),actualRootAndRuntimeUidImports:z.literal(true),
    incompleteImportsAndWrongSelectorRefused:z.literal(true),actualSingletonLockConflictRefused:z.literal(true),
    committedReplyLostAndReplayPreserved:z.literal(true),sourceHistoryAndCurrentJournalsUnchanged:z.literal(true),historyBoundWhileTargetHeld:z.literal(true),
    scope:z.literal('closed_target_history_binding'),fence:z.literal('controlled_local_fixture_only'),physicalSourceFencingAndActivation:z.literal('not_exercised')}),
  authenticatedAdditionalConsumerState:z.literal(true),additionalConsumerGuard:z.literal('owned_unit_primitive'),physicalSourceFencingAndActivation:z.literal('not_exercised')});
let closedTarget:z.infer<typeof targetEvidence>|undefined;
const liveTargetEvidence=z.object({actualLiveSourceCapture:z.literal(true),actualCapturedNativeJournals:z.literal(true),
 capturedOwnerStatePreserved:z.literal(true),postRpoSourceJobAbsent:z.literal(true),actualUncommittedWorkspaceBytesAndInode:z.literal(true),held:z.literal(true),operationId:z.uuid(),generation:z.uuid(),
 authorityFloors:z.array(z.object({jobId:z.uuid(),generation:z.int().positive(),adoptionId:z.uuid()}))});
let liveTarget:z.infer<typeof liveTargetEvidence>|undefined;
let physicalSourceClosure:unknown;
let restoredServices:unknown;
let remoteQuarantineResult:unknown;
const restoredAuthEvidence=z.object({capturedDeviceWasRevokedAfterRpo:z.literal(true),heldAuthenticationRefused:z.literal(true),
 interruptedReconciliationRetainedHold:z.literal(true),allCapturedDevicesRevoked:z.literal(true),unusedInvitationInvalidated:z.literal(true),
 pushTokensErased:z.literal(true),pendingAndSendingNotificationsCancelled:z.literal(true),inFlightPushAttemptCancelled:z.literal(true),
 actualLoopbackGatewayRejectsOldBearer:z.literal(true),ownerRepairedThroughGateway:z.literal(true),inAppUnreadHistoryPreserved:z.literal(true),
 restoredApplicationRoleCanRead:z.literal(true),apnsCalls:z.literal(0),restoreInhibitRetained:z.literal(true),
 scope:z.literal('sql_activation_with_consumers_inhibited'),remoteReconciliationAndExecution:z.enum(['not_exercised','operator_resolution_before_execution'])});
let restoredCredentials:z.infer<typeof restoredAuthEvidence>|undefined;
const stagedInputs=new Map<string,string>(),repository=new URL('../../../',import.meta.url);
const pipelineInputs=Object.fromEntries(await Promise.all(['tests/proof/service-imports.mts','tests/proof/shared-recovery-authority.mts','package-lock.json']
  .map(async path=>[path,hashBytes(await readFile(new URL(path,repository)))] as const)));
try {
  for(let index=0;index<2;index++){
    const {httpHooks}=createHttpHooks({allowedHosts:[]});
    const authority=externalFence?await(async()=>{
      const storage=join(runDirectory,'authority-'+index);const {mkdir}=await import('node:fs/promises');await mkdir(storage,{mode:0o700});
      const authority=await sharedRecoveryAuthority(storage);externalAuthorities.push({storage,authority});return authority;
    })():null;
    const disk=reboot?join(runDirectory,`guest-${index}.qcow2`):null;
    if(disk)execFileSync(join(dirname(qemuPath),'qemu-img'),['create','-f','qcow2','-F','raw','-b',join(directory,'assets',manifest.assets.rootfs),disk],{stdio:'pipe'});
    const options:GuestOptions={sandbox:{vmm:'qemu',qemuPath,accel:'kvm',cpu:'host',imagePath:join(directory,'assets'),
      ...(disk?{rootDiskPath:disk,rootDiskFormat:'qcow2',rootDiskReadOnly:false,rootDiskDeleteOnClose:false}:{}),
      netEnabled:false,autoRestart:false,debug:true,
      append:`console=${process.arch==='arm64'?'ttyAMA0':'ttyS0'} initramfs_async=1 lsm=lockdown,capability,landlock,yama,apparmor apparmor=1`},
      httpHooks,vfs:authority?{mounts:{'/':authority.provider},fuseMount:'/recovery-authority'}:null,rootfs:{mode:'cow'},tmpfs:{},env:{},cpus:2,memory:'3G',startTimeoutMs:60000,
      debugLog:(component,message)=>{if(component==='error')process.stderr.write(message+'\n');}};
    const vm=await VM.create(options);
    const guest:Guest={vm,pid:null,birth:null,options,disk,history:[]};guests.push(guest);
    await vm.start();
    await recordGuest(guest);
  }
  for(const guest of guests){
    let vm=guest.vm;
    for(const name of ['guest.sh','storage.py','storage-lock.py','restore-storage.py','restore-stage.py','restore-state.py','restore-databases.py','live-restore-source.py','retire-metadata.py','authority-import.py','capture.py','temporal-credentials.py','capture-interruption.py']){const bytes=inputs.get(name);assert.ok(bytes);await vm.fs.writeFile('/opt/crew-owned-proof/'+name,bytes);}
    if(externalFence)await vm.fs.writeFile('/opt/crew-owned-proof/shared-fence.json','{"directory":"/recovery-authority/fence"}\n');
    if(fixtureDirectory){
      const liveProgram=inputs.get('capture-live.mjs');assert.ok(liveProgram);
      await vm.fs.writeFile('/opt/crew-owned-proof/capture-live.mjs',liveProgram);
      const workload=inputs.get('source-workload.mjs');assert.ok(workload);
      await vm.fs.writeFile('/opt/crew-owned-proof/source-workload.mjs',workload);
      if(active)await vm.fs.writeFile('/opt/crew-owned-proof/active-source-workload.json',JSON.stringify({version:1,remoteQuarantine}));
      const encryption=inputs.get('source-encryption.mjs');assert.ok(encryption);
      await vm.fs.writeFile('/opt/crew-owned-proof/source-encryption.mjs',encryption);
      if(encryptionFailure)await vm.fs.writeFile('/opt/crew-owned-proof/encryption-failure.json','{"version":1}\n');
      const brokerDiagnostic=inputs.get('broker-diagnostic.mjs');assert.ok(brokerDiagnostic);
      await vm.fs.writeFile('/opt/crew-owned-proof/broker-diagnostic.mjs',brokerDiagnostic);
      const runtimeDiagnostic=inputs.get('runtime-diagnostic.mjs');assert.ok(runtimeDiagnostic);
      await vm.fs.writeFile('/opt/crew-owned-proof/runtime-diagnostic.mjs',runtimeDiagnostic);
      await vm.fs.writeFile('/opt/crew-owned-proof/live-images.json',JSON.stringify(Object.fromEntries(Object.entries(liveImages).map(([name,x])=>[name,x.imageId]))));
      for(const [name,fixture] of Object.entries(liveImages))
        await vm.fs.writeFile('/opt/crew-owned-proof/'+name+'.tar',createReadStream(fixture.archive));
    }
    const prefix='/opt/crew-owned-proof/authority-programs';
    const stage=async(path:string,bytes:Buffer)=>{
      const digest=hashBytes(bytes),previous=stagedInputs.get(path);
      if(previous)assert.equal(previous,digest,'Staged input changed between guests');stagedInputs.set(path,digest);
      await vm.fs.mkdir(dirname(join(prefix,path)),{recursive:true});await vm.fs.writeFile(join(prefix,path),bytes);
    };
    await stage('package.json',await readFile(new URL('package.json',repository)));
    const stagePackage=createProofPackageStager({repository,stage});
    const paths=['src/service/job-authority-import.ts','tests/proof/ubuntu-systemd/authority-adopt.mts','tests/proof/ubuntu-systemd/authority-initialize.mts','tests/proof/ubuntu-systemd/capture.mts','tests/proof/ubuntu-systemd/capture-host.mts','tests/proof/ubuntu-systemd/capture-artifacts.mts','tests/proof/ubuntu-systemd/capture-operator.mts'];
    for(const path of paths)await stage(path,await readFile(new URL(path,repository)));
    await stageServiceImports({repository,paths,stage,stagePackage});
    for(const name of ['capture-host.py','capture-files.py','restore-files.py','restore-databases.py','restore-target.py','backup-crypto.py','workspace-filesystem.py','service_inventory.py','accounts.py']){
      const path='deploy/vm/'+name;await stage(path,await readFile(new URL(path,repository)));
    }
    for(const name of await readdir(new URL('src/service/sql/',repository))){
      assert.match(name,/^[0-9]{3}-[a-z0-9-]+\.sql$/);
      const path='src/service/sql/'+name;await stage(path,await readFile(new URL(path,repository)));
    }
    let result=await vm.exec(['/bin/bash','/opt/crew-owned-proof/guest.sh',...(fixtureDirectory?[reboot?'live-reboot':'live']:[])],
      {signal:AbortSignal.timeout(fixtureDirectory?1200000:420000)});
    if(reboot && result.exitCode===0){
      await writeFile(join(runDirectory,`guest-${observations.length}-before-reboot.log`),result.stdout+'\n'+result.stderr,{mode:0o600,flag:'wx'});
      const before=guest.history.at(-1);assert.ok(before && guest.disk);
      const saved=z.object({bootId:z.uuid(),machineId:z.string().regex(/^[a-f0-9]{32}$/)})
        .parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/source-reboot.json')).toString('utf8')));
      try{const requested=await vm.exec(['/usr/bin/systemctl','reboot','--no-block'],{signal:AbortSignal.timeout(15000)});assert.equal(requested.exitCode,0);}
      catch(error){
        await writeFile(join(runDirectory,`guest-${observations.length}-reboot-reply.log`),String(error)+'\n',{mode:0o600,flag:'wx'});
      }
      const deadline=Date.now()+60000;
      while(vm.getHostPid()!==null || await birth(before.pid)===before.birth){
        assert.ok(Date.now()<deadline,'Original kernel must stop and its QEMU must be reaped');await delay(100);
      }
      await vm.close();
      vm=await VM.create(guest.options);guest.vm=vm;
      await vm.start();await recordGuest(guest);
      const after=guest.history.at(-1);assert.ok(after);assert.notEqual(after.birth,before.birth);
      result=await vm.exec(['/bin/bash','/opt/crew-owned-proof/guest.sh','finish-reboot'],{signal:AbortSignal.timeout(600000)});
      if(result.exitCode===0){
        const final=evidence.parse(JSON.parse(result.stdout.trim().split('\n').at(-1)??''));
        assert.notEqual(final.bootId,saved.bootId);assert.equal(final.machineId,saved.machineId);
        assert.equal(final.liveSource?.actualVmRebootRecovery,true);
        reboots.push({before,after,oldBootId:saved.bootId,newBootId:final.bootId,machineId:final.machineId,disk:guest.disk});
      }
    }
    await writeFile(join(runDirectory,`guest-${observations.length}.log`),result.stdout+'\n'+result.stderr,{mode:0o600,flag:'wx'});
    if(result.exitCode!==0){
      const hostDiagnostics=await vm.exec(['/usr/bin/python3','-c',`from pathlib import Path
import os,subprocess
directory=Path('/var/lib/crew/backup-capture/diagnostics')
logs=sorted(directory.glob('host-*.log'),key=lambda p:p.stat().st_mtime_ns)[-8:]
data=b''.join(p.read_bytes()[-65536:]+b'\\n' for p in logs)
storage=sorted(Path('/var/lib/crew/install-logs').glob('workspace-storage-*.log'),key=lambda p:p.stat().st_mtime_ns)[-8:]
data+=b''.join(p.read_bytes()[-16384:]+b'\\n' for p in storage)
allocator=Path('/var/lib/crew/install-logs/allocator-startup.private.log')
if allocator.exists(): data+=allocator.read_bytes()[-32768:]+b'\\n'
broker=Path('/var/lib/crew/install-logs/broker-startup.private.log')
if broker.exists(): data+=broker.read_bytes()[-65536:]+b'\\n'
runtime=Path('/var/lib/crew/runtime-state/runtime-startup.private.log')
if runtime.exists(): data+=runtime.read_bytes()[-65536:]+b'\\n'
for name in ['broker/broker.json','runtime-state/runtime.json','worker/jobs/source-workload-progress.json']:
 path=Path('/var/lib/crew')/name
 if path.is_file(): data+=b'\\nOWNED STATE '+name.encode()+b'\\n'+path.read_bytes()[-131072:]+b'\\n'
query="SELECT json_build_object('jobs',(SELECT json_agg(state) FROM birbcrew_ts.coding_jobs),'operations',(SELECT json_agg(json_build_object('jobId',job_id,'operationId',operation_id,'generation',generation,'nativeCallId',native_call_id,'state',state,'physicalStartNonce',physical_start_nonce,'delivered',delivered_at IS NOT NULL,'runtimeReceipt',runtime_result_receipt,'effectReceipt',effect_result_receipt)) FROM birbcrew_ts.job_operations),'executions',(SELECT json_agg(json_build_object('jobId',job_id,'generation',generation,'state',state)) FROM birbcrew_ts.job_executions))"
diagnostic=subprocess.run(['/usr/lib/postgresql/16/bin/psql','-X','-At','--dbname=crew_capture_live','--command='+query],capture_output=True,timeout=15)
data+=b'\\nOWNED SQL STATE\\n'+diagnostic.stdout[-262144:]+diagnostic.stderr[-4096:]+b'\\n'
interruption=Path('/opt/crew-owned-proof/source-interruption-observation.json')
if interruption.exists(): data+=interruption.read_bytes()[-65536:]+b'\\n'
restore=Path('/var/lib/crew/owned-database-restore')
for path in [restore/'proof.log',Path('/var/log/postgresql/postgresql-16-owned_restore.log'),*sorted(restore.glob('database-*.failed'))[-8:]]:
 if path.exists(): data+=path.read_bytes()[-32768:]+b'\\n'
result=subprocess.run(['journalctl','--no-pager','-n','120','-u','crew-backup-drain.service','-u','crew-broker.service','-u','crew-runtime.service','-u','crew-workspace-allocator.service','-u','crew-workspace-filesystem.service','-u','crew-temporal.service','-u','crew-coding.service','-u','crew-backup-capture.service','-u','crew-backup-recover.service'],capture_output=True)
with open('/opt/crew-owned-proof/host-diagnostics.private.log','wb') as f:
 os.fchmod(f.fileno(),0o600);f.write(data+result.stdout[-65536:])
`],{signal:AbortSignal.timeout(15000)});
      assert.equal(hostDiagnostics.exitCode,0,'Private host diagnostic collection failed');
      for(const [label,path] of [['capture','/opt/crew-owned-proof/capture-private.log'],
        ['host','/opt/crew-owned-proof/host-diagnostics.private.log'],
        ['postgres','/var/log/postgresql/postgresql-16-main.log']]){
        try{
          const bytes=await vm.fs.readFile(path);
          assert.ok(bytes.length<=1024*1024,'Private guest diagnostic exceeds its bound');
          await writeFile(join(runDirectory,`guest-${observations.length}-${label}.private.log`),bytes,{mode:0o600,flag:'wx'});
        }catch{
          // Diagnostic collection must not replace the original failed gate.
          await writeFile(join(runDirectory,`guest-${observations.length}-${label}.unavailable`),'Private diagnostic unavailable\n',{mode:0o600,flag:'wx'});
        }
      }
    }
    assert.equal(result.exitCode,0,`Inspect owned guest log in ${runDirectory}`);
    observations.push(evidence.parse(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '')));
    if(fixtureDirectory)assert.equal(observations.at(-1)?.liveSource?.installationCommit,provenance.installationCommit);
    assert.equal(observations.at(-1)?.sourceWorkload!==undefined,active);
    assert.equal(observations.at(-1)?.sourceEncryption!==undefined,encryptionFailure);
    if(active){assert.equal(observations.at(-1)?.liveSource?.workload,'active_native_jobs');
      assert.equal(observations.at(-1)?.liveSource?.activeNativeAndWatchWorkload,'native_running_pause_and_stop');}
  }
  assert.notEqual(observations[0].bootId,observations[1].bootId);
  assert.notEqual(observations[0].machineId,observations[1].machineId);
  assert.equal(reboots.length,reboot?2:0);
  assert.notEqual(observations[0].storage.privateSha256,observations[1].storage.privateSha256);
  assert.notEqual(observations[0].capture.postgresSystemIdentifier,observations[1].capture.postgresSystemIdentifier);
  assert.equal(observations[0].storage.poolDevice,observations[1].storage.poolDevice);
  if(restoreTarget){
    const source=guests[0];assert.ok(source);
    const liveGeneration=liveRestore?observations[0].liveSource?.generation:undefined;
    if(liveRestore)assert.ok(liveGeneration);
    const transfer=await source.vm.exec(liveRestore?['/usr/bin/python3','/opt/crew-owned-proof/live-restore-source.py','export',liveGeneration??'']:['/usr/bin/python3','-c',`import hashlib,importlib.util,json,os
from pathlib import Path
base=Path('/opt/crew-owned-proof')
spec=importlib.util.spec_from_file_location('owned_transfer_crypto',base/'authority-programs/deploy/vm/backup-crypto.py')
crypto=importlib.util.module_from_spec(spec);spec.loader.exec_module(crypto)
source=json.loads((base/'capture-request.json').read_text())
deployment=json.loads(Path('/var/lib/crew/deployment.json').read_text())
outbox=Path('/var/lib/crew/owned-restore-transfer');outbox.mkdir(mode=0o700)
bundle=crypto.pack(Path('/var/lib/crew/backup-capture/owned/generation'),outbox,base/'recipient',base/'signing.pem',Path(deployment['runtime'])/'age')
private=Path('/var/lib/crew/workspaces/uncommitted-private')
source.update(bundle=str(bundle),machineId=Path('/etc/machine-id').read_text().strip(),
 bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
 manifestSha256=hashlib.sha256(Path('/var/lib/crew/backup-capture/owned/generation/manifest.json').read_bytes()).hexdigest(),
 memberId=json.loads((base/'capture-sql.json').read_text())['memberId'],
 workspacePrivate={'inode':private.stat().st_ino,'sha256':hashlib.sha256(private.read_bytes()).hexdigest()})
path=base/'restore-transfer.json';path.write_text(json.dumps(source));path.chmod(0o600)
`],{signal:AbortSignal.timeout(120000)});
    await writeFile(join(runDirectory,'restore-transfer.log'),transfer.stdout+'\n'+transfer.stderr,{mode:0o600});
    assert.equal(transfer.exitCode,0);
    const transferBytes=await source.vm.fs.readFile('/opt/crew-owned-proof/restore-transfer.json');
    const selected=z.object({bundle:z.string().startsWith('/'),sourceInstance:z.uuid(),installationId:z.uuid()}).parse(JSON.parse(transferBytes.toString('utf8')));
    let remoteRecord:Buffer|undefined;
    if(remoteQuarantine){
      const helper=inputs.get('restore-remote.mjs');assert.ok(helper);
      await source.vm.fs.writeFile('/opt/crew-owned-proof/restore-remote.mjs',helper);
      const runtime=z.object({runtime:z.string()}).parse(JSON.parse((await source.vm.fs.readFile('/var/lib/crew/deployment.json')).toString('utf8'))).runtime;
      const published=await source.vm.exec([runtime+'/node','/opt/crew-owned-proof/restore-remote.mjs','source',liveGeneration??''],{signal:AbortSignal.timeout(120000)});
      await writeFile(join(runDirectory,'post-rpo-remote-source.log'),published.stdout+'\n'+published.stderr,{mode:0o600});assert.equal(published.exitCode,0,'Inspect post-rpo-remote-source.log');
      z.object({actualLocalPush:z.literal(true),actualCliDraftPosts:z.literal(2),postRpoJobRetainedSeparately:z.literal(true)}).parse(JSON.parse(published.stdout));
      remoteRecord=await source.vm.fs.readFile('/opt/crew-owned-proof/post-rpo-remote.json');assert.ok(remoteRecord.length<=1024*1024);
    }
    if(liveRestore)await guests[1].vm.close();
    const {httpHooks}=createHttpHooks({allowedHosts:[]});
    const options:GuestOptions={...source.options,httpHooks};
    const vm=await VM.create(options),guest:Guest={vm,pid:null,birth:null,options,disk:null,history:[]};guests.push(guest);
    await vm.start();await recordGuest(guest);
    const prefix='/opt/crew-owned-proof/authority-programs';
    for(const name of ['capture-host.py','capture-files.py','restore-files.py','restore-databases.py','restore-target.py','backup-crypto.py','workspace-filesystem.py','service_inventory.py','accounts.py']){
      const path='deploy/vm/'+name,bytes=await readFile(new URL(path,repository));
      assert.equal(stagedInputs.get(path),hashBytes(bytes));
      await vm.fs.mkdir(dirname(join(prefix,path)),{recursive:true});await vm.fs.writeFile(join(prefix,path),bytes);
    }
    await vm.fs.writeFile('/opt/crew-owned-proof/restore-transfer.json',transferBytes);
    const proofName=liveRestore?'live-restore-target.py':'restore-target.py';
    const proof=inputs.get(proofName);assert.ok(proof);await vm.fs.writeFile('/opt/crew-owned-proof/'+proofName,proof);
    await vm.fs.mkdir('/opt/crew-owned-proof/restore-bundle',{recursive:true});
    for(const name of ['archive.age','envelope.json']){
      const bytes=await source.vm.fs.readFile(join(selected.bundle,name));assert.ok(bytes.length<=512*1024**2);
      await vm.fs.writeFile('/opt/crew-owned-proof/restore-bundle/'+name,bytes);
    }
    for(const name of ['identity','verification.pem'])await vm.fs.writeFile('/opt/crew-owned-proof/'+name,await source.vm.fs.readFile('/opt/crew-owned-proof/'+name));
    await vm.fs.writeFile('/opt/crew-owned-proof/source-workspace-plan.json',await source.vm.fs.readFile(liveRestore?'/opt/crew-owned-proof/source-workspace-plan.json':'/var/lib/crew/owned-restore-stage/good/configuration/public/roots/0/workspace-filesystem.json'));
    if(liveRestore){
      await vm.fs.writeFile('/opt/crew-owned-proof/live-images.json',JSON.stringify(Object.fromEntries(Object.entries(liveImages).map(([name,x])=>[name,x.imageId]))));
      for(const [name,fixture] of Object.entries(liveImages))await vm.fs.writeFile('/opt/crew-owned-proof/'+name+'.tar',createReadStream(fixture.archive));
    }
    const result=await vm.exec(['/usr/bin/python3','/opt/crew-owned-proof/'+proofName],{signal:AbortSignal.timeout(360000)});
    await writeFile(join(runDirectory,'restore-target.log'),result.stdout+'\n'+result.stderr,{mode:0o600});
    if(result.exitCode!==0){
      const diagnostics=await vm.exec(['/usr/bin/python3','-c',`from pathlib import Path
paths=[Path('/opt/crew-owned-proof/restore-target.private.log'),Path('/opt/crew-owned-proof/live-restore-target.private.log'),Path('/var/log/postgresql/postgresql-16-main.log')]
paths+=list(Path('/var/lib/crew/restore').glob('*/database-*.failed'))[-8:]
Path('/opt/crew-owned-proof/restore-target-diagnostics.private.log').write_bytes(b'\\n'.join(path.read_bytes()[-65536:] for path in paths if path.is_file()))
`],{signal:AbortSignal.timeout(15000)});
      assert.equal(diagnostics.exitCode,0);
      await writeFile(join(runDirectory,'restore-target.private.log'),await vm.fs.readFile('/opt/crew-owned-proof/restore-target-diagnostics.private.log'),{mode:0o600});
    }
    assert.equal(result.exitCode,0,'Inspect restore-target.log');
    if(liveRestore){
      liveTarget=liveTargetEvidence.parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/live-target-prepared.json')).toString('utf8')));
      const deployment=z.object({release:z.string(),runtime:z.string()}).parse(JSON.parse((await vm.fs.readFile('/var/lib/crew/deployment.json')).toString('utf8')));
      const history=deployment.release+'/tests/proof/ubuntu-systemd/restore-history.mts';
      async function targetHistory(phase:string){
        assert.ok(liveTarget);
        const result=await vm.exec([deployment.runtime+'/node',history,liveTarget.operationId,phase],{signal:AbortSignal.timeout(120000)});
        await writeFile(join(runDirectory,'live-target-'+phase+'.log'),result.stdout+'\n'+result.stderr,{mode:0o600});
        assert.equal(result.exitCode,0,'Inspect live target '+phase+' log');
      }
      await targetHistory('before-fence');
      const refusal=z.object({targetAcceptanceRefused:z.literal(true),sourceStillOwnsAuthority:z.literal(true),targetHeld:z.literal(true)})
        .parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/live-before-fence.json')).toString('utf8')));
      assert.equal(refusal.targetAcceptanceRefused,true);
      const fenced=await source.vm.exec(['/usr/bin/python3','/opt/crew-owned-proof/live-restore-source.py','fence',liveGeneration??''],{signal:AbortSignal.timeout(240000)});
      await writeFile(join(runDirectory,'source-physical-fence.log'),fenced.stdout+'\n'+fenced.stderr,{mode:0o600});assert.equal(fenced.exitCode,0);
      const closure=await source.vm.fs.readFile('/opt/crew-owned-proof/source-physical-fence.json');
      await writeFile(join(runDirectory,'source-physical-fence.private.json'),closure,{mode:0o600});
      physicalSourceClosure=z.object({sourceInstance:z.uuid(),generation:z.uuid(),noDedicatedAccountProcesses:z.literal(true),
        apisPreviouslyResponsiveNowUnavailable:z.literal(true),oldSqlStillActive:z.literal(true),kernelStillReachable:z.literal(true)})
        .parse(JSON.parse(closure.toString('utf8')));
      await vm.fs.writeFile('/opt/crew-owned-proof/source-physical-fence.json',closure);
      await targetHistory('bind');
      const bound=z.object({historyBoundWhileTargetHeld:z.literal(true),actualRootAndRuntimeUidImports:z.literal(true),fence:z.literal('shared_external_posix')})
        .parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/restore-history-evidence.json')).toString('utf8')));
      assert.equal(bound.historyBoundWhileTargetHeld,true);
      const stale=`import assert from 'node:assert/strict';
import {FileRecoveryFence} from ${JSON.stringify(deployment.release+'/src/service/recovery-fence.ts')};
const f=new FileRecoveryFence('/recovery-authority/fence'),seen=await f.observeOwnership(${JSON.stringify(selected.installationId)});
assert.notEqual(seen.instance,${JSON.stringify(selected.sourceInstance)});assert.equal(seen.phase,'restored');assert.equal(seen.generation,${JSON.stringify(liveGeneration)});
await assert.rejects(f.verifyOwner(${JSON.stringify(selected.installationId)},${JSON.stringify(selected.sourceInstance)}),/fenced|mismatch/i);`;
      const staleResult=await source.vm.exec([deployment.runtime+'/node','--input-type=module','-e',stale]);assert.equal(staleResult.exitCode,0);
      const reachable=await source.vm.exec(['/usr/bin/cat','/proc/sys/kernel/random/boot_id']);assert.equal(reachable.exitCode,0);
      const held=await vm.exec(['/usr/lib/postgresql/16/bin/psql','-X','-At','--dbname=crew_capture_live','--command=SELECT phase FROM birbcrew_ts.recovery_control']);
      assert.equal(held.exitCode,0);assert.equal(held.stdout.trim(),'restored');
      for(const name of ['restored-auth-fixture.json','post-rpo-device-revocation.json'])
        await vm.fs.writeFile('/opt/crew-owned-proof/'+name,await source.vm.fs.readFile('/opt/crew-owned-proof/'+name));
      if(remoteQuarantine){
        assert.ok(remoteRecord);
        const helper=inputs.get('restore-remote.mjs');assert.ok(helper);
        await vm.fs.writeFile('/opt/crew-owned-proof/restore-remote.mjs',helper);
        await vm.fs.writeFile('/opt/crew-owned-proof/post-rpo-remote.json',remoteRecord);
        const inspected=await vm.exec([deployment.runtime+'/node','/opt/crew-owned-proof/restore-remote.mjs',remoteResolution?'target-resolve':'target',liveTarget.operationId],{signal:AbortSignal.timeout(120000)});
        await writeFile(join(runDirectory,'restore-remote.log'),inspected.stdout+'\n'+inspected.stderr,{mode:0o600});assert.equal(inspected.exitCode,0,'Inspect restore-remote.log');
        const schema=z.object({scope:z.literal('owned_controlled_remote_quarantine'),resolution:z.literal(remoteResolution?'retained_remote_stopped_jobs_reserved_lost_ids':'not_exercised'),retainedJobPresent:z.literal(true),postRpoThirdJobAbsent:z.literal(true),
          postRpoOperationIdsAbsent:z.literal(true),sourceActualLocalPush:z.literal(true),sourceActualCliDraftPosts:z.literal(2),actualTargetCredentialUidCliReads:z.literal(true),
          durableQuarantineIssues:z.literal(4),coreAndFenceActivationRefused:z.literal(true),restoreInhibitRetained:z.literal(true),targetRemoteWrites:z.literal(0),
          remoteObservationUnchanged:z.literal(true),remoteRecordDigest:z.string().regex(/^[a-f0-9]{64}$/)});
        const observed=schema.parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/restore-remote-evidence.json')).toString('utf8')));
        const verified=await source.vm.exec([deployment.runtime+'/node','/opt/crew-owned-proof/restore-remote.mjs','verify-source',liveGeneration??''],{signal:AbortSignal.timeout(30000)});
        await writeFile(join(runDirectory,'post-rpo-remote-preserved.log'),verified.stdout+'\n'+verified.stderr,{mode:0o600});assert.equal(verified.exitCode,0);
        const original=z.object({originalRemoteRefsAndPullsPreserved:z.literal(true),recordDigest:z.string()}).parse(JSON.parse(verified.stdout));
        assert.equal(original.recordDigest,observed.remoteRecordDigest);
        assert.deepEqual(await source.vm.fs.readFile('/opt/crew-owned-proof/post-rpo-remote.json'),remoteRecord);
        const closed=await vm.exec(['/usr/bin/python3','-c',`import importlib.util,json
from pathlib import Path
d=json.loads(Path('/var/lib/crew/deployment.json').read_text());s=importlib.util.spec_from_file_location('owned_remote_closed',Path(d['release'])/'deploy/vm/restore-databases.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.closed_target(d['installationId'])`]);
        assert.equal(closed.exitCode,0,'Remote quarantine must retain consumer closure');
        remoteQuarantineResult={...observed,originalSourceRemoteObjectsPreserved:true};
      }
      if(!remoteQuarantine||remoteResolution){
        if(!remoteResolution){
        const auth=await vm.exec([deployment.runtime+'/node',deployment.release+'/tests/proof/ubuntu-systemd/restore-auth.mts',liveTarget.operationId],
          {signal:AbortSignal.timeout(120000)});
        await writeFile(join(runDirectory,'restore-auth.log'),auth.stdout+'\n'+auth.stderr,{mode:0o600});assert.equal(auth.exitCode,0,'Inspect restore-auth.log');
        }
        restoredCredentials=restoredAuthEvidence.parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/restore-auth-evidence.json')).toString('utf8')));
        const closed=await vm.exec(['/usr/bin/python3','-c',`import importlib.util,json
from pathlib import Path
d=json.loads(Path('/var/lib/crew/deployment.json').read_text());s=importlib.util.spec_from_file_location('owned_closed',Path(d['release'])/'deploy/vm/restore-databases.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.closed_target(d['installationId'])`]);
        await writeFile(join(runDirectory,'restore-consumer-closure.log'),closed.stdout+'\n'+closed.stderr,{mode:0o600});
        assert.equal(closed.exitCode,0,'Consumers must remain closed after SQL activation');
        const started=await vm.exec([deployment.runtime+'/node',deployment.release+'/tests/proof/ubuntu-systemd/restore-services.mjs',remoteResolution?'start-resolved':'start'],
          {signal:AbortSignal.timeout(360000)});
        await writeFile(join(runDirectory,'restore-services-start.log'),started.stdout+'\n'+started.stderr,{mode:0o600});
        if(started.exitCode!==0){
          const logs=await vm.exec(['journalctl','--no-pager','-n','200','-u','crew-workspace-filesystem.service','-u','crew-workspace-allocator.service',
            '-u','crew-broker.service','-u','crew-runtime.service','-u','crew-temporal.service','-u','crew-coding.service','-u','crew-gateway.service']);
          await writeFile(join(runDirectory,'restore-services.private.log'),logs.stdout.slice(-131072)+'\n'+logs.stderr.slice(-16384),{mode:0o600});
        }
        assert.equal(started.exitCode,0,'Inspect restore-services-start.log and private unit diagnostics');
        const services=z.object({actualAllocatorBrokerRuntimeTemporalGatewayAndWorker:z.literal(true),originalAllocatorRegistryAndPolicyPreserved:z.literal(true),
          realImagesAndNewCredentials:z.literal(true),heldAdmissionStartedNoInference:z.literal(true),reconciledRunningJobResumedOnce:z.literal(true),
          ownerPausePreserved:z.literal(!remoteResolution),operatorStoppedAffectedJob:z.literal(remoteResolution),lostJobIdAdmissionRefused:z.literal(remoteResolution),unknownCommandNotReplayed:z.literal(true),actualUncommittedWorkspaceBytesAndInode:z.literal(true),
          actualAcknowledgedSourceResultsAndSelectedHistory:z.literal(true),actualGatewayRejectsOldBearerAndAcceptsRepairedOwner:z.literal(true),publicEdgeAndPushDeliveryClosed:z.literal(true),
          scope:z.literal(remoteResolution?'owned_remote_resolved_services':'owned_no_remote_restored_services'),postRpoRemoteReconciliation:z.literal(remoteResolution?'retained_remote_stopped_jobs':'not_exercised')});
        restoredServices=services.parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/restored-services-evidence.json')).toString('utf8')));
      }
    }else{
      closedTarget=targetEvidence.parse(JSON.parse((await vm.fs.readFile('/opt/crew-owned-proof/restore-target-evidence.json')).toString('utf8')));
      assert.equal(closedTarget.sourceInstance,selected.sourceInstance);
      const alive=await source.vm.exec(['/usr/lib/postgresql/16/bin/psql','-X','-At','--dbname=crew_source','--command=SELECT phase FROM birbcrew_ts.recovery_control']);
      assert.equal(alive.exitCode,0);assert.equal(alive.stdout.trim(),'frozen');
    }
  }
  for(const {vm} of liveRestore?guests.slice(-1):guests){const result=await vm.exec(['findmnt','-n','/var/lib/crew/workspaces']);assert.equal(result.exitCode,0);}
} finally {
  const cleanup=await Promise.allSettled(guests.map(async guest=>{
    const {vm}=guest,pid=vm.getHostPid(),original=pid?await birth(pid):null;
    const history=[...guest.history];
    if(pid && original && !history.some(value=>value.pid===pid && value.birth===original))history.push({pid,birth:original});
    await vm.close();
    for(const value of history){
      for(let attempt=0;attempt<100 && await birth(value.pid)===value.birth;attempt++)await delay(10);
      assert.notEqual(await birth(value.pid),value.birth,'Every owned QEMU process must be reaped');
    }
  }));
  for(const result of cleanup)if(result.status==='rejected')throw new Error('Owned guest cleanup failed',{cause:result.reason});
  await writeFile(join(runDirectory,'resources.json'),JSON.stringify({
    guests:guests.map(({pid,birth,history,disk})=>({pid,birth,history,disk})),ownedGuestsReaped:true})+'\n',{mode:0o600,flag:'wx'});
}
for(const [name,bytes] of inputs)assert.equal(hashBytes(await readFile(new URL(name,import.meta.url))),hashBytes(bytes),'Proof source changed during execution');
for(const [path,digest] of stagedInputs)assert.equal(hashBytes(await readFile(new URL(path,repository))),digest,'Staged source changed during execution');
for(const [path,digest] of Object.entries(pipelineInputs))assert.equal(hashBytes(await readFile(new URL(path,repository))),digest,'Staging pipeline changed during execution');
const result={evidenceDirectory:runDirectory,buildId:manifest.buildId,installationCommit:provenance.installationCommit,
  fullRelease:provenance.fullRelease,liveFixtureImages:liveImages,
  externalAuthorities:externalAuthorities.map(({storage,authority})=>({storage,mutations:authority.mutations})),
  inputs:Object.fromEntries([...inputs].map(([name,bytes])=>[name,hashBytes(bytes)])),
  stagedInputs:Object.fromEntries(stagedInputs),
  pipelineInputs,closedTarget,liveTarget,physicalSourceClosure,restoredCredentials,restoredServices,remoteQuarantine:remoteQuarantineResult,
  guests:guests.map(({pid,birth,history,disk})=>({pid,birth,history,disk})),reboots,observations,twoIndependentKernels:true,bothPoolsMountedWhileBothGuestsAlive:true,
  ownedGuestsReaped:true,networkEnabled:false,coordinatedInstallationRestore:'not_exercised',jobAdmission:fixtureDirectory?'owned_fixture_only':'not_enabled'};
await writeFile(join(runDirectory,'qualification.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify(result));
