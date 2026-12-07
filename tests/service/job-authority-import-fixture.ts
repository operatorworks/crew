import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { restoredAuthorityImport, restoredAuthorityFloor } from '../../src/service/job-authority-import-contract.ts';

export function syntheticAuthorityImport(input:{installationId:string;targetInstanceId:string;
  targetBrokerPolicyDigest:string;targetRuntimePolicyDigest:string;floors:Array<z.infer<typeof restoredAuthorityFloor>>}){
  return restoredAuthorityImport.parse({version:1,installationId:input.installationId,generation:randomUUID(),
    manifestSha256:'e'.repeat(64),epoch:1,
    sourceBroker:{installationId:input.installationId,instanceId:randomUUID(),policyDigest:'b'.repeat(64)},
    targetBroker:{installationId:input.installationId,instanceId:input.targetInstanceId,policyDigest:input.targetBrokerPolicyDigest},
    sourceRuntimePolicyDigest:'c'.repeat(64),targetRuntimePolicyDigest:input.targetRuntimePolicyDigest,floors:input.floors});
}
