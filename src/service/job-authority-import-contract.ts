import { z } from 'zod';
import { effectScope } from './job-operation-contract.ts';
import { brokerRegistryIdentity } from './job-broker-process-contract.ts';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const uuid=z.uuid().overwrite(value=>value.toLowerCase());
export const restoredAuthorityFloor=effectScope.extend({adoptionId:uuid});

/** Private operator input after backup authentication, source fencing and SQL
 * restoration. A floor records closed authority; it carries no launch handles,
 * read admission, publication grants or permission to resolve an unknown result. */
export const restoredAuthorityImport=z.strictObject({version:z.literal(1),installationId:uuid,
  generation:uuid,manifestSha256:digest,epoch:z.int().positive(),
  sourceBroker:brokerRegistryIdentity,targetBroker:brokerRegistryIdentity,
  sourceRuntimePolicyDigest:digest,targetRuntimePolicyDigest:digest,
  floors:z.array(restoredAuthorityFloor).max(1024),
}).refine(value=>value.sourceBroker.installationId===value.installationId &&
  value.targetBroker.installationId===value.installationId && value.sourceBroker.instanceId!==value.targetBroker.instanceId &&
  new Set(value.floors.map(floor=>floor.jobId)).size===value.floors.length)
  .transform(value=>({...value,floors:value.floors.toSorted((left,right)=>left.jobId.localeCompare(right.jobId))}));

export function importedFloorsMatch(value:{restoredFrom?:z.infer<typeof restoredAuthorityImport>;
  jobs:ReadonlyArray<{jobId:string;generation:number;adoptionId:string;phase:string}>;
  attempts:ReadonlyArray<{jobId:string;generation:number}>}){
  const floors=value.restoredFrom?.floors;
  if(!floors)return true;
  const currentByJob=new Map(value.jobs.map(job=>[job.jobId,job]));
  const floorByJob=new Map(floors.map(floor=>[floor.jobId,floor]));
  return floors.every(floor=>{
    const current=currentByJob.get(floor.jobId);
    return current && (current.generation>floor.generation || current.generation===floor.generation &&
      current.adoptionId===floor.adoptionId && current.phase!=="active");
  }) && value.attempts.every(attempt=>{
    const floor=floorByJob.get(attempt.jobId);return !floor || attempt.generation>floor.generation;
  });
}
