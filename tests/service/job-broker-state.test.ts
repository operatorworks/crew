import { syntheticPublicationGrant } from "./job-publication-grant-fixture.ts";
import { brokerWorkerFacts, brokerWorkerResult } from "../../src/service/job-broker-facts.ts";
import { brokerResourcePolicy } from "../../src/service/job-broker-launch-contract.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, chmod, rm, realpath, unlink, stat, symlink, rename, link, readdir, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerAttempt, brokerIntent, brokerRegistry, brokerTarget, brokerHandle, brokerPrepared } from "../../src/service/job-broker-contract.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "../../src/service/job-effect-contract.ts";
import { brokerHistoryPolicy, brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { syntheticAcknowledgedBrokerHistory } from "./job-broker-history-fixture.ts";
import { brokerWatchJournal,brokerWatchReservation,brokerWatchAttempt,brokerWatchFrontier } from "../../src/service/job-watch-journal-contract.ts";
import { jobWatchRegistration } from "../../src/service/job-watch-contract.ts";
import { syntheticAuthorityImport } from "./job-authority-import-fixture.ts";

const executable = new URL("../../.proof/bin/job-runtime-launch", import.meta.url).pathname;
const driver = new URL("../fixtures/job-broker-state.mts", import.meta.url);
const response = z.union([z.strictObject({ result: z.unknown() }), z.strictObject({ code: z.string() })]);
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "crew-broker-state-"));
  await mkdir(join(directory, "state"), { mode: 0o700 });
  await copyFile(await realpath(process.execPath), join(directory, "node")); await chmod(join(directory, "node"), 0o700);
  const source = (await readFile(driver, "utf8"))
    .replaceAll(/"(\.\.\/\.\.\/src\/service\/[^"\n]+\.ts)"/g,
      (_specifier: string, relative: string) => JSON.stringify(new URL(relative, import.meta.url).href))
    .replace('"zod"', JSON.stringify(new URL("../../node_modules/zod/index.js", import.meta.url).href));
  await writeFile(join(directory, "driver.mts"), source, { mode: 0o600 });
  const config = { directory: join(directory, "state"), installationId: randomUUID(), instanceId: randomUUID(), policyDigest: "a".repeat(64), create: true };
  await writeFile(join(directory, "config.json"), JSON.stringify(config), { mode: 0o600 });
  return { directory, config };
}
async function connect(f: Awaited<ReturnType<typeof fixture>>) {
  const child = spawn(executable, [join(f.directory, "state"), join(f.directory, "node"), join(f.directory, "driver.mts"), join(f.directory, "config.json")], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes.toString(); });
  const closed = new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const initial = await lines.next();
  return { child, closed, ready: !initial.done && initial.value === '{"ready":true}', stderr: () => stderr,
    async call(action: string, value?: unknown, extra?: unknown) {
      child.stdin.write(JSON.stringify({ action, value, extra }) + "\n");
      const line = await lines.next(); assert.equal(line.done, false, stderr);
      return response.parse(JSON.parse(line.value));
    },
    async kill() { child.kill("SIGKILL"); await closed; },
  };
}
const result = (input: z.infer<typeof response>) => { assert.ok("result" in input, JSON.stringify(input)); return input.result; };

test("a fresh broker imports closed authority without source grants and refuses reimport after adoption",async()=>{
  const f=await fixture();let live:Awaited<ReturnType<typeof connect>>|undefined;
  try{
    const floor={jobId:randomUUID(),generation:7,adoptionId:randomUUID()},next={jobId:floor.jobId,previousGeneration:7,adoptionId:randomUUID()};
    const imported=syntheticAuthorityImport({installationId:f.config.installationId,targetInstanceId:f.config.instanceId,
      targetBrokerPolicyDigest:f.config.policyDigest,targetRuntimePolicyDigest:"f".repeat(64),floors:[floor]});
    live=await connect(f);assert.equal(live.ready,true,live.stderr());
    assert.deepEqual(await live.call("adopt",next),{code:"stale_generation"});
    assert.deepEqual(await live.call("import-quiesced",{...imported,targetBroker:{...imported.targetBroker,instanceId:randomUUID()}}),{code:"broker_recovery_required"});
    assert.equal(result(await live.call("import-quiesced",imported)),canonicalDigest(imported));
    const saved=await readFile(join(f.directory,"state/broker.json"));
    const state=brokerPrivateRegistry.parse(JSON.parse(saved.toString()));
    assert.deepEqual(state.jobs,[{...floor,phase:"quiesced"}]);assert.deepEqual(state.attempts,[]);assert.deepEqual(state.retiring,[]);
    assert.equal(state.restoredFrom?.sourceBroker.instanceId,imported.sourceBroker.instanceId);
    assert.equal(result(await live.call("adopt",{jobId:floor.jobId,previousGeneration:6,adoptionId:floor.adoptionId})),7);
    assert.deepEqual(await readFile(join(f.directory,"state/broker.json")),saved);
    assert.equal(result(await live.call("import-quiesced",imported)),canonicalDigest(imported));
    assert.deepEqual(await readFile(join(f.directory,"state/broker.json")),saved);
    assert.deepEqual(await live.call("import-quiesced",{...imported,manifestSha256:"0".repeat(64)}),{code:"broker_recovery_required"});
    assert.equal(brokerPrivateRegistry.safeParse({...state,jobs:[{...floor,phase:"active"}]}).success,false);
    assert.equal(brokerPrivateRegistry.safeParse({...state,jobs:[]}).success,false);
    assert.equal(brokerPrivateRegistry.safeParse({...state,instanceId:randomUUID()}).success,false);
    await live.kill();await writeFile(join(f.directory,"config.json"),JSON.stringify({...f.config,create:false}),{mode:0o600});
    live=await connect(f);assert.equal(live.ready,true,live.stderr());
    assert.equal(result(await live.call("import-quiesced",imported)),canonicalDigest(imported));
    assert.equal(result(await live.call("adopt",next)),8);
    const advanced=await readFile(join(f.directory,"state/broker.json"));
    assert.deepEqual(await live.call("import-quiesced",imported),{code:"broker_recovery_required"});
    assert.deepEqual(await readFile(join(f.directory,"state/broker.json")),advanced);
  }finally{if(live)await live.kill();await rm(f.directory,{recursive:true,force:true});}
});
test("physical inventory remains coherent while another job's control changes the shared registry",async()=>{
  const f=await fixture();let live:Awaited<ReturnType<typeof connect>>|undefined;
  try{
    live=await connect(f);assert.equal(live.ready,true,live.stderr());
    const first=randomUUID(),other=randomUUID();
    for(const jobId of [first,other])result(await live.call("adopt",{jobId,previousGeneration:0,adoptionId:randomUUID()}));
    const observation=z.object({captured:z.object({registry:brokerRegistry,scopes:z.array(z.unknown())}),latest:brokerRegistry})
      .parse(result(await live.call("inventory-overlap",{jobId:other,generation:1})));
    assert.deepEqual(observation.captured.scopes,[]);
    assert.equal(observation.captured.registry.jobs.find(job=>job.jobId===other)?.phase,"active");
    assert.equal(observation.latest.jobs.find(job=>job.jobId===other)?.phase,"quiesced");
    assert.equal(observation.latest.jobs.find(job=>job.jobId===first)?.phase,"active");
    result(await live.call("seal",{jobId:first,generation:1}));result(await live.call("quiesce",{jobId:first,generation:1}));
  }finally{if(live)await live.kill();await rm(f.directory,{recursive:true,force:true});}
});

