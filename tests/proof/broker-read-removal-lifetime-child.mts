import assert from "node:assert/strict";
import { constants, fstatSync } from "node:fs";
import { lstat, open, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { BrokerProcesses } from "../../src/service/job-broker-processes.ts";
import { BrokerReadRemovalSession } from "../../src/service/job-broker-read-removal.ts";
import { brokerReadRemovalPlan } from "../../src/service/job-broker-read-removal-contract.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";

assert.equal(process.getuid?.(), 0);
assert.equal(process.argv[1], "/opt/crew-broker-scope/tests/proof/broker-read-removal-lifetime-child.mts");
assert.equal(process.argv[2], "--config");
const config = z.strictObject({ directory: z.string().regex(/^\/var\/lib\/crew-broker-scope-proof\/removal-life-[a-f0-9-]{36}$/),
  cgroupRoot: z.literal("/sys/fs/cgroup/crew-broker-fixture"), plan: brokerReadRemovalPlan, mode: z.enum(["wait", "resume"]) })
  .parse(JSON.parse(await readFile(process.argv[3], "utf8")));
assert.equal(fstatSync(Number(process.env.CREW_BROKER_STATE_FD), { bigint: true }).ino,
  (await lstat(config.directory, { bigint: true })).ino);
const intentPath = join(config.directory, "intent.json");
if (config.mode === "wait") {
  const intent = await open(intentPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await intent.writeFile(JSON.stringify(config.plan)); await intent.sync(); } finally { await intent.close(); }
  const parent = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await parent.sync(); } finally { await parent.close(); }
} else assert.equal(canonicalDigest(JSON.parse(await readFile(intentPath, "utf8"))), canonicalDigest(config.plan));
const descriptors = (await readdir("/proc/self/fd")).length;
const processes = await BrokerProcesses.open({ cgroupRoot: config.cgroupRoot, credentialUid: 2000 });
try {
  const session = await BrokerReadRemovalSession.resume(config);
  try {
    if (config.mode === "wait") {
      await writeFile(join(config.directory, "ready"), "ready\n", { flag: "wx", mode: 0o600 });
      const deadline = performance.now() + 10000;
      for (;;) {
        try { await lstat(join(config.directory, "continue")); break; }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
        assert.ok(performance.now() < deadline); await delay(1);
      }
    }
    await session.remove({ plan: config.plan, processes });
  } finally { await session.close(); }
} finally { await processes.close(); }
assert.equal((await readdir("/proc/self/fd")).length, descriptors, "The replacement manager must close every session and process-inventory descriptor before reporting completion");
await writeFile(join(config.directory, "done.json"), JSON.stringify({ actualRemovalResumed: true, allSessionDescriptorsClosed: true }), { flag: "wx", mode: 0o600 });
