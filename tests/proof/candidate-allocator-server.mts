import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { WorkspaceAllocator } from "../../src/service/job-workspace-allocation.ts";
import { workspaceAllocatorServer } from "../../src/service/job-workspace-service.ts";

const { config } = parseArgs({ options: { config: { type: "string" } }, strict: true }).values;
assert.equal(config,"/var/lib/crew-candidate-allocator-proof/config.json");
try {
  const allocator = await WorkspaceAllocator.fromFile(config);
  await workspaceAllocatorServer(allocator,"/var/lib/crew-candidate-allocator-proof/api/allocator.sock");
  process.stdout.write('{"allocatorReady":true}\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ ownedFixtureAllocatorFailure: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : "unknown" }) + "\n");
  process.exitCode = 1;
}
