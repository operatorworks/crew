import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { BrokerState } from '../../../src/service/job-broker-state.ts';
import { RuntimeState } from '../../../src/service/job-runtime-state.ts';
import { readAuthorityImportTask } from '../../../src/service/job-authority-import-task.ts';

const raw:unknown=JSON.parse(await readFile(process.argv[3],'utf8'));
if(z.object({version:z.literal(1)}).safeParse(raw).success){
  const task=await readAuthorityImportTask(process.argv[3]);
  const digest=task.backend==='broker'
    ?await BrokerState.importRoot({configuration:{...task.state,lockDescriptor:Number(process.env.CREW_BROKER_STATE_FD)},restoration:task.restoration})
    :await RuntimeState.importLocked(task.state,task.restoration);
  console.log(JSON.stringify({digest}));
}else{
const configuration=z.discriminatedUnion('backend',[
  z.object({backend:z.literal('broker'),state:z.object({directory:z.string(),installationId:z.uuid(),instanceId:z.uuid(),policyDigest:z.string()}),
    next:z.object({jobId:z.uuid(),previousGeneration:z.int(),adoptionId:z.uuid()})}),
  z.object({backend:z.literal('runtime'),state:z.object({directory:z.string(),installationId:z.uuid(),policyDigest:z.string(),protocolVersion:z.literal(4)}),
    next:z.object({jobId:z.uuid(),previousGeneration:z.int(),adoptionId:z.uuid()})}),
]).parse(raw);
if(configuration.backend==='broker'){
  const state=await BrokerState.openRoot({mode:'open',configuration:{...configuration.state,lockDescriptor:Number(process.env.CREW_BROKER_STATE_FD)}});
  console.log(JSON.stringify({generation:await state.adopt(configuration.next)}));
}else{
  const state=await RuntimeState.open(configuration.state);
  console.log(JSON.stringify({generation:await state.serial(()=>state.adopt(configuration.next))}));
}
}
