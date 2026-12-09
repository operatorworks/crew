import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { z } from "zod";
import { RuntimeState, RuntimeRefused, runtimeAttempt } from "../../src/service/job-runtime-state.ts";

const config = z.strictObject({ directory: z.string(), installationId: z.uuid(), policyDigest: z.string() }).parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const state = await RuntimeState.open({ ...config, protocolVersion: 2 });
process.stdout.write(JSON.stringify({ ready: true }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const input = z.strictObject({ action: z.enum(["import-quiesced", "adopt", "reserve", "replace", "quiesce", "terminate", "snapshot", "hold_lock", "authorize-linked-operation"]), value: z.unknown().optional() }).parse(JSON.parse(line));
  try {
    const result = await state.serial(async () => {
      switch (input.action) {
        case "import-quiesced": return state.importQuiesced(input.value);
        case "adopt": return state.adopt(input.value);
        case "authorize-linked-operation": return state.authorizeLinkedOperation(input.value);
        case "reserve": return state.reserve(input.value);
        case "replace": return state.replace(runtimeAttempt.parse(input.value));
        case "quiesce": await state.quiesce(input.value); return null;
        case "terminate": await state.beginTermination(input.value); return null;
        case "snapshot": return state.snapshot();
        case "hold_lock": {
          const child = spawn("/bin/sleep", ["60"], { env: {}, stdio: ["ignore", "ignore", "ignore", state.lockDescriptor] });
          return { pid: z.int().positive().parse(child.pid) };
        }
      }
    });
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } catch (error) {
    if (!(error instanceof RuntimeRefused)) throw error;
    process.stdout.write(JSON.stringify({ code: error.code }) + "\n");
  }
}
