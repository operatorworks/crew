import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, stat, copyFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import test from "node:test";
import { z } from "zod";
import { runtimeAttempt } from "../../src/service/job-runtime-state.ts";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { syntheticAuthorityImport } from "./job-authority-import-fixture.ts";
import { runtimeRegistry } from "../../src/service/job-runtime-contract.ts";
import { readAuthorityImportTask } from "../../src/service/job-authority-import-task.ts";

const executable = new URL("../../.proof/bin/job-runtime-launch", import.meta.url).pathname;
const script = new URL("../fixtures/job-runtime-state.mts", import.meta.url).pathname;
const response = z.union([z.strictObject({ result: z.unknown() }), z.strictObject({ code: z.string() })]);
async function connect(directory: string) {
  const child = spawn(executable, [join(directory, "state"), join(directory, "node"), join(directory, "driver.mts"), join(directory, "config.json")], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const exit = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve({ code, stderr })); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const initial = await lines.next();
  if (initial.done) return { kind: "refused", child, exit, stderr: (await exit).stderr } as const;
  assert.deepEqual(JSON.parse(initial.value), { ready: true });
  return { kind: "ready", child, exit,
    async call(action: string, value?: unknown) {
      child.stdin.write(JSON.stringify({ action, value }) + "\n");
      const line = await lines.next(); assert.equal(line.done, false, stderr);
      return response.parse(JSON.parse(line.value));
    } } as const;
}
function ready(connection: Awaited<ReturnType<typeof connect>>) {
  if (connection.kind !== "ready") throw new Error(connection.stderr);
  return connection;
}
async function stop(child: ChildProcessWithoutNullStreams, exit: Promise<unknown>) { child.kill("SIGKILL"); await exit; }
async function fixture() {
  assert.ok((process.getuid?.() ?? 0) >= 1000);
  const directory = await mkdtemp(join(tmpdir(), "crew-runtime-state-"));
  await mkdir(join(directory, "state"), { mode: 0o700 });
  // Shared CI tool caches need not satisfy the execution account's private
  // program policy. Copy the same pinned binary without relaxing that policy.
  await copyFile(await realpath(process.execPath), join(directory, "node")); await chmod(join(directory, "node"), 0o700);
  const driver = (await readFile(script, "utf8"))
    .replace('"zod"', JSON.stringify(new URL("../../node_modules/zod/index.js", import.meta.url).href))
    .replace('"../../src/service/job-runtime-state.ts"', JSON.stringify(new URL("../../src/service/job-runtime-state.ts", import.meta.url).href));
  await writeFile(join(directory, "driver.mts"), driver, { mode: 0o600 });
  await writeFile(join(directory, "config.json"), JSON.stringify({ directory: join(directory, "state"), installationId: randomUUID(), policyDigest: "f".repeat(64) }), { mode: 0o600 });
  return directory;
}
const target = (jobId: string, generation = 1) => ({ jobId, generation, operationId: randomUUID(), attemptId: randomUUID() });
const request = { kind: "command", purpose: "test", command: "printf exactly_once", cwd: ".", timeoutMs: 600000 };