function intent() {
  const jobId = randomUUID(), operationId = randomUUID();
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: "fetch_repository", descriptorDigest: "d".repeat(64), bindingRevision: 1, workspaceLeaseDigest: "0".repeat(64), authorizationDigest: "c".repeat(64), recipe: {
    kind: "fetch", plan: { jobId, operationId, repository: { host: "github.com", owner: "owner", name: "repo" }, transport: "https", branch: "main", expected: { format: "sha1", hex: "d".repeat(40) } },
  } });
  return brokerIntent.parse({ ownerId: "owner", jobId, generation: 1, operationId, attemptId: randomUUID(), backend: "broker",
    inputDigest: "b".repeat(64), preparedDigest: canonicalDigest(prepared), prepared });
}
// These are synthetic receipt values for registry transition tests. Actual
// process/cgroup qualification belongs to the separately owned VM proof.
function receipts(f: Awaited<ReturnType<typeof fixture>>, value: ReturnType<typeof intent>) {
  const bootId = randomUUID(), nonce = "e".repeat(64);
  const handle = brokerHandle.parse({ version: 1, deadlineNs: "123456789012345", workspaceLeaseDigest: "0".repeat(64), views: { layout: "private_quota_v1", mode: "mutation", device: "1", projectId: 1000000, hardBytes: 8388608, hardInodes: 512, rootInode: "2", workInode: "3", homeInode: "4", tmpInode: "5", outputInode: "6" }, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: value.attemptId, nonce, cgroupInode: "12345678901234567890", credentialUid: 1000,
    supervisor: { bootId, pid: 321, birth: "123" }, worker: { bootId, pid: 322, birth: "124" } });
  const start = { ...brokerTarget.strip().parse(value), installationId: f.config.installationId, instanceId: f.config.instanceId, nonce,
    version: 1, catalogDigest: "f".repeat(64), claimedAt: new Date().toISOString() };
  const evidence = { version: 1, attemptId: value.attemptId, bootId, cgroupInode: handle.cgroupInode,
    observedBy: { bootId, pid: 323, birth: "125" }, observedAt: new Date().toISOString(), procsEmpty: true, populated: false, observedProcesses: [handle.supervisor, handle.worker], observedProcessesGone: true };
  return { handle, start, death: { ...evidence, evidenceDigest: canonicalDigest(evidence) } };
}
async function reopen(f: Awaited<ReturnType<typeof fixture>>) {
  f.config.create = false; await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config), { mode: 0o600 });
  const connection = await connect(f); assert.ok(connection.ready, connection.stderr()); return connection;
}

function watchReservation(){
  const {receipt}=syntheticAcknowledgedBrokerHistory(),producer=brokerTarget.strip().parse(receipt.attempt),lease=receipt.certificate.plan.lease;
  const key={ownerId:producer.ownerId,jobId:producer.jobId},identity={id:4321,number:17,nodeId:"PR_watch_journal",repositoryId:99};
  const registration=jobWatchRegistration.parse({...key,bindingRevision:1,authorizationDigest:"1".repeat(64),
    binding:{repository:{host:"github.com",owner:"fixture",name:"repository"},jobId:key.jobId,head:`codex/crew-${key.jobId}`,base:"main",registration:identity},
    publication:{producer,completionDigest:"2".repeat(64),retirementDigest:"3".repeat(64),planDigest:"4".repeat(64),identity}});
  return brokerWatchReservation.parse({target:{...key,watchId:randomUUID(),readId:randomUUID(),sequence:1,requestDigest:"5".repeat(64),registrationDigest:canonicalDigest(registration)},
    registration,lease,bootId:randomUUID(),createdAt:new Date().toISOString()});
}

