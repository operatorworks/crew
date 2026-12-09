import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { z } from 'zod';
import { brokerRegistryIdentity } from './job-broker-process-contract.ts';
import { restoredAuthorityImport } from './job-authority-import-contract.ts';

const path=z.string().startsWith('/').max(4096).refine(value=>!/[\p{Cc}]/u.test(value));
const task=z.discriminatedUnion('backend',[
  z.strictObject({version:z.literal(1),backend:z.literal('broker'),
    state:brokerRegistryIdentity.extend({directory:path}),restoration:restoredAuthorityImport}),
  z.strictObject({version:z.literal(1),backend:z.literal('runtime'),executionUid:z.int().min(1000).max(60000),
    state:z.strictObject({directory:path,installationId:brokerRegistryIdentity.shape.installationId,policyDigest:z.string().regex(/^[a-f0-9]{64}$/),protocolVersion:z.literal(4)}),
    restoration:restoredAuthorityImport}),
]);

/** Only the Root recovery operator issues these files, after checking its
 * authenticated capture and restored SQL hold. Backends receive no DB secrets. */
export async function readAuthorityImportTask(filePath:string){
  path.parse(filePath);
  if(await realpath(filePath)!==filePath)throw new Error('Invalid import task path');
  const file=await open(filePath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile() || stat.uid!==0 || stat.nlink!==1 || stat.mode&0o037 || stat.size>1048576)throw new Error('Invalid Root import task');
    const buffer=Buffer.alloc(1048577),{bytesRead}=await file.read(buffer,0,buffer.length,0);
    if(bytesRead>1048576)throw new Error('Import task exceeds its bound');
    return task.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead))));
  }finally{await file.close();}
}
