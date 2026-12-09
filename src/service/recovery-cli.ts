/** Operator CLI. The selected module is trusted local deployment code, not an
 * AG-UI argument. It owns pools, external fencing, teardown and DB backup tools. */
import {pathToFileURL} from 'node:url';
import {dirname,resolve} from 'node:path';
import {constants} from 'node:fs';
import {open,rename,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {InstallationRecovery,readRecoveryManifest,RecoveryRefusedError,type RecoveryHooks,type RecoveryPins} from './recovery.ts';
import {InstallationMaintenance} from './installation-maintenance.ts';
import {bindReferenceRestoredHistory} from './reference-restore-history.ts';
import {protectedRootPath,readReferencePrivateJson} from './reference-capture-host.ts';
import type {recoveryGitHubPlan} from './recovery-github-contract.ts';
import type {z} from 'zod';
export interface RecoveryOperator {
 recovery:InstallationRecovery; pins:RecoveryPins; hooks:RecoveryHooks; close():Promise<void>;
 inspectGitHub?:(repository:z.infer<typeof recoveryGitHubPlan>[number]['repository'])=>Promise<unknown>;
}
const [command,modulePath,...args]=process.argv.slice(2);
let operator:RecoveryOperator|undefined;
try {
 if(!modulePath||!['initialize-fence','hold-for-restore','capture','verify','accept-restore','bind-restored-history','inventory-github','review-github','resume','status','maintenance-begin','maintenance-release','maintenance-status','schema-versions'].includes(command)) throw new Error('usage');
 operator=(await import(pathToFileURL(resolve(modulePath)).href)).operator;
 if(!operator||!(operator.recovery instanceof InstallationRecovery)) throw new Error('operator');
 let receipt:unknown;
 switch(command) {
 case 'maintenance-begin': if(args.length!==2) throw new Error('usage');receipt=await new InstallationMaintenance(operator.recovery.pool).begin({holdId:args[0],purpose:args[1]});break;
 case 'maintenance-release': if(args.length!==1) throw new Error('usage');receipt=await new InstallationMaintenance(operator.recovery.pool).release(args[0]);break;
 case 'maintenance-status': if(args.length) throw new Error('usage');{const {rows:[ctrl]}=await operator.recovery.pool.query<{installation_id:string}>('SELECT installation_id FROM birbcrew_ts.recovery_control WHERE singleton');const st=await new InstallationMaintenance(operator.recovery.pool).status();receipt={...st,installationId:ctrl?.installation_id??null};break;}
 case 'schema-versions': if(args.length) throw new Error('usage');{const {rows:[ctrl]}=await operator.recovery.pool.query<{installation_id:string}>('SELECT installation_id FROM birbcrew_ts.recovery_control WHERE singleton');const {rows}=await operator.recovery.pool.query<{version:number}>('SELECT version FROM birbcrew_ts.schema_versions ORDER BY version');receipt={installationId:ctrl?.installation_id??null,versions:rows.map(row=>Number(row.version))};break;}
 case 'initialize-fence': await operator.recovery.initializeFence();receipt={status:'initialized'};break;
 case 'hold-for-restore': if(args.length!==1) throw new Error('usage');receipt=await operator.recovery.holdForRestore(args[0],operator.hooks);break;
 case 'capture': if(args.length!==1) throw new Error('usage');receipt=await operator.recovery.capture(resolve(args[0]),operator.pins,operator.hooks);break;
 case 'verify': if(args.length!==1) throw new Error('usage');{const manifest=await readRecoveryManifest(resolve(args[0]));receipt={status:'verified',generation:manifest.generation};}break;
 case 'accept-restore': if(args.length<2||args.length>3) throw new Error('usage');receipt=await operator.recovery.acceptRestore(resolve(args[0]),operator.pins,args[1],args[2]);break;
 case 'bind-restored-history': if(args.length!==1) throw new Error('usage');receipt=await bindReferenceRestoredHistory(operator.recovery,args[0]);break;
 case 'inventory-github': if(args.length<1||args.length>2||!operator.inspectGitHub)throw new Error('usage');{
  const inv=await operator.recovery.inventoryRestoredGitHub(await readReferencePrivateJson(resolve(args[0])),operator.inspectGitHub);
  let reviewDraftWritten=false;
  if(args[1]&&inv.requiredReview){
   const outPath=resolve(args[1]);
   await protectedRootPath(dirname(outPath),true);
   const tmpPath=resolve(dirname(outPath),`.review-draft-${randomUUID()}.tmp`);
   const fd=await open(tmpPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await fd.writeFile(JSON.stringify(inv.requiredReview)+'\n','utf8');await fd.sync();}
   catch(err){await fd.close().catch(()=>{});await unlink(tmpPath).catch(()=>{});throw err;}
   await fd.close();await rename(tmpPath,outPath);reviewDraftWritten=true;
  }
  receipt={status:inv.status,repositories:inv.repositories,inventoryDigest:inv.inventoryDigest,...(reviewDraftWritten?{reviewDraftWritten:true}:{})};
  break;}
 case 'review-github': if(args.length!==1)throw new Error('usage');
  receipt=await operator.recovery.reviewRestoredGitHub(await readReferencePrivateJson(resolve(args[0])));break;
 case 'resume': if(args.length>1) throw new Error('usage');await operator.recovery.resume(operator.hooks,args[0]?await readRecoveryManifest(resolve(args[0])):null);receipt={status:'active'};break;
 case 'status': {
  const status=await operator.recovery.status();const maxAgeHours=Number(args[0]);
  if(args.length!==1||!Number.isFinite(maxAgeHours)||maxAgeHours<=0) throw new Error('usage');
  const missed=!status.latest||Date.now()-status.latest.completedAt.getTime()>maxAgeHours*3600_000;
  receipt={phase:status.control.phase,lastSuccessfulGeneration:status.latest?.generation??null,lastCompletedAt:status.latest?.completedAt??null,missed};
  if(missed) process.exitCode=2;break;
 }
 }
 console.log(JSON.stringify(receipt));
} catch(error) {
 // Never dump pg connection strings, provider errors, module paths or hook output.
 const message=error instanceof RecoveryRefusedError?error.message:'Recovery operation failed; keep the installation held and inspect private operator diagnostics.';
 console.error(JSON.stringify({status:'failed',message}));process.exitCode=1;
} finally {try{await operator?.close();}catch{process.exitCode=1;}}