test("watch slots retain interrupted reads across SIGKILL and cannot recreate a launch permit from saved JSON",async()=>{
  const f=await fixture();let current=await connect(f);
  const frontier=brokerWatchFrontier.parse({installationId:f.config.installationId,instanceId:f.config.instanceId,policyDigest:f.config.policyDigest,
    slots:Array.from({length:4},(_,slot)=>({slot,epoch:0,claim:null,retirement:null}))});
  try{
    assert.ok(current.ready,current.stderr());result(await current.call("watch-open",frontier));
    const reservation=watchReservation(),first=z.object({kind:z.literal("reserved"),attempt:brokerWatchAttempt}).parse(result(await current.call("watch-reserve",reservation)));
    assert.equal(first.attempt.intent.slot,0);assert.equal(first.attempt.intent.epoch,1);
    const beforeRemoval=await readFile(join(f.directory,"state/watch.json"));
    for(const action of ["watch-removing","watch-removed","watch-release"])assert.deepEqual(await current.call(action,{}),{code:"broker_recovery_required"});
    assert.deepEqual(await readFile(join(f.directory,"state/watch.json")),beforeRemoval);
    assert.deepEqual(await current.call("watch-forged-begin",reservation.target.readId),{code:"broker_recovery_required"});
    assert.equal(brokerWatchAttempt.parse(result(await current.call("watch-begin",reservation.target.readId))).phase.kind,"launching");
    assert.deepEqual(await current.call("watch-begin",reservation.target.readId),{code:"broker_recovery_required"});
    const source=receipts(f,intent()).handle,lease=reservation.lease,bootId=reservation.bootId;
    const handle=brokerHandle.parse({...source,attemptId:reservation.target.readId,workspaceLeaseDigest:canonicalDigest(lease),credentialUid:lease.credentialUid,
      supervisor:{...source.supervisor,bootId},worker:{...source.worker,bootId},
      views:{...source.views,mode:"read_only",device:lease.device,projectId:lease.projectId,rootInode:lease.rootInode,hardBytes:lease.bytes,hardInodes:lease.inodes}});
    const gated=brokerWatchAttempt.parse(result(await current.call("watch-handle",reservation.target,handle)));
    assert.equal(gated.phase.kind,"gated");if(gated.phase.kind!=="gated")assert.fail();
    const decision={kind:"claimed",claim:gated.phase.claim,claimedAt:new Date().toISOString()};
    assert.deepEqual(await current.call("watch-spend",reservation.target,{...decision,kind:"spent"}),{code:"broker_recovery_required"});
    result(await current.call("watch-spend",reservation.target,decision));
    assert.deepEqual(await current.call("watch-spend",reservation.target,decision),{code:"broker_recovery_required"});
    frontier.slots[0]={slot:0,epoch:1,claim:gated.phase.claim,retirement:null};
    await current.kill();await writeFile(join(f.directory,"state/.watch-next"),"{interrupted write",{mode:0o600});
    current=await reopen(f);result(await current.call("watch-open",frontier));
    assert.ok(!(await readdir(join(f.directory,"state"))).includes(".watch-next"));
    const replay=z.object({kind:z.literal("existing"),attempt:brokerWatchAttempt}).parse(result(await current.call("watch-reserve",reservation)));
    assert.equal(replay.attempt.phase.kind,"interrupted");
    assert.deepEqual(await current.call("watch-begin",reservation.target.readId),{code:"broker_recovery_required"});
    for(let index=1;index<4;index++)result(await current.call("watch-reserve",watchReservation()));
    assert.deepEqual(await current.call("watch-reserve",watchReservation()),{code:"broker_busy"});
    const saved=brokerWatchJournal.parse(result(await current.call("watch-snapshot")));
    assert.equal(saved.slots.length,4);assert.ok(saved.slots.every(slot=>slot.epoch===1 && slot.attempt!==null));
    assert.ok((await readdir(join(f.directory,"state"))).includes("watch-instance.json"));
  }finally{await current.kill();await rm(f.directory,{recursive:true,force:true});}
});

test("a missing or changed private watch journal cannot silently reset its slots",async()=>{
  const f=await fixture();let current=await connect(f);
  const frontier=brokerWatchFrontier.parse({installationId:f.config.installationId,instanceId:f.config.instanceId,policyDigest:f.config.policyDigest,
    slots:Array.from({length:4},(_,slot)=>({slot,epoch:0,claim:null,retirement:null}))});
  try{
    const reservation=watchReservation();
    const claimedFrontier={...frontier,slots:frontier.slots.map(slot=>slot.slot!==0?slot:{...slot,epoch:1,claim:{version:1,target:reservation.target,
      identity:{installationId:f.config.installationId,instanceId:f.config.instanceId,policyDigest:f.config.policyDigest},slot:0,epoch:1,nonce:"7".repeat(64),handleDigest:"8".repeat(64)}})};
    assert.deepEqual(await current.call("watch-open",claimedFrontier),{code:"broker_recovery_required"});
    result(await current.call("watch-open",frontier));
    const path=join(f.directory,"state/watch.json"),saved=await readFile(path);
    await writeFile(path,"{}",{mode:0o600});
    assert.deepEqual(await current.call("watch-snapshot"),{code:"broker_recovery_required"});
    await writeFile(path,saved,{mode:0o600});
    assert.deepEqual(await current.call("watch-snapshot"),{code:"broker_recovery_required"});
    await current.kill();await unlink(path);current=await reopen(f);
    assert.ok("code" in await current.call("watch-open",frontier));
  }finally{await current.kill();await rm(f.directory,{recursive:true,force:true});}
});

