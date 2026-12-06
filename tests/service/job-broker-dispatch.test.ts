import assert from "node:assert/strict";
import test from "node:test";
import { JobBroker } from "../../src/service/job-broker.ts";
import { BrokerReadDispatch } from "../../src/service/job-broker-read-dispatch.ts";
import { BrokerDispatch } from "../../src/service/job-broker-dispatch.ts";
import { BrokerWatchDispatch } from "../../src/service/job-watch-dispatch.ts";
import { brokerDispatchConfiguration } from "../../src/service/job-broker-program-contract.ts";

test("ordinary callers cannot construct production dispatch or inspect supplied service dependencies", () => {
  assert.notEqual(process.getuid?.(), 0);
  const unavailable = new Proxy({}, { get() { throw new Error("Dependencies were inspected before Root admission"); } });
  for (const constructor of [JobBroker, BrokerDispatch, BrokerReadDispatch,BrokerWatchDispatch]) assert.throws(() => Reflect.construct(constructor, [unavailable]), /broker_recovery_required/);
});

test("the protected dispatcher configuration has fixed programs and identities without command or credential parameters", () => {
  const config = { launcher: "/opt/crew/bin/job-broker-launch", node: "/opt/crew/bin/node", worker: "/opt/crew/src/service/job-broker-worker.ts", readWorker: "/opt/crew/src/service/job-push-read-worker.ts", watchWorker: "/opt/crew/src/service/job-watch-worker.ts",
    programs: { credentialHelper: "/opt/crew/bin/job-git-credential", hooksDirectory: "/opt/crew/hooks" }, cgroupRoot: "/sys/fs/cgroup/crew-broker", credentialUid: 2000, credentialGid: 2000 };
  assert.deepEqual(brokerDispatchConfiguration.parse(config), config);
  for (const extra of [{ command: "git push" }, { token: "credential" }, { env: {} }, { shell: "/bin/sh" }]) assert.equal(brokerDispatchConfiguration.safeParse({ ...config, ...extra }).success, false);
  for (const extra of [{ credentialUid: 0 }, { credentialGid: 0 }, { cgroupRoot: "/tmp/cgroups" }, { worker: "relative-worker.ts" }, { readWorker: "relative-reader.ts" }, { readWorker: undefined },{watchWorker:"relative-watch.ts"},{watchWorker:undefined}])
    assert.equal(brokerDispatchConfiguration.safeParse({ ...config, ...extra }).success, false);
});