test("an execution account cannot issue its own authority import task",async()=>{
  const directory=await fixture();
  try{
    const config=z.object({directory:z.string(),installationId:z.uuid(),policyDigest:z.string()}).parse(JSON.parse(await readFile(join(directory,"config.json"),"utf8")));
    const restoration=syntheticAuthorityImport({...config,targetInstanceId:randomUUID(),targetBrokerPolicyDigest:"a".repeat(64),
      targetRuntimePolicyDigest:config.policyDigest,floors:[]});
    const path=join(directory,"caller-owned-import.json");
    await writeFile(path,JSON.stringify({version:1,backend:"runtime",executionUid:process.getuid?.(),
      state:{...config,protocolVersion:4},restoration}),{mode:0o600});
    await assert.rejects(readAuthorityImportTask(path),/Invalid Root import task/);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test("a fresh runtime imports closed generation floors durably and never resets newer work",async()=>{
  const directory=await fixture();let live:ReturnType<typeof ready>|undefined;
  try{
    const config=z.object({installationId:z.uuid(),policyDigest:z.string()}).parse(JSON.parse(await readFile(join(directory,"config.json"),"utf8")));
    const floor={jobId:randomUUID(),generation:7,adoptionId:randomUUID()},next={jobId:floor.jobId,previousGeneration:7,adoptionId:randomUUID()};
    const imported=syntheticAuthorityImport({...config,targetInstanceId:randomUUID(),targetBrokerPolicyDigest:"a".repeat(64),
      targetRuntimePolicyDigest:config.policyDigest,floors:[floor]});
    live=ready(await connect(directory));
    assert.deepEqual(await live.call("adopt",next),{code:"stale_generation"});
    assert.deepEqual(await live.call("import-quiesced",{...imported,targetRuntimePolicyDigest:"0".repeat(64)}),{code:"runtime_recovery_required"});
    assert.deepEqual(await live.call("import-quiesced",imported),{result:canonicalDigest(imported)});
    const saved=await readFile(join(directory,"state/runtime.json"));
    const state=runtimeRegistry.parse(JSON.parse(saved.toString()));
    assert.deepEqual(state.jobs,[{...floor,phase:"quiesced"}]);assert.deepEqual(state.attempts,[]);
    assert.equal(state.restoredFrom?.sourceBroker.instanceId,imported.sourceBroker.instanceId);
    assert.deepEqual(await live.call("adopt",{jobId:floor.jobId,previousGeneration:6,adoptionId:floor.adoptionId}),{result:7});
    assert.deepEqual(await readFile(join(directory,"state/runtime.json")),saved);
    assert.deepEqual(await live.call("import-quiesced",imported),{result:canonicalDigest(imported)});
    assert.deepEqual(await readFile(join(directory,"state/runtime.json")),saved);
    assert.deepEqual(await live.call("import-quiesced",{...imported,manifestSha256:"0".repeat(64)}),{code:"runtime_recovery_required"});
    assert.deepEqual(await readFile(join(directory,"state/runtime.json")),saved);
    assert.equal(runtimeRegistry.safeParse({...state,jobs:[{...floor,phase:"active"}]}).success,false);
    assert.equal(runtimeRegistry.safeParse({...state,jobs:[]}).success,false);
    assert.equal(runtimeRegistry.safeParse({...state,policyDigest:"0".repeat(64)}).success,false);
    await stop(live.child,live.exit);live=ready(await connect(directory));
    assert.deepEqual(await live.call("import-quiesced",imported),{result:canonicalDigest(imported)});
    assert.deepEqual(await live.call("adopt",next),{result:8});
    const advanced=await readFile(join(directory,"state/runtime.json"));
    assert.deepEqual(await live.call("import-quiesced",imported),{code:"runtime_recovery_required"});
    assert.deepEqual(await readFile(join(directory,"state/runtime.json")),advanced);
    const snapshot=await live.call("snapshot");assert.ok("result" in snapshot);
    assert.deepEqual(runtimeRegistry.parse(snapshot.result).jobs,[{jobId:floor.jobId,generation:8,adoptionId:next.adoptionId,phase:"active"}]);
  }finally{if(live)await stop(live.child,live.exit);await rm(directory,{recursive:true,force:true});}
});

test("runtime refuses a group-writable program before starting its manager", async () => {
  const directory = await fixture();
  try {
    await chmod(join(directory, "node"), 0o720);
    const refused = await connect(directory); assert.equal(refused.kind, "refused");
    if (refused.kind === "refused") assert.match(refused.stderr, /unsafe_runtime_program/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("runtime keeps start intent and its identity after a killed manager and refuses concurrent managers", { timeout: 15000 }, async () => {
  const directory = await fixture(), first = ready(await connect(directory));
  let current = first;
  try {
    const jobId = randomUUID(), adoptionId = randomUUID(), input = { ...target(jobId), request };
    assert.deepEqual(await first.call("adopt", { jobId, previousGeneration: 0, adoptionId }), { result: 1 });
    const reserved = await first.call("reserve", input); assert.ok("result" in reserved);
    const parsed = z.strictObject({ fresh: z.literal(true), attempt: runtimeAttempt }).parse(reserved.result);
    const attempt = { ...parsed.attempt, phase: { kind: "starting", containerId: "a".repeat(64), deadline: new Date().toISOString() } };
    await first.call("replace", attempt);
    const competing = await connect(directory); assert.equal(competing.kind, "refused");
    if (competing.kind === "refused") assert.match(competing.stderr, /runtime_already_running/);
    await stop(first.child, first.exit);
    current = ready(await connect(directory));
    assert.deepEqual(await current.call("reserve", input), { result: { fresh: false, attempt } });
    assert.deepEqual(await current.call("reserve", { ...input, request: { ...request, command: "printf changed" } }), { code: "runtime_conflict" });
    assert.deepEqual(await current.call("reserve", { ...target(jobId), request }), { code: "runtime_busy" });
    assert.deepEqual(await current.call("quiesce", { jobId, generation: 1 }), { code: "runtime_recovery_required" });
    await current.call("terminate", { jobId, generation: 1 });
    assert.deepEqual(await current.call("reserve", { ...target(jobId), request }), { code: "stale_generation" });
    await stop(current.child, current.exit); current = ready(await connect(directory));
    assert.deepEqual(await current.call("reserve", { ...target(jobId), request }), { code: "stale_generation" });
    assert.equal((await stat(join(directory, "state", "runtime.json"))).mode & 0o777, 0o600);
  } finally { await stop(current.child, current.exit); await rm(directory, { recursive: true, force: true }); }
});

test("completed tool results replay across replacement; old workers cannot propose a previously unseen call", { timeout: 15000 }, async () => {
  const directory = await fixture(), connection = ready(await connect(directory));
  try {
    const jobId = randomUUID(), input = { ...target(jobId), request };
    await connection.call("adopt", { jobId, previousGeneration: 0, adoptionId: randomUUID() });
    const reserved = await connection.call("reserve", input); assert.ok("result" in reserved);
    const { attempt } = z.strictObject({ fresh: z.boolean(), attempt: runtimeAttempt }).parse(reserved.result);
    const completed = { ...attempt, phase: { kind: "completed", result: { text: "exact retained result", isError: false }, exit: {
      containerId: "b".repeat(64), finishedAt: new Date().toISOString(), exitCode: 0, noDescendants: true, evidenceDigest: "d".repeat(64) } } };
    await connection.call("replace", completed);
    await connection.call("quiesce", { jobId, generation: 1 });
    await connection.call("quiesce", { jobId, generation: 1 });
    const adoptionId = randomUUID();
    assert.deepEqual(await connection.call("adopt", { jobId, previousGeneration: 1, adoptionId }), { result: 2 });
    assert.deepEqual(await connection.call("adopt", { jobId, previousGeneration: 1, adoptionId }), { result: 2 });
    assert.deepEqual(await connection.call("reserve", { ...target(jobId), request }), { code: "stale_generation" });
    assert.deepEqual(await connection.call("reserve", { ...input, generation: 2 }), { result: { fresh: false, attempt: completed } });
  } finally { await stop(connection.child, connection.exit); await rm(directory, { recursive: true, force: true }); }
});

test("two unsettled jobs consume global capacity, including an attempt with an unproven container handle", { timeout: 15000 }, async () => {
  const directory = await fixture(), connection = ready(await connect(directory));
  try {
    const jobs = [randomUUID(), randomUUID(), randomUUID()];
    for (const jobId of jobs) await connection.call("adopt", { jobId, previousGeneration: 0, adoptionId: randomUUID() });
    const first = await connection.call("reserve", { ...target(jobs[0]), request }); assert.ok("result" in first);
    const { attempt } = z.strictObject({ fresh: z.boolean(), attempt: runtimeAttempt }).parse(first.result);
    await connection.call("replace", { ...attempt, phase: { kind: "uncertain", containerId: null, reason: "handle_unproven", termination: null } });
    assert.ok("result" in await connection.call("reserve", { ...target(jobs[1]), request }));
    assert.deepEqual(await connection.call("reserve", { ...target(jobs[2]), request }), { code: "runtime_busy" });
    const state = JSON.parse(await readFile(join(directory, "state", "runtime.json"), "utf8"));
    assert.equal(state.attempts.length, 2);
  } finally { await stop(connection.child, connection.exit); await rm(directory, { recursive: true, force: true }); }
});

test("explicit runtime linking preserves uncertainty and permits only the named same-scope successor after termination", { timeout: 15000 }, async () => {
  const directory = await fixture(); let connection = ready(await connect(directory));
  try {
    const jobId = randomUUID(), input = { ...target(jobId), request };
    await connection.call("adopt", { jobId, previousGeneration: 0, adoptionId: randomUUID() });
    const reserved = await connection.call("reserve", input); assert.ok("result" in reserved);
    const { attempt } = z.strictObject({ fresh: z.boolean(), attempt: runtimeAttempt }).parse(reserved.result);
    const termination = { containerId: "b".repeat(64), terminatedAt: new Date().toISOString(), noDescendants: true, evidenceDigest: "c".repeat(64) };
    const link = { jobId, generation: 1, operationId: input.operationId, attemptId: input.attemptId, inputDigest: attempt.inputDigest,
      commandId: randomUUID(), newOperationId: randomUUID(), newAttemptId: randomUUID(), terminationDigest: canonicalDigest(termination) };
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { code: "runtime_recovery_required" });
    // Registry test only: no repository process runs. The VM proof supplies
    // real container death; these controlled receipts test durable authority.
    const unknown = { ...attempt, phase: { kind: "uncertain", reason: "result_unproven", containerId: termination.containerId, termination } };
    await connection.call("replace", unknown);
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { code: "runtime_recovery_required" });
    await connection.call("replace", { ...unknown, phase: { ...unknown.phase, termination: null } });
    await connection.call("terminate", { jobId, generation: 1 });
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { code: "runtime_recovery_required" });
    await connection.call("replace", unknown);
    assert.deepEqual(await connection.call("authorize-linked-operation", { ...link, terminationDigest: "d".repeat(64) }), { code: "runtime_conflict" });
    assert.deepEqual(await connection.call("authorize-linked-operation", { ...link, inputDigest: "d".repeat(64) }), { code: "runtime_conflict" });
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { result: link });
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { result: link });
    assert.deepEqual(await connection.call("authorize-linked-operation", { ...link, commandId: randomUUID() }), { code: "runtime_conflict" });
    await connection.call("quiesce", { jobId, generation: 1 });
    await stop(connection.child, connection.exit); connection = ready(await connect(directory));
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { result: link });
    assert.deepEqual(await connection.call("adopt", { jobId, previousGeneration: 1, adoptionId: randomUUID() }), { result: 2 });
    // Pause can win after acquiring a generation but before starting the named
    // successor. Releasing that empty generation must not consume permission.
    assert.deepEqual(await connection.call("quiesce", { jobId, generation: 2 }), { result: null });
    assert.deepEqual(await connection.call("adopt", { jobId, previousGeneration: 2, adoptionId: randomUUID() }), { result: 3 });
    assert.deepEqual(await connection.call("reserve", { ...target(jobId, 3), request }), { code: "runtime_conflict" });
    const successor = { jobId, generation: 3, operationId: link.newOperationId, attemptId: link.newAttemptId, request };
    assert.deepEqual(await connection.call("reserve", { ...successor, request: { ...request, command: "printf changed" } }), { code: "runtime_conflict" });
    const next = await connection.call("reserve", successor); assert.ok("result" in next);
    const created = z.strictObject({ fresh: z.literal(true), attempt: runtimeAttempt }).parse(next.result);
    assert.equal(created.attempt.operationId, link.newOperationId); assert.equal(created.attempt.attemptId, link.newAttemptId);
    assert.deepEqual(await connection.call("authorize-linked-operation", link), { result: link });
    await stop(connection.child, connection.exit); connection = ready(await connect(directory));
    assert.deepEqual(await connection.call("reserve", successor), { result: { fresh: false, attempt: created.attempt } });
    const saved = JSON.parse(await readFile(join(directory, "state", "runtime.json"), "utf8"));
    assert.deepEqual(saved.attempts.find((value: { operationId: string }) => value.operationId === input.operationId), unknown);
    assert.deepEqual(saved.linkedOperations, [link]); assert.equal(saved.attempts.length, 2);
  } finally { await stop(connection.child, connection.exit); await rm(directory, { recursive: true, force: true }); }
});

test("a helper retains the kernel lock after its manager dies, until the helper exits", { timeout: 15000 }, async () => {
  const directory = await fixture(), first = ready(await connect(directory));
  let holding: { pid: number; start: string } | undefined, replacement: Awaited<ReturnType<typeof connect>> | undefined;
  const terminateHelper = async () => {
    if (!holding) return;
    try {
      const start = (await readFile(`/proc/${holding.pid}/stat`, "utf8")).split(" ")[21];
      assert.equal(start, holding.start, "Refuse to signal a reused process ID"); process.kill(holding.pid, "SIGKILL");
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    holding = undefined;
  };
  try {
    const result = await first.call("hold_lock"); assert.ok("result" in result);
    const { pid } = z.strictObject({ pid: z.int().positive() }).parse(result.result);
    holding = { pid, start: (await readFile(`/proc/${pid}/stat`, "utf8")).split(" ")[21] };
    await stop(first.child, first.exit);
    const competing = await connect(directory); assert.equal(competing.kind, "refused");
    if (competing.kind === "refused") assert.match(competing.stderr, /runtime_already_running/);
    await terminateHelper();
    replacement = await connect(directory); assert.equal(replacement.kind, "ready");
  } finally {
    await terminateHelper(); await stop(first.child, first.exit);
    if (replacement) await stop(replacement.child, replacement.exit);
    await rm(directory, { recursive: true, force: true });
  }
});
