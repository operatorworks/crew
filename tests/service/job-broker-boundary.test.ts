import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("controllers cannot import credentialed broker mechanics, while the gated worker and explicit fixtures can", async t => {
  const root = await mkdtemp(join(tmpdir(),"crew-broker-boundary-")); t.after(() => rm(root,{ recursive: true, force: true }));
  await mkdir(join(root,"src/service"),{ recursive: true }); await mkdir(join(root,"tests/service"),{ recursive: true });
  await writeFile(join(root,"tsconfig.json"),JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext" } }));
  for (const name of ["job-github.ts","job-broker-git.ts","job-physical-start.ts","job-broker-state.ts","job-broker-processes.ts","job-broker-credentials.ts","job-broker-candidates.ts","job-broker-dispatch.ts","job-broker-read-dispatch.ts","job-broker-removal.ts","job-broker-settlement.ts","job-broker-sources.ts","job-broker-publication-scopes.ts","job-broker-service.ts","job-authority-import.ts","job-broker-worker-session.ts","job-broker-native-launch.ts","job-broker-native-output.ts"]) await writeFile(join(root,"src/service",name),"export {};\n");
  const script = new URL("../../scripts/check-deskhand-boundary-imports.mjs",import.meta.url).pathname;
  await writeFile(join(root,"src/service/job-broker-worker.ts"),'import "./job-github.ts"; import "./job-broker-git.ts";\n');
  await writeFile(join(root,"src/service/job-push-read-worker.ts"),'import "./job-broker-git.ts"; import "./job-broker-worker-session.ts";\n');
  await writeFile(join(root,"src/service/job-broker.ts"),'import "./job-physical-start.ts"; import "./job-broker-state.ts"; import "./job-broker-processes.ts"; import "./job-broker-candidates.ts";\n');
  await writeFile(join(root,"src/service/job-broker-service.ts"),'import "./job-broker.ts";\n');
  await writeFile(join(root,"tests/service/job-github.test.ts"),'import "../../src/service/job-github.ts";\n');
  execFileSync(process.execPath,[script,"--root",root],{ stdio: "pipe" });
  // Inject the forbidden edge into a scratch copy of the actual controller,
  // without changing the shared checkout or invoking any credential operation.
  const controller = await readFile(new URL("../../src/service/job-activities.ts",import.meta.url),"utf8");
  for (const [edge,reason] of [
    ['import "./job-github.ts";','broker-worker-only-edge'],
    ['const broker = import("./job-broker-git.ts");','broker-worker-only-edge'],
    ['import "./job-broker-worker.ts";','broker-entry-only-edge'],
    ['import "./job-push-read-worker.ts";','broker-entry-only-edge'],
    ['import "./job-broker-worker-session.ts";','broker-worker-session-only-edge'],
    ['import "../../tests/service/job-github.test.ts";','broker-entry-only-edge'],
    ['import "./job-physical-start.ts";','physical-service-only-edge'],
    ['import "./job-broker-state.ts";','broker-state-only-edge'],
    ['import "./job-authority-import.ts";','authority-import-entry-only-edge'],
    ['import "./job-broker-processes.ts";','broker-processes-only-edge'],
    ['import "./job-broker.ts";','broker-supervisor-only-edge'],
    ['import "./job-broker-credentials.ts";','broker-credential-only-edge'],
    ['import "./job-broker-candidates.ts";','broker-candidate-only-edge'],
    ['import "./job-broker-dispatch.ts";','broker-dispatch-only-edge'],
    ['import "./job-broker-read-dispatch.ts";','broker-dispatch-only-edge'],
    ['import "./job-broker-removal.ts";','broker-removal-only-edge'],
    ['import "./job-broker-settlement.ts";','broker-settlement-only-edge'],
    ['import "./job-broker-sources.ts";','broker-sources-only-edge'],
    ['import "./job-broker-publication-scopes.ts";','broker-publication-scope-only-edge'],
    ['import "./job-broker-native-launch.ts";','broker-native-only-edge'],
    ['import "./job-broker-native-output.ts";','broker-native-only-edge'],
    ['import "./job-broker-service.ts";','broker-service-only-edge'],
  ] satisfies [string,string][]) {
    await writeFile(join(root,"src/service/job-activities.ts"),edge + "\n" + controller);
    const result = spawnSync(process.execPath,[script,"--root",root],{ encoding: "utf8" });
    assert.equal(result.status,1);
    assert.ok(result.stderr.includes(JSON.stringify({ file: "src/service/job-activities.ts", reason })));
  }
});
