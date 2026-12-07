import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import { WorkspaceAllocator, workspaceAllocatorConfig } from "../../src/service/job-workspace-allocation.ts";
import { workspaceLease, brokerWorkspaceLease } from "../../src/service/job-workspace-contract.ts";

assert.equal(process.getuid?.(),0);
const base='/var/lib/crew-candidate-allocator-proof';
const saved=z.strictObject({config:workspaceAllocatorConfig,jobId:z.uuid(),workspace:workspaceLease,broker:brokerWorkspaceLease,
  privateDigest:z.string().regex(/^[a-f0-9]{64}$/),bootId:z.uuid(),stateInode:z.string().regex(/^[0-9]+$/)})
  .parse(JSON.parse(await readFile(base+'/cold.json','utf8')));
const allocator=await WorkspaceAllocator.fromFile(base+'/config.json');
try {
  await allocator.preflight();
  assert.deepEqual(await allocator.inspectWorkspace(saved.jobId),saved.workspace);
  assert.deepEqual(await allocator.inspectBroker(saved.jobId),saved.broker);
  assert.equal(createHash('sha256').update(await readFile(saved.workspace.root+'/workspace/private')).digest('hex'),saved.privateDigest);
  process.stdout.write(JSON.stringify({actualAllocatorReopened:true,exactWorkspaceLease:true,exactBrokerLease:true,uncommittedBytesPreserved:true})+'\n');
} finally {await allocator.close();}
