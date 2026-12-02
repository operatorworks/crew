import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { WorkspaceAllocator, WorkspaceAllocationRefused } from "../../../src/service/job-workspace-allocation.ts";

const { config } = parseArgs({ options: { config: { type: "string" } }, strict: true }).values;
if (!config) throw new Error("Fixture configuration missing");
const input = z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("preflight") }),
  z.strictObject({ kind: z.literal("allocate"), jobId: z.uuid() }), z.strictObject({ kind: z.literal("parallel"), jobId: z.uuid() })])
  .parse(JSON.parse(readFileSync(join(dirname(config), "test-request.json"), "utf8")));
try {
  const allocator = await WorkspaceAllocator.fromFile(config);
  const result = input.kind === "preflight" ? await allocator.preflight() : input.kind === "parallel" ?
    await Promise.all(Array.from({ length: 6 }, () => allocator.allocate(input.jobId))) : await allocator.allocate(input.jobId);
  process.stdout.write(JSON.stringify({ result }) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ code: error instanceof WorkspaceAllocationRefused ? error.code : "allocator_recovery_required" }) + "\n");
  process.exitCode = 1;
}