test("a metadata-only unprivileged manager cannot create original retirement or publish history", async () => {
  const f = await fixture(), current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const { receipt, inspection } = syntheticAcknowledgedBrokerHistory(), target = brokerTarget.strip().parse(receipt.attempt);
    const before = await readFile(join(f.directory, "state/broker.json"));
    for (const [action, value] of [
      ["original-removing", { target, inspection, plan: receipt.certificate.plan }],
      ["publication-grant", syntheticPublicationGrant().inspection.grant],
      ["publication-original", target],
      ["original-absent", { target, certificate: receipt.certificate }],
      ["original-publish", { target, neverLaunched: receipt.neverLaunched }],
    ] satisfies [string, unknown][]) assert.deepEqual(await current.call(action, value), { code: "broker_recovery_required" });
    assert.deepEqual(await readFile(join(f.directory, "state/broker.json")), before);
    assert.deepEqual((await readdir(join(f.directory, "state"))).sort(), ["broker-instance.json", "broker.json"]);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("broker retains a launch intent after SIGKILL, seals its generation, and refuses concurrent managers", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), adoption = { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() };
    assert.equal(result(await current.call("adopt", adoption)), 1);
    const saved = result(await current.call("reserve", value));
    assert.deepEqual(saved, { fresh: true, attempt: { ...value, phase: { kind: "intent" } } });
    const competing = await connect(f); assert.equal(competing.ready, false); await competing.closed; assert.match(competing.stderr(), /runtime_already_running/);
    await current.kill(); current = await reopen(f);
    const replay = z.strictObject({ fresh: z.literal(false), attempt: brokerAttempt }).parse(result(await current.call("reserve", value)));
    assert.equal(replay.attempt.phase.kind, "uncertain");
    assert.deepEqual(await current.call("adopt", adoption), { result: 1 });
    const facts = receipts(f, value), target = brokerTarget.strip().parse(value);
    assert.deepEqual(await current.call("handle", target, facts.handle), { code: "stale_generation" });
    const prepared = brokerPrepared.parse({ ...value.prepared, kind: "read_github_issue", recipe: { kind: "read_issue", plan: { repository: { host: "github.com", owner: "owner", name: "repo" }, number: 1 } } });
    assert.deepEqual(await current.call("reserve", { ...value, operationId: randomUUID(), attemptId: randomUUID(), prepared, preparedDigest: canonicalDigest(prepared) }), { code: "stale_generation" });
    assert.deepEqual(await current.call("quiesce", { jobId: value.jobId, generation: 1 }), { code: "broker_recovery_required" });
    assert.equal((await stat(join(f.directory, "state/broker.json"))).mode & 0o777, 0o600);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a closed or differently bound local task cannot reserve or launch, while exact replay stays read-only", async () => {
  const f = await fixture(), current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), target = brokerTarget.strip().parse(value);
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    const before = result(await current.call("private-snapshot"));
    for (const mode of ["cancelled", "sealed", "wrong_target"]) {
      assert.deepEqual(await current.call("reserve", value, mode), { code: "broker_recovery_required" });
      assert.deepEqual(result(await current.call("private-snapshot")), before);
    }
    const saved = result(await current.call("reserve", value)), reserved = result(await current.call("private-snapshot"));
    for (const mode of ["cancelled", "sealed", "wrong_target"]) {
      assert.deepEqual(await current.call("launch-check", target, mode), { code: "broker_recovery_required" });
      assert.equal(z.object({ fresh: z.boolean() }).parse(result(await current.call("reserve", value, mode))).fresh, false);
      assert.deepEqual(result(await current.call("private-snapshot")), reserved);
    }
    assert.deepEqual(await current.call("launch-check", target), { result: null });
    assert.deepEqual(result(await current.call("reserve", value)), { ...z.object({ attempt: z.unknown() }).parse(saved), fresh: false });
    result(await current.call("seal", { jobId: value.jobId, generation: 1 }));
    assert.deepEqual(await current.call("launch-check", target), { code: "stale_generation" });
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a State-only manager refuses history before treating a miss as fresh and before reopening", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent();
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    const before = result(await current.call("private-snapshot"));
    await mkdir(join(f.directory, "state/history"), { mode: 0o700 });
    assert.deepEqual(await current.call("lookup", value), { code: "broker_recovery_required" });
    assert.deepEqual(await current.call("reserve", value), { code: "broker_recovery_required" });
    assert.deepEqual(result(await current.call("private-snapshot")), before);
    await current.kill();
    const committed = await readFile(join(f.directory, "state/broker.json"));
    f.config.create = false; await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config), { mode: 0o600 });
    current = await connect(f); assert.equal(current.ready, false);
    assert.match(current.stderr(), /broker_recovery_required/);
    assert.deepEqual(await readFile(join(f.directory, "state/broker.json")), committed);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a saved broker plan rejects a different workspace lease or access mode before spending its gate", async () => {
  const f = await fixture(); const current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value);
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    result(await current.call("reserve", value));
    assert.deepEqual(await current.call("handle", target, { ...facts.handle, workspaceLeaseDigest: "1".repeat(64) }), { code: "invalid_input" });
    assert.deepEqual(await current.call("handle", target, { ...facts.handle, views: { ...facts.handle.views, mode: "read_only" } }), { code: "invalid_input" });
    assert.equal(brokerAttempt.parse(result(await current.call("status", target))).phase.kind, "intent");
    assert.equal(brokerAttempt.parse(result(await current.call("handle", target, facts.handle))).phase.kind, "gated");
    const prepared = brokerPrepared.parse({ ...value.prepared, kind: "read_github_issue", recipe: { kind: "read_issue", plan: { repository: { host: "github.com", owner: "owner", name: "repo" }, number: 1 } } });
    const read = brokerIntent.parse({ ...value, operationId: randomUUID(), attemptId: randomUUID(), prepared, preparedDigest: canonicalDigest(prepared) });
    const readFacts = receipts(f, read), readTarget = brokerTarget.strip().parse(read);
    result(await current.call("reserve", read));
    assert.deepEqual(await current.call("handle", readTarget, readFacts.handle), { code: "invalid_input" });
    assert.equal(brokerAttempt.parse(result(await current.call("handle", readTarget, { ...readFacts.handle, views: { ...readFacts.handle.views, mode: "read_only" } }))).phase.kind, "gated");
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("spent gates never replay; retained completion and ACK survive replacement without rewriting evidence", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value), scope = { jobId: value.jobId, generation: 1 };
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    result(await current.call("reserve", value)); result(await current.call("handle", target, facts.handle));
    assert.deepEqual(await current.call("spend", target, { kind: "spent", receipt: facts.start }), { code: "broker_recovery_required" });
    const wrong = { ...facts.start, nonce: "a".repeat(64) };
    assert.deepEqual(await current.call("spend", target, { kind: "claimed", receipt: wrong }), { code: "invalid_input" });
    const spent = brokerAttempt.parse(result(await current.call("spend", target, { kind: "claimed", receipt: facts.start })));
    assert.equal(spent.phase.kind, "gate_spent");
    assert.deepEqual(await current.call("spend", target, { kind: "claimed", receipt: facts.start }), { code: "broker_recovery_required" });
    result(await current.call("running", target));
    assert.deepEqual(result(await current.call("gate-writes")), [facts.handle.nonce + "\n"]);
    assert.deepEqual(await current.call("running", target), { code: "broker_recovery_required" });
    assert.deepEqual(result(await current.call("gate-writes")), [facts.handle.nonce + "\n"]);
    const complete = { result: { text: "retained exact output", isError: false }, exit: { kind: "exit", code: 0 }, death: facts.death, outputDigest: "b".repeat(64) };
    result(await current.call("exit", target, complete.exit));
    const completed = result(await current.call("complete", target, complete));
    assert.deepEqual(completed, { ...value, phase: { kind: "completed", handle: facts.handle, start: facts.start, ...complete } });
    assert.deepEqual(result(await current.call("complete", target, complete)), completed);
    await current.kill(); current = await reopen(f);
    assert.deepEqual(result(await current.call("status", target)), completed);
    assert.deepEqual(await current.call("ack", target, "0".repeat(64)), { code: "broker_conflict" });
    result(await current.call("seal", scope)); result(await current.call("quiesce", scope));
    const adoption = { jobId: value.jobId, previousGeneration: 1, adoptionId: randomUUID() };
    assert.deepEqual(await current.call("adopt", adoption), { code: "broker_recovery_required" });
    const retired = result(await current.call("ack", target, canonicalDigest(complete.result)));
    const observed = brokerAttempt.parse(completed); if (observed.phase.kind !== "completed") assert.fail();
    const { kind: _, result: savedResult, ...evidence } = observed.phase;
    const completion = effectCompletion.parse({ kind: "completed", version: 2, target, result: savedResult, evidence: { backend: "broker", ...evidence } });
    const acknowledgment = effectRetirement.parse({ version: 2, target, resultDigest: canonicalDigest(savedResult), completionDigest: canonicalDigest(completion),
      retired: { backend: "broker", receipt: retired } });
    assert.equal(retirementMatchesCompletion(completion, acknowledgment), true);
    await current.kill(); current = await reopen(f);
    assert.deepEqual(result(await current.call("ack", target, canonicalDigest(complete.result))), retired);
    assert.equal(result(await current.call("adopt", adoption)), 2);
    assert.deepEqual(result(await current.call("status", target)), retired);
    assert.deepEqual(result(await current.call("ack", target, canonicalDigest(complete.result))), retired);
    assert.deepEqual(await current.call("ack", target, "0".repeat(64)), { code: "broker_conflict" });
    for (const changed of [{ ...target, generation: 2 }, { ...target, jobId: randomUUID() }, { ...target, operationId: randomUUID() }]) {
      assert.deepEqual(await current.call("status", changed), { code: "broker_conflict" });
      assert.deepEqual(await current.call("ack", changed, canonicalDigest(complete.result)), { code: "broker_conflict" });
    }
    assert.deepEqual(await current.call("complete", target, complete), { code: "stale_generation" });
    assert.deepEqual(await current.call("spend", target, { kind: "claimed", receipt: facts.start }), { code: "stale_generation" });
    const beforeReplay = result(await current.call("private-snapshot"));
    assert.deepEqual(result(await current.call("reserve", value)), { fresh: false, attempt: retired });
    assert.deepEqual(result(await current.call("private-snapshot")), beforeReplay);
    await current.kill(); current = await reopen(f);
    assert.deepEqual(result(await current.call("status", target)), retired);
    assert.deepEqual(result(await current.call("ack", target, canonicalDigest(complete.result))), retired);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Stop and first gate bytes share one authority queue, and a closed pipe cannot open a gate", async () => {
  for (const order of ["seal_first", "gate_first", "closed_pipe"] as const) {
    const f = await fixture(), current = await connect(f);
    try {
      assert.ok(current.ready, current.stderr());
      const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value);
      result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
      result(await current.call("reserve", value)); result(await current.call("handle", target, facts.handle));
      result(await current.call("spend", target, { kind: "claimed", receipt: facts.start }));
      assert.deepEqual(result(await current.call("gate-race", target, order)), {
        order, outcomes: order === "seal_first" ? ["fulfilled", "rejected"] : order === "gate_first" ? ["fulfilled", "fulfilled"] : ["rejected", "fulfilled"],
        writes: order === "gate_first" ? [facts.handle.nonce + "\n"] : [],
        deliveries: order === "gate_first" ? [{ bytes: facts.handle.nonce + "\n", authority: "active" }] : [],
      });
      const saved = brokerAttempt.parse(result(await current.call("status", target)));
      assert.equal(saved.phase.kind, "uncertain");
      assert.deepEqual(await current.call("running", target), { code: "stale_generation" });
      assert.deepEqual(result(await current.call("gate-writes")), order === "gate_first" ? [facts.handle.nonce + "\n"] : []);
    } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
  }
});

