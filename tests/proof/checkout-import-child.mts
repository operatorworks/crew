import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { checkoutImport } from "../../src/service/job-checkout-contract.ts";
import { importCheckout } from "../../src/service/job-checkout-import.ts";

assert.equal(process.argv[1], "/opt/crew-candidate-allocator/tests/proof/checkout-import-child.mts");
assert.equal(process.getuid?.(), 65534); assert.equal(process.getgid?.(), 65534); assert.deepEqual(process.getgroups?.(), [65534]);
const config = z.strictObject({ request: checkoutImport, directory: z.string().startsWith("/tmp/crew-checkout-import-owned-"),
  inputDirectory: z.string().startsWith("/tmp/crew-checkout-import-owned-"), canary: z.string().startsWith("/var/lib/crew-candidate-allocator-proof/") })
  .parse(JSON.parse(await readFile("/run/crew-checkout-import-owned.json", "utf8")));
await assert.rejects(readFile(config.canary));
const status = await readFile("/proc/self/status", "utf8");
assert.match(status, /^NoNewPrivs:\s+1$/m); assert.match(status, /^CapEff:\s+0000000000000000$/m);
const receipt = await importCheckout(config.request, { directory: config.directory, inputDirectory: config.inputDirectory, inputOwnerUid: 0 }, AbortSignal.timeout(15000));
process.stdout.write(JSON.stringify({ receipt, helperUid: process.getuid(), quotaGuardInstalled: true, rootCanaryUnavailable: true }) + "\n");
