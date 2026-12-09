import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("an ordinary caller cannot start the broker launcher or inspect supplied credential/program paths", async () => {
  assert.notEqual(process.getuid?.(),0,"Run this boundary test as an ordinary service user");
  await assert.rejects(promisify(execFile)(fileURLToPath(new URL("../../.proof/bin/job-broker-launch",import.meta.url)),
    ["/must-not-open","not-an-attempt","1000","1000","/must-not-read-node","/must-not-read-worker","not-a-gate","/must-not-open-views","1000000","1","mutation",String(process.pid)]),
  error => error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.includes('"root_broker_required"'));
});


test("an ordinary caller cannot start the Root broker service or open its state", async () => {
  assert.notEqual(process.getuid?.(),0);
  await assert.rejects(promisify(execFile)(fileURLToPath(new URL("../../.proof/bin/job-broker-service-launch",import.meta.url)),
    ["/must-not-open-state","/must-not-read-node","/must-not-read-service","/must-not-read-config"]),
  error => error instanceof Error && "stderr" in error && typeof error.stderr === "string" && error.stderr.includes('"root_broker_required"'));
});


test("an ordinary caller cannot inspect or kill broker process scopes", async () => {
  assert.notEqual(process.getuid?.(),0);
  await assert.rejects(BrokerProcesses.open({ cgroupRoot: "/sys/fs/cgroup/must-not-open", credentialUid: 1000 }), /broker_process_unproven/);
});
