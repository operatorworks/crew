import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import { CheckoutInstallation, CheckoutInstallationRefused } from "../../src/service/job-checkout-install.ts";
import { checkoutInstallation } from "../../src/service/job-checkout-contract.ts";
import { workspaceLease } from "../../src/service/job-workspace-contract.ts";

assert.equal(process.argv[1], "/opt/crew-candidate-allocator/tests/proof/checkout-install-child.mts");
assert.equal(process.getuid?.(), 1000); assert.equal(process.getgid?.(), 1000); assert.deepEqual(process.getgroups?.(), [1000]);
const input = z.strictObject({ mode: z.enum(["prepare", "inspect"]), lease: workspaceLease, plan: checkoutInstallation, config: z.unknown() })
  .parse(JSON.parse(await readFile("/run/crew-checkout-install-owned.json", "utf8")));
const installer = new CheckoutInstallation(input.config);
await assert.rejects(readdir(input.lease.root + "/workspace"), error => error instanceof Error && "code" in error && error.code === "EACCES");
const report = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
if (input.mode === "inspect") {
  const observation = await installer.inspect(input.lease, input.plan);
  const preparation = await installer.prepare(input.lease, input.plan, AbortSignal.timeout(10000));
  assert.equal(preparation.kind, "retained");
  report({ observation, noNewPermit: true, controllerUid: process.getuid(), workspaceUnreadable: true });
} else {
  const commands = createInterface({ input: process.stdin });
  const prepared = await installer.prepare(input.lease, input.plan, AbortSignal.timeout(10000)); assert.equal(prepared.kind, "fresh");
  if (prepared.kind !== "fresh") throw new Error("Expected original volatile permit");
  report({ prepared: true, controllerUid: process.getuid(), workspaceUnreadable: true });
  for await (const command of commands) {
    assert.equal(command, "apply");
    try { report({ installed: await installer.apply(prepared.permit, AbortSignal.timeout(10000)) }); }
    catch (error) { if (!(error instanceof CheckoutInstallationRefused)) throw error; report({ refused: error.code }); }
    // Parent kills the actual controller after its result, before any SQL ACK.
  }
}