test("a crash after spending the gate retains uncertainty and real scope identity without starting again", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value), scope = { jobId: value.jobId, generation: 1 };
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    result(await current.call("reserve", value)); result(await current.call("handle", target, facts.handle));
    result(await current.call("spend", target, { kind: "claimed", receipt: facts.start }));
    await current.kill(); current = await reopen(f);
    const saved = brokerAttempt.parse(result(await current.call("status", target)));
    assert.equal(saved.phase.kind, "uncertain");
    if (saved.phase.kind !== "uncertain") assert.fail();
    assert.deepEqual(saved.phase.launch, { kind: "spent", handle: facts.handle, start: facts.start });
    assert.deepEqual(await current.call("spend", target, { kind: "claimed", receipt: facts.start }), { code: "stale_generation" });
    assert.deepEqual(await current.call("quiesce", scope), { code: "broker_recovery_required" });
    const wrong = { ...facts.death, cgroupInode: "3" }; const { evidenceDigest: _, ...body } = wrong;
    assert.deepEqual(await current.call("death", target, { ...body, evidenceDigest: canonicalDigest(body) }), { code: "invalid_input" });
    result(await current.call("death", target, facts.death)); result(await current.call("quiesce", scope));
    assert.deepEqual(await current.call("adopt", { jobId: value.jobId, previousGeneration: 1, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

for (const exit of [{ kind: "exit", code: 0 }, { kind: "exit", code: 23 }, { kind: "signal", signal: 9 }]) {
  test(`broker retains observed ${JSON.stringify(exit)} across manager loss without claiming completion`, async () => {
    const f = await fixture(); let current = await connect(f);
    try {
      assert.ok(current.ready, current.stderr());
      const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value);
      result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
      result(await current.call("reserve", value)); result(await current.call("handle", target, facts.handle));
      result(await current.call("spend", target, { kind: "claimed", receipt: facts.start }));
      result(await current.call("running", target));
      const observed = result(await current.call("exit", target, exit));
      assert.deepEqual(result(await current.call("exit", target, exit)), observed);
      assert.deepEqual(await current.call("exit", target, { kind: "exit", code: 1 }), { code: "broker_conflict" });
      await current.kill(); current = await reopen(f);
      const retained = brokerAttempt.parse(result(await current.call("status", target)));
      assert.equal(retained.phase.kind, "uncertain");
      if (retained.phase.kind !== "uncertain") assert.fail();
      assert.deepEqual(retained.phase.closeObservation, exit);
      assert.equal(retained.phase.death, null);
      result(await current.call("death", target, facts.death));
      assert.deepEqual(brokerAttempt.parse(result(await current.call("status", target))).phase, { ...retained.phase, death: facts.death });
      assert.deepEqual(await current.call("complete", target, { result: { text: "remote matches", isError: false },
        exit: { kind: "exit", code: 0 }, death: facts.death, outputDigest: "b".repeat(64) }), { code: "broker_recovery_required" });
    } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
  });
}

for (const corruption of ["missing_registry", "symlink_registry", "missing_marker", "changed_instance", "changed_policy", "changed_directory"] as const) {
  test(`broker refuses ${corruption} instead of initializing fresh authority`, async () => {
    const f = await fixture(); const first = await connect(f); assert.ok(first.ready, first.stderr()); await first.kill();
    try {
      if (corruption === "missing_registry") await unlink(join(f.directory, "state/broker.json"));
      if (corruption === "missing_marker") await unlink(join(f.directory, "state/broker-instance.json"));
      if (corruption === "symlink_registry") { await rename(join(f.directory, "state/broker.json"), join(f.directory, "saved.json")); await symlink(join(f.directory, "saved.json"), join(f.directory, "state/broker.json")); }
      if (corruption === "changed_instance") f.config.instanceId = randomUUID();
      if (corruption === "changed_policy") f.config.policyDigest = "1".repeat(64);
      if (corruption === "changed_directory") { await rename(join(f.directory, "state"), join(f.directory, "old")); await mkdir(join(f.directory, "state"), { mode: 0o700 }); }
      f.config.create = false; await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config), { mode: 0o600 });
      const connection = await connect(f); assert.equal(connection.ready, false); await connection.closed;
      assert.match(connection.stderr(), /broker_recovery_required/);
      // Explicit provisioning also refuses every retained marker/state file.
      if (corruption !== "changed_directory") {
        f.config.create = true; await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config), { mode: 0o600 });
        const create = await connect(f); assert.equal(create.ready, false); await create.closed;
      }
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });
}

