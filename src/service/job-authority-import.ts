import { readAuthorityImportTask } from './job-authority-import-task.ts';
import { BrokerState } from './job-broker-state.ts';
import { RuntimeState } from './job-runtime-state.ts';

try{
  const [flag,path,...extra]=process.argv.slice(2);
  if(flag!=='--config' || !path || extra.length)throw new Error('Locked import required');
  const task=await readAuthorityImportTask(path);
  let digest:string;
  if(task.backend==='broker'){
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw new Error('Wrong import account');
    digest=await BrokerState.importRoot({configuration:{...task.state,lockDescriptor:Number(process.env.CREW_BROKER_STATE_FD)},restoration:task.restoration});
  }else{
    if(process.getuid?.()!==task.executionUid || process.geteuid?.()!==task.executionUid)throw new Error('Wrong import account');
    digest=await RuntimeState.importLocked(task.state,task.restoration);
  }
  console.log(JSON.stringify({status:'imported',backend:task.backend,digest}));
}catch{
  console.error(JSON.stringify({status:'held',code:'authority_import_refused'}));process.exitCode=1;
}
