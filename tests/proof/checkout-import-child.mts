import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { z } from "zod";
import { checkoutImport, checkoutWorkerResult } from "../../src/service/job-checkout-contract.ts";

assert.equal(process.argv[1], "/opt/crew-candidate-allocator/tests/proof/checkout-import-child.mts");
assert.equal(process.getuid?.(), 65534); assert.equal(process.getgid?.(), 65534); assert.deepEqual(process.getgroups?.(), [65534]);
const config = z.strictObject({ request: checkoutImport, directory: z.literal("/workspace"),
  inputDirectory: z.literal("/run/crew-checkout"), canary: z.string().startsWith("/var/lib/crew-candidate-allocator-proof/") })
  .parse(JSON.parse(await readFile("/run/crew-checkout-import-owned.json", "utf8")));
await assert.rejects(readFile(config.canary));
const status = await readFile("/proc/self/status", "utf8");
assert.match(status, /^NoNewPrivs:\s+1$/m); assert.match(status, /^CapEff:\s+0000000000000000$/m);
const worker = spawn("/usr/local/bin/crew-checkout-launch", [], { env: {}, stdio: ["ignore", "pipe", "pipe"] });
let stdout = "", stderr = ""; worker.stdout.on("data", bytes => { stdout += bytes.toString(); }); worker.stderr.on("data", bytes => { stderr += bytes.toString(); });
const code = await new Promise<number | null>((resolve, reject) => { worker.once("error", reject); worker.once("close", code => resolve(code)); });
assert.equal(code, 0, stderr); assert.ok(Buffer.byteLength(stdout) <= 32768);
const result = checkoutWorkerResult.parse(JSON.parse(stdout)); assert.equal(result.kind, "imported"); if (result.kind !== "imported") assert.fail();
const receipt = result.receipt;
process.stdout.write(JSON.stringify({ receipt, helperUid: process.getuid(), quotaGuardInstalled: true, rootCanaryUnavailable: true }) + "\n");