test("a reported descriptor without a kernel lock cannot open broker state", async () => {
  const f = await fixture();
  try {
    const source = (await readFile(join(f.directory, "driver.mts"), "utf8")).replace('Number(process.env.CREW_BROKER_STATE_FD ?? process.env.CREW_RUNTIME_STATE_FD)', '3');
    await writeFile(join(f.directory, "driver.mts"), source);
    const child = spawn(process.execPath, [join(f.directory, "driver.mts"), "--config", join(f.directory, "config.json")], { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    assert.ok(child.stdout); assert.ok(child.stderr);
    let output = "", error = ""; child.stdout.on("data", bytes => { output += bytes.toString(); }); child.stderr.on("data", bytes => { error += bytes.toString(); });
    await new Promise<void>(resolve => child.once("close", () => resolve())); assert.equal(output, ""); assert.match(error, /broker_recovery_required/);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test("registry restart discards bounded interrupted writes without promoting their authority", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const committed = brokerPrivateRegistry.parse(result(await current.call("private-snapshot"))), value = intent();
    await current.kill();
    // Controlled crash-boundary bytes, including an otherwise valid newer
    // registry. Neither a partial write nor its uncommitted authority is replayed.
    const pending = brokerPrivateRegistry.parse({ ...committed, revision: committed.revision + 1,
      jobs: [{ jobId: value.jobId, generation: 1, adoptionId: randomUUID(), phase: "active" }] });
    for (const bytes of ["", '{"version":2,', JSON.stringify(pending)]) {
      await writeFile(join(f.directory, "state/.broker-next"), bytes, { mode: 0o600 });
      current = await reopen(f);
      const actual = brokerPrivateRegistry.parse(result(await current.call("private-snapshot")));
      assert.deepEqual(actual.jobs, committed.jobs); assert.deepEqual(actual.attempts, committed.attempts);
      assert.deepEqual((await readdir(join(f.directory, "state"))).sort(), ["broker-instance.json", "broker.json"]);
      await current.kill();
    }
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

for (const corruption of ["symlink", "hardlink", "directory", "mode", "oversize"] as const) {
  test(`registry restart preserves unsafe ${corruption} pending writes and committed bytes`, async () => {
    const f = await fixture(), first = await connect(f); assert.ok(first.ready, first.stderr()); await first.kill();
    try {
      const committed = join(f.directory, "state/broker.json"), pending = join(f.directory, "state/.broker-next"), bytes = await readFile(committed);
      if (corruption === "symlink") await symlink(committed, pending);
      else if (corruption === "hardlink") await link(join(f.directory, "state/broker-instance.json"), pending);
      else if (corruption === "directory") await mkdir(pending, { mode: 0o700 });
      else {
        await writeFile(pending, "partial", { mode: corruption === "mode" ? 0o400 : 0o600 });
        if (corruption === "oversize") await truncate(pending, brokerHistoryPolicy.activeBytes + 1);
      }
      f.config.create = false; await writeFile(join(f.directory, "config.json"), JSON.stringify(f.config));
      const refused = await connect(f); assert.equal(refused.ready, false); await refused.closed;
      assert.match(refused.stderr(), /broker_recovery_required/); assert.deepEqual(await readFile(committed), bytes);
      assert.ok((await readdir(join(f.directory, "state"))).includes(".broker-next"));
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });
}

test("a failed exclusive registry write never removes a preexisting pending file", async () => {
  const f = await fixture(), current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const pending = join(f.directory, "state/.broker-next"), committed = join(f.directory, "state/broker.json"), bytes = await readFile(committed);
    await writeFile(pending, "preexisting", { mode: 0o600 });
    const value = intent();
    assert.deepEqual(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
    assert.equal(await readFile(pending, "utf8"), "preexisting"); assert.deepEqual(await readFile(committed), bytes);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});


test("sealing a generation blocks a delayed gate and rejects changed plans for an existing attempt", async () => {
  const f = await fixture(), current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value);
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    result(await current.call("reserve", value));
    const prepared = brokerPrepared.parse({ ...value.prepared, bindingRevision: 2 });
    assert.deepEqual(await current.call("reserve", { ...value, prepared, preparedDigest: canonicalDigest(prepared) }), { code: "broker_conflict" });
    assert.deepEqual(await current.call("reserve", { ...value, inputDigest: "1".repeat(64) }), { code: "broker_conflict" });
    result(await current.call("handle", target, facts.handle)); result(await current.call("seal", { jobId: value.jobId, generation: 1 }));
    assert.deepEqual(await current.call("spend", target, { kind: "claimed", receipt: facts.start }), { code: "stale_generation" });
    const sealed = brokerAttempt.parse(result(await current.call("status", target)));
    assert.equal(sealed.phase.kind, "uncertain");
    if (sealed.phase.kind !== "uncertain") assert.fail();
    assert.equal(sealed.phase.reason, "termination_requested");
    assert.equal(sealed.phase.launch.kind, "gated");
    assert.equal(sealed.phase.death, null);
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});

for (const corruption of ["broker.json", "broker-instance.json", "rollback"] as const) {
  test(`a running manager holds after ${corruption} loss without recreating state`, async () => {
    const f = await fixture(), current = await connect(f);
    try {
      assert.ok(current.ready, current.stderr());
      const before = await readFile(join(f.directory, "state/broker.json")), value = intent();
      result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
      if (corruption === "rollback") await writeFile(join(f.directory, "state/broker.json"), before);
      else await unlink(join(f.directory, "state", corruption));
      assert.deepEqual(await current.call("reserve", value), { code: "broker_recovery_required" });
      assert.deepEqual(await current.call("snapshot"), { code: "broker_recovery_required" });
      if (corruption !== "rollback") await assert.rejects(readFile(join(f.directory, "state", corruption)), { code: "ENOENT" });
    } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
  });
}


test("a discovered scope can settle physical cleanup while a lost Ready leaves the operation unknown", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready, current.stderr());
    const value = intent(), facts = receipts(f, value), target = brokerTarget.strip().parse(value), scope = { jobId: value.jobId, generation: 1 };
    result(await current.call("adopt", { jobId: value.jobId, previousGeneration: 0, adoptionId: randomUUID() }));
    result(await current.call("reserve", value)); await current.kill(); current = await reopen(f);
    result(await current.call("discovered", target, { attemptId: value.attemptId, bootId: facts.handle.supervisor.bootId,
      cgroupInode: facts.handle.cgroupInode, credentialUid: facts.handle.credentialUid }));
    const saved = brokerAttempt.parse(result(await current.call("death", target, facts.death)));
    const nextObservation = { ...facts.death, observedAt: new Date(Date.parse(facts.death.observedAt) + 1).toISOString() };
    const { evidenceDigest: _, ...body } = nextObservation;
    assert.deepEqual(result(await current.call("death", target, { ...body, evidenceDigest: canonicalDigest(body) })), saved, "Concurrent observers keep the first valid retained death receipt");
    const wrongScope = { ...body, cgroupInode: "999999" };
    assert.deepEqual(await current.call("death", target, { ...wrongScope, evidenceDigest: canonicalDigest(wrongScope) }), { code: "invalid_input" });
    assert.equal(saved.phase.kind, "uncertain"); result(await current.call("quiesce", scope));
    assert.deepEqual(await current.call("adopt", { jobId: value.jobId, previousGeneration: 1, adoptionId: randomUUID() }), { code: "broker_recovery_required" });
  } finally { await current.kill(); await rm(f.directory, { recursive: true, force: true }); }
});


test("complete broker facts survive manager replacement until their exact completion is acknowledged", async () => {
  const f = await fixture(); let current = await connect(f);
  try {
    assert.ok(current.ready,current.stderr());
    const original=intent(),prepared=brokerPrepared.parse({...original.prepared,kind:"read_github_issue",recipe:{kind:"read_issue",plan:{repository:{host:"github.com",owner:"owner",name:"repo"},number:1}}});
    const value=brokerIntent.parse({...original,prepared,preparedDigest:canonicalDigest(prepared)}),target=brokerTarget.strip().parse(value),receiptsForAttempt=receipts(f,value);
    const handle=brokerHandle.parse({...receiptsForAttempt.handle,views:{...receiptsForAttempt.handle.views,mode:"read_only"}});
    result(await current.call("adopt",{jobId:value.jobId,previousGeneration:0,adoptionId:randomUUID()}));
    result(await current.call("reserve",value));result(await current.call("handle",target,handle));
    result(await current.call("spend",target,{kind:"claimed",receipt:receiptsForAttempt.start}));
    const now=new Date().toISOString(),body="Exact untrusted issue é 🪶\n"+"\u0001".repeat(60000)+"tail";
    const facts=brokerWorkerFacts.parse({kind:"read_issue",principal:{id:1,login:"owner"},repository:{id:2,full_name:"owner/repo",html_url:"https://github.com/owner/repo",default_branch:"main"},
      issue:{id:3,number:1,state:"open",title:"Large owned witness",body,user:{id:1,login:"owner"},html_url:"https://github.com/owner/repo/issues/1",created_at:now,updated_at:now}});
    const complete={result:brokerWorkerResult(facts),exit:{kind:"exit",code:0},death:receiptsForAttempt.death,outputDigest:"b".repeat(64),
      worker:{version:1,recipeDigest:canonicalDigest(prepared.recipe),factsDigest:canonicalDigest(facts),facts}};
    for(const worker of [{...complete.worker,factsDigest:"0".repeat(64)},{...complete.worker,recipeDigest:"0".repeat(64)}]) {
      assert.deepEqual(await current.call("complete",target,{...complete,worker}),{code:"invalid_input"});
    }
    const completed=brokerAttempt.parse(result(await current.call("complete",target,complete)));
    assert.equal(completed.phase.kind,"completed");assert.ok(complete.result.text.includes("Truncated"));
    await current.kill();current=await reopen(f);
    assert.deepEqual(result(await current.call("status",target)),completed);
    if(completed.phase.kind!=="completed")assert.fail();
    assert.deepEqual(completed.phase.worker?.facts,facts);
    const retired=brokerAttempt.parse(result(await current.call("ack",target,canonicalDigest(complete.result))));
    assert.equal(retired.phase.kind,"retired");
    if(retired.phase.kind!=="retired")assert.fail();
    assert.equal(retired.phase.evidenceDigest,canonicalDigest(completed.phase));
    await current.kill();current=await reopen(f);
    assert.deepEqual(result(await current.call("ack",target,canonicalDigest(complete.result))),retired);
  } finally {await current.kill();await rm(f.directory,{recursive:true,force:true});}
});
