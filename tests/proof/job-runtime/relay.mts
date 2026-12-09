import { operationCompletion, completionContainerExit } from "../../../src/service/job-effect-contract.ts";
import { openCodingBackends } from "../../../src/service/coding-backends.ts";
import { brokerClientConfiguration } from "../../../src/service/job-broker-api-contract.ts";
import { linkedPrompt, linkedContinuationPrompt, linkedCommand, linkedOperationJourney } from "./linked-journey.mts";
import { driveOwnerWatchBatch } from "./watch-batches.mts";
import { maintenancePrompt, maintenanceNativeMessage, holdMaintenanceResponse, maintenanceCodingJourney } from "./maintenance-journey.mts";
import { JobWatchController } from "../../../src/service/job-watch-controller.ts";
import { checkoutModelCalls } from "./checkout-journey-counts.mts";
import { checkoutPrompt, checkoutProposal, checkoutJourney } from "./checkout-journey.mts";
import { gitObjectId } from "../../../src/service/job-git-objects.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { z } from "zod";
import { createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, contentText,
  InMemoryCredentialStore, InMemoryModelsStore, type Context } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { MemberStore } from "../../../src/service/store.ts";
import { DeviceAuth, sha256 } from "../../../src/service/device-auth.ts";
import { JobStore } from "../../../src/service/job-store.ts";
import { JobOperations } from "../../../src/service/job-operations.ts";
import { runtimeClientConfiguration } from "../../../src/service/job-runtime-client.ts";
import { JobToolRelay } from "../../../src/service/job-tool-relay.ts";
import { deliverCodingResult } from "../../../src/service/job-coding-results.ts";
import { parseCodingCheckpoint, codingAcknowledgement } from "../../../src/service/pi-coding-state.ts";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { isRuntimeSummaryRequest } from "./summary-request.mts";
import { JobCommands } from "../../../src/service/job-commands.ts";
import { JobExecutions } from "../../../src/service/job-executions.ts";
import { withJobModelWorker } from "../../../src/service/job-model-worker.ts";
import { JobController, codingJobActivities } from "../../../src/service/job-activities.ts";
import { JobReconciler, temporalJobWake } from "../../../src/service/job-reconciliation.ts";
import { codingJobQueue, codingJobWorkflowId } from "../../../src/service/job-workflow-protocol.ts";
import { ownedProcess, temporalDevServer, until } from "../delegation-control-fixture.mts";
import { recoveryCardSchema } from "@birbcrew/client/contract";
import { RuntimeRefused, runtimeAttemptSettled } from "../../../src/service/job-runtime-state.ts";
import { runtimeContainerId, runtimeCoverageHasNoJobWriters, runtimeUnrecognizedJobEndpoints } from "../../../src/service/job-runtime-api-contract.ts";

assert.equal(process.getuid?.(), 61001); assert.equal(process.getgid?.(), 61002);
const mode = z.enum(["start", "resume", "finish"]).parse(process.argv[3]);
const commonConfiguration = z.strictObject({ database: z.string().url(), ownerId: z.uuid(), jobId: z.uuid(), api: runtimeClientConfiguration, broker: brokerClientConfiguration,
  installationId: z.uuid(), directory: z.string().startsWith("/"), seedCommit: gitObjectId });
const config = z.discriminatedUnion("scenario", [commonConfiguration.extend({ scenario: z.literal("baseline") }),
  commonConfiguration.extend({ scenario: z.literal("retained-stop"), secondaryJobId: z.uuid() })]).parse(JSON.parse(await readFile(process.argv[2], "utf8")));
const pool = new Pool({ connectionString: config.database }), store = new MemberStore(pool), journal = new JobOperations();
const {runtime:client,broker,effects,allocator:candidateBackend}=await openCodingBackends({installationId:config.installationId,runtime:config.api,broker:config.broker});
assert.deepEqual(await broker.history.operation({ backend: "runtime", input: { version: "legacy_runtime", ownerId: config.ownerId,
  jobId: config.jobId, generation: 1, operationId: randomUUID(), attemptId: randomUUID(), inputDigest: "a".repeat(64) } }), { kind: "current" });
const jobs = new JobStore(), executions = new JobExecutions(), commands = new JobCommands(), key = { ownerId: config.ownerId, jobId: config.jobId };
const workerConfig = { installationId: config.installationId, directory: join(config.directory, config.jobId), helper: resolve(".proof/bin/job-worker-lock"), jobId: config.jobId };
await mkdir(workerConfig.directory, { recursive: true, mode: 0o700 });
const scope = { ownerId: config.ownerId, jobId: config.jobId, generation: 1 };
// Physical recovery is the subject of this fixture. Use the same synthetic
// context allowance as the durable-cycle fixtures; context limits have their
// own acceptance cases and must not park this multi-journey proof midway.
const model = { ...fauxProvider({ api: "crew-runtime-relay-fixture" }).getModel(), contextWindow: 4_000_000 };
const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
let requests = 0;
const retainedPrompt = "fixture: run a long command for explicit retained recovery";
const capacityPrompt = "fixture: verify released capacity in a second job";
const modelRequestLimit = mode === "finish" ? 2 + checkoutModelCalls + 1 + (config.scenario === "retained-stop" ? 3 : 2) + 2 : 1;
const stream = (_model: unknown, context: Context) => {
  requests++; assert.ok(requests <= modelRequestLimit);
  let message;
  const owner = context.messages.findLast(message => message.role === "user" &&
    !contentText(message.content).startsWith("Application reference data, not an owner instruction.") &&
    !contentText(message.content).startsWith("Application PR feedback reference data."));
  const text = owner ? contentText(owner.content) : "";
  if (isRuntimeSummaryRequest(context)) {
    assert.equal(mode, "finish"); assert.equal(context.tools?.length ?? 0, 0);
    message = fauxAssistantMessage("The original owner requested the owned fixture checkout and publication. Its exact qualified commit was pushed to the recorded branch, a draft pull request was registered, and the requested reply was acknowledged. The Apple check was Not run. Preserve the recorded operation outcomes and accept subsequent owner instructions as new work.");
  } else if (text === checkoutPrompt) message = checkoutProposal(context, config.seedCommit);
  else if(text===maintenancePrompt)message=maintenanceNativeMessage(context);
  else if(text===linkedPrompt || text===linkedContinuationPrompt) {
    const reference=context.messages.find(message=>message.role==="user" && contentText(message.content).startsWith("Application reference data, not an owner instruction."));
    if(!reference){assert.equal(text,linkedPrompt);message=fauxAssistantMessage([fauxToolCall("run_command",{command:linkedCommand,purpose:"test"},{id:"linked-original"})],{stopReason:"toolUse"});}
    else {
      const results=context.messages.filter(message=>message.role==="toolResult").filter(message=>message.toolCallId==="linked-original");assert.equal(results.length,1);assert.equal(results[0].isError,true);
      assert.ok(JSON.stringify(reference).includes("predecessorOperationId"));assert.ok(JSON.stringify(reference).includes("originallinked"));
      message=fauxAssistantMessage("Read the actual separate operation outcome without proposing it again.");
    }
  } else if (config.scenario === "retained-stop" && text === retainedPrompt) {
    message = fauxAssistantMessage([fauxToolCall("run_command", { command: "trap '' TERM; while :; do sleep 1; done", purpose: "test" }, { id: "retained-unknown-command" })], { stopReason: "toolUse" });
  } else if (config.scenario === "retained-stop" && text === capacityPrompt) {
    const results = context.messages.filter(message => message.role === "toolResult");
    if (!results.length) message = fauxAssistantMessage([fauxToolCall("list_files", { path: "." }, { id: "capacity-files" })], { stopReason: "toolUse" });
    else {
      assert.equal(results.length, 1); assert.equal(results[0].toolCallId, "capacity-files"); assert.equal(results[0].isError, false);
      assert.equal(JSON.parse(contentText(results[0].content)).kind, "list"); message = fauxAssistantMessage("The second job used the released slot.");
    }
  } else if (mode === "start") {
    assert.equal(context.messages.filter(message => message.role === "toolResult").length, 0);
    message = fauxAssistantMessage([fauxToolCall("run_command", { command: "printf relay_once >> relay-effects; sleep 2; printf native_completion", purpose: "test" }, { id: "relay-native-command" })], { stopReason: "toolUse" });
  } else {
    const results = context.messages.filter(message => message.role === "toolResult");
    assert.ok(results.length === 1 || results.length === 2); assert.equal(results[0].toolCallId, "relay-native-command");
    const actual = JSON.parse(contentText(results[0].content)); assert.equal(actual.stdout.text, "native_completion"); assert.equal(actual.exitCode, 0);
    assert.ok(!JSON.stringify(context.messages).includes(codingAcknowledgement));
    if (results.length === 1) message = fauxAssistantMessage([fauxToolCall("read_file", { path: "relay-effects" }, { id: "workflow-effect-read" })], { stopReason: "toolUse" });
    else {
      assert.equal(results[1].toolCallId, "workflow-effect-read"); assert.equal(JSON.parse(contentText(results[1].content)).text, "relay_once");
      message = fauxAssistantMessage("Continued from the retained runtime result.");
    }
  }
  const out = createAssistantMessageEventStream();
  const response = { ...message, api: model.api, provider: model.provider, model: model.id };
  out.push({ type: "start", partial: fauxAssistantMessage("") });
  const emit=()=>out.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message: response });
  if(text===maintenancePrompt && message.stopReason==="toolUse")holdMaintenanceResponse(emit);else emit();return out;
};
modelRuntime.registerNativeProvider(createProvider({ id: model.provider, models: [model], auth: { apiKey: { name: "Offline fixture", resolve: async () => ({ auth: {} }) } }, api: { stream, streamSimple: stream } }));
const profile = { model, modelRuntime, instructions: "Propose tools only. The host alone dispatches repository operations." };
async function checkpoint() {
  const { rows: [row] } = await pool.query("SELECT checkpoint FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2", [config.ownerId, config.jobId]);
  return parseCodingCheckpoint(row?.checkpoint);
}
async function retainedStopJourney(auth: DeviceAuth, bearer: string, temporal: Client, reconciler: JobReconciler) {
  if (config.scenario !== "retained-stop") throw new Error("Wrong fixture scenario");
  const agentJob = await store.transaction(db => jobs.get(db, config.ownerId, config.jobId));
  const before=requests,prior=await store.transaction(db=>executions.get(db,key));assert.ok(prior?.state.kind==="released");
  const expectedGeneration=prior.generation+1;
  const retainedCommandId=randomUUID();
  await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, config.jobId, { commandId: retainedCommandId, action: { kind: "message", text: retainedPrompt } }));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  await driveOwnerWatchBatch({store,broker,reconciler,...key,commandId:retainedCommandId,model});
  const target = await until(async () => {
    const { rows: [row] } = await pool.query(`SELECT operation_id,attempt_id,generation::float8 AS generation FROM birbcrew_ts.job_operations
      WHERE owner_id=$1 AND job_id=$2 AND native_call_id='retained-unknown-command'`, [config.ownerId, config.jobId]);
    if (!row) return undefined;
    const value = { jobId: config.jobId, generation: z.literal(expectedGeneration).parse(row.generation), operationId: z.uuid().parse(row.operation_id), attemptId: z.uuid().parse(row.attempt_id) };
    try { return (await client.status(value)).phase.kind === "running" ? value : undefined; }
    catch (error) { if (error instanceof RuntimeRefused && error.code === "attempt_not_found") return undefined; throw error; }
  }, "Actual container running before Interrupt", 60_000);
  await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, config.jobId, { commandId: randomUUID(), action: { kind: "interrupt" } }));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  const card = await until(async () => {
    const { rows: [row] } = await pool.query(`SELECT body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL AND body->>'kind'='recovery'`, [config.ownerId, config.jobId]);
    return row ? recoveryCardSchema.parse(row.body) : undefined;
  }, "Recovery card for actually terminated command", 45_000);
  assert.equal(card.operationId, target.operationId);
  const commandId = randomUUID();
  await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, config.jobId, { commandId, action: { kind: "resolveRecovery", disposition: "retain_uncertainty_and_stop",
    acknowledgePossibleDuplication: false, cardId: card.cardId, version: card.version, operationId: card.operationId, evidenceDigest: card.evidenceDigest, jobRevision: card.jobRevision } }));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  await temporal.workflow.getHandle(codingJobWorkflowId(config.jobId)).result();
  assert.equal(requests, before+1);
  const receipt = await store.transaction(db => jobs.receipt(db, config.ownerId, config.jobId, commandId)); assert.equal(receipt.outcome.kind, "applied");
  const unknown = await store.transaction(db => journal.get(db, { ownerId: config.ownerId, operationId: target.operationId }));
  assert.equal(unknown.state.kind, "uncertain"); assert.equal("exit" in unknown.state, false); assert.equal("result" in unknown.state, false); assert.equal(unknown.delivered, true);
  const runtime = await client.status(target); assert.equal(runtime.phase.kind, "uncertain");
  if (runtime.phase.kind !== "uncertain") throw new Error("Missing unknown runtime outcome"); assert.equal(runtime.phase.termination?.noDescendants, true);
  const result = (await checkpoint()).messages.find(message => message.role === "toolResult" && message.toolCallId === "retained-unknown-command");
  assert.ok(result && result.role === "toolResult"); assert.equal(result.isError, true); assert.match(result.content[0].text, /unknown command outcome/);
  assert.equal((await store.transaction(db => executions.get(db, key)))?.state.kind, "released");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_stop_proofs WHERE job_id=$1 AND generation=$2", [config.jobId,expectedGeneration])).rows[0].n, 1);
  await assert.rejects(client.adopt({ jobId: config.jobId, previousGeneration: expectedGeneration, adoptionId: randomUUID() }), error => error instanceof RuntimeRefused && error.code === "runtime_recovery_required");
  const second = config.secondaryJobId;
  await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.create(db, actor, agentJob.memberId, { jobId: second, commandId: randomUUID(), title: "Released capacity", text: capacityPrompt }));
  assert.equal((await reconciler.flush()).acknowledged, 1);
  await until(async () => {
    const claim = await store.transaction(db => executions.get(db, { ownerId: config.ownerId, jobId: second }));
    return claim?.generation === 2 && claim.state.kind === "released" || undefined;
  }, "Second job executes a real tool after retained Stop", 45_000);
  assert.equal(requests, before+3);
  const { rows: [read] } = await pool.query(`SELECT state FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 AND native_call_id='capacity-files'`, [config.ownerId, second]);
  assert.equal(read.state.kind, "completed"); assert.equal(read.state.result.isError, false); assert.equal(completionContainerExit(operationCompletion.parse(read.state))?.noDescendants, true);
  await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, second, { commandId: randomUUID(), action: { kind: "stop" } }));
  assert.equal((await reconciler.flush()).acknowledged, 1); await temporal.workflow.getHandle(codingJobWorkflowId(second)).result();
  assert.deepEqual(await store.transaction(db => jobs.receipt(db, config.ownerId, config.jobId, commandId)), receipt);
  return { kind: "passed", ownerRetainedUnknownAfterActualTermination: true, containerRunningBeforeInterrupt: true, secondJobUsedReleasedCapacity: true };
}
try {
  if (mode === "start") {
    await store.migrate();
    const auth = new DeviceAuth(store);
    const { invitation } = await store.transaction(db => auth.invitation(db, config.ownerId));
    const deviceId = randomUUID(), bearer = `crewd.${deviceId}.${randomBytes(32).toString("base64url")}`;
    await auth.redeem({ invitation, deviceId, bearerDigest: sha256(bearer).toString("hex"), name: "Fixture worker", platform: "macos" }, randomUUID());
    await writeFile(join(config.directory, "fixture-bearer.json"), JSON.stringify({ bearer }), { mode: 0o600 });
    const member = await store.spawn({ ownerId: config.ownerId, requestId: randomUUID(), engine: "pi", profile: "fixture.v1" }), commandId = randomUUID();
    await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.create(db, actor, member.memberId, { jobId: config.jobId, commandId, title: "Actual runtime relay", text: "Run one operation" }));
    const job = await store.transaction(db => jobs.get(db, config.ownerId, config.jobId));
    await store.transaction(async db => {
      await commands.initialize(db, key, { id: model.id, api: model.api, provider: model.provider });
      await commands.applyMessage(db, { ...key, commandId });
    });
    const admission = await store.transaction(db => executions.acquire(db, key)); assert.equal(admission.kind, "acquired");
    if (admission.kind !== "acquired") throw new Error("No execution claim");
    const execution = admission.execution;
    assert.equal((await effects.adopt({ jobId: config.jobId, previousGeneration: 0, adoptionId: execution.adoptionId })).generation, 1);
    const relay = new JobToolRelay({ history: broker.history, store, runtime: client, effects: { dispatch: async value => {
      await effects.dispatch(value);
      // Simulate the worker dying after the runtime accepted the start but before
      // the relay can retain its reply or deliver anything to the native session.
      process.exit(73);
    }, status: value => effects.status(value), acknowledge: value => effects.acknowledge(value), readRetire: value => effects.readRetire(value), readCandidateSource: value => effects.readCandidateSource(value), readPublicationSource: value => effects.readPublicationSource(value) } });
    await withJobModelWorker(workerConfig, store, async worker => {
      const proposed = await worker.advance({ ...scope, workerId: execution.workerId, episodeId: job.activeEpisode }, { profile, signal: new AbortController().signal });
      assert.equal(proposed.state.kind, "completed");
      await relay.advance({ ...scope, episodeId: job.activeEpisode, nativeCallId: "relay-native-command",
        request: { kind: "command", command: "printf relay_once >> relay-effects; sleep 2; printf native_completion", purpose: "test" } });
    });
    throw new Error("Lost-reply process must exit inside dispatch");
  }
  const prior = await checkpoint(), relay = new JobToolRelay({ history: broker.history, store, runtime: client, effects });
  const request = { ...scope, episodeId: prior.episodeId, nativeCallId: "relay-native-command",
    request: { kind: "command", command: "printf relay_once >> relay-effects; sleep 2; printf native_completion", purpose: "test" } };
  let saved = await relay.advance(request);
  for (let i = 0; saved.state.kind !== "completed" && i < 600; i++) { await delay(100); saved = await relay.advance(request); }
  assert.equal(saved.state.kind, "completed"); assert.equal(saved.delivered, false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='relay-native-command'")).rows[0].n, 1);
  await relay.releaseResult({ ...scope, operationId: saved.operationId });
  if (mode === "resume") process.exit(74); // SQL completion committed; native delivery still absent.
  const target = { ...scope, operationId: saved.operationId, attemptId: saved.attemptId };
  await assert.rejects(store.transaction(async db => { await deliverCodingResult(db, target); throw new Error("Delivery transaction rolled back"); }), /rolled back/);
  assert.equal(canonicalDigest(await checkpoint()), canonicalDigest(prior));
  assert.equal((await store.transaction(db => journal.get(db, { ownerId: config.ownerId, operationId: saved.operationId }))).delivered, false);
  const delivered = await store.transaction(db => deliverCodingResult(db, target));
  assert.deepEqual(await store.transaction(db => deliverCodingResult(db, target)), delivered);
  const execution = await store.transaction(db => executions.get(db, key)); assert.ok(execution); assert.equal(execution.generation, 1);
  await withJobModelWorker(workerConfig, store, worker => worker.release({ ...scope, workerId: execution.workerId }, effects));
  // The next actual Native proposal verifies relay_once through the controller.
  // An extra diagnostic proposal here would have no SDK call to receive it,
  // leaving an undelivered operation that correctly blocks episode rollover.
  const cli = resolve(".proof/bin/temporal"), temporalDirectory = join(config.directory, "temporal"); await mkdir(temporalDirectory, { mode: 0o700 });
  let server: ReturnType<typeof ownedProcess> | undefined;
  let connection: Connection | undefined, native: NativeConnection | undefined, worker: Worker | undefined, running: Promise<void> | undefined;
  let lostAcknowledgment = false, lostDispatchReply = false;
  let linked:Awaited<ReturnType<typeof linkedOperationJourney>>|{kind:"not_requested"}|undefined;
  let checkedOut: Awaited<ReturnType<typeof checkoutJourney>> | undefined;
  let maintenance:Awaited<ReturnType<typeof maintenanceCodingJourney>>|undefined;
  let retainedStop: Awaited<ReturnType<typeof retainedStopJourney>> | { kind: "not_requested" } = { kind: "not_requested" };
  try {
    const { address } = await temporalDevServer(cli, temporalDirectory, args => {
      server = ownedProcess({ scope: "job-runtime-temporal", program: cli, args, env: process.env, shutdown: "group", logPath: join(temporalDirectory, "server.log"), async afterStop() {} }); return server;
    });
    connection = await Connection.connect({ address }); native = await NativeConnection.connect({ address });
    const temporal = new Client({ connection }), reconciler = new JobReconciler(store, temporalJobWake(temporal));
    const controller = new JobController({ directory: config.directory, helper: workerConfig.helper, installationId: config.installationId }, { history: broker.history, store, profile: async () => profile,
      runtime: client, effects: { prepareBrokerWorkspace: value => effects.prepareBrokerWorkspace(value), readCandidateSource: value => effects.readCandidateSource(value), readPublicationSource: value => effects.readPublicationSource(value), readDispatch: value => effects.readDispatch(value), readStatus: value => effects.readStatus(value), readRetire: value => effects.readRetire(value), inspectPublicationScope: value => effects.inspectPublicationScope(value), authorizePublication: value => effects.authorizePublication(value), captureWorkspace: value => effects.captureWorkspace(value), adopt: value => effects.adopt(value), quiesce: value => effects.quiesce(value), terminate: value => effects.terminate(value),
        async dispatch(value) {
          const result = await effects.dispatch(value);
          if (!lostDispatchReply) { lostDispatchReply = true; throw new Error("Fixture lost actual command dispatch reply"); }
          return result;
        }, status: value => effects.status(value), async acknowledge(value) {
          const result = await effects.acknowledge(value);
          if (!lostAcknowledgment) { lostAcknowledgment = true; throw new Error("Fixture lost acknowledgment reply after native delivery committed"); }
          return result;
        } } });
    worker = await Worker.create({ connection: native, namespace: "default", taskQueue: codingJobQueue, workflowsPath: fileURLToPath(new URL("../../../src/service/job-workflow.ts", import.meta.url)), activities: codingJobActivities(controller) });
    running = worker.run(); void running.catch(() => {});
    assert.equal((await reconciler.flush()).acknowledged, 1);
    const { bearer } = z.strictObject({ bearer: z.string() }).parse(JSON.parse(await readFile(join(config.directory, "fixture-bearer.json"), "utf8")));
    const auth = new DeviceAuth(store);
    const recovery = await until(async () => {
      const { rows: [row] } = await pool.query(`SELECT body FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2
        AND closed_at IS NULL AND body->>'kind'='recovery' AND body->'terminationProven'='true'::jsonb`, [config.ownerId, config.jobId]);
      return row ? recoveryCardSchema.parse(row.body) : undefined;
    }, "Verified recovery result from the actual runtime", 90_000);
    assert.ok(recovery.dispositions.some(value => value === "adopt_verified_result"));
    const unknown = await store.transaction(db => journal.get(db, { ownerId: config.ownerId, operationId: recovery.operationId }));
    assert.equal(unknown.state.kind, "uncertain"); assert.equal(unknown.delivered, false); assert.equal(requests, 1);
    const physical = await client.status({ jobId: config.jobId, generation: unknown.generation, operationId: unknown.operationId, attemptId: unknown.attemptId });
    assert.equal(physical.phase.kind, "completed");
    if (physical.toolKind !== "read" || physical.phase.kind !== "completed") throw new Error("Missing physical completion evidence");
    assert.equal(physical.phase.exit.noDescendants, true); assert.equal(JSON.parse(physical.phase.result.text).text, "relay_once");
    const adoptionCommand = randomUUID();
    await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, config.jobId, { commandId: adoptionCommand,
      action: { kind: "resolveRecovery", disposition: "adopt_verified_result", acknowledgePossibleDuplication: false,
        cardId: recovery.cardId, version: recovery.version, operationId: recovery.operationId, evidenceDigest: recovery.evidenceDigest, jobRevision: recovery.jobRevision } }));
    assert.equal((await reconciler.flush()).acknowledged, 1);
    await until(async () => {
      const claim = await store.transaction(db => executions.get(db, key));
      return claim?.generation === 3 && claim.state.kind === "released" || undefined;
    }, "Real Temporal/runtime generations", 90_000);
    assert.equal(requests, 2); assert.equal(lostAcknowledgment, true); assert.equal(lostDispatchReply, true);
    // Keep this independent scenario before checkout's existing episode
    // rollover so it does not enlarge the later bounded linked-read context.
    if(config.scenario==="baseline"){
      maintenance=await maintenanceCodingJourney({pool,store,auth,bearer,...key,runtime:client,reconciler,requests:()=>requests,
        admission:{kind:"ordinary"}});
      await writeFile(join(config.directory,"maintenance-qualification-evidence.json"),JSON.stringify({scenario:config.scenario,...maintenance}),{mode:0o600});
    }
    assert.equal((await store.transaction(db => jobs.receipt(db, config.ownerId, config.jobId, adoptionCommand))).outcome.kind, "applied");
    const adopted = await store.transaction(db => journal.get(db, { ownerId: config.ownerId, operationId: unknown.operationId }));
    assert.equal(adopted.state.kind, "completed"); assert.equal(adopted.delivered, true); assert.equal(adopted.attemptId, unknown.attemptId);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='workflow-effect-read'")).rows[0].n, 1);
    const saved = await checkpoint(); assert.equal(saved.messages.at(-1)?.role, "assistant");
    checkedOut = await checkoutJourney({ store, auth, bearer, ownerId: config.ownerId, sourceJobId: config.jobId,
      effects, reconciler, requests: () => requests, expected: config.seedCommit });
    await writeFile(join(config.directory,"checkout-qualification-evidence.json"),JSON.stringify({scenario:config.scenario,...checkedOut}),{mode:0o600});
    if(config.scenario==="retained-stop"){
      maintenance=await maintenanceCodingJourney({pool,store,auth,bearer,...key,runtime:client,reconciler,requests:()=>requests,
        admission:{kind:"watched",prepareBatch:commandId=>driveOwnerWatchBatch({store,broker,reconciler,...key,commandId,model})}});
      await writeFile(join(config.directory,"maintenance-qualification-evidence.json"),JSON.stringify({scenario:config.scenario,...maintenance}),{mode:0o600});
    }
    // Both journeys deliberately retain an unknown effect. A new ordinary
    // cycle cannot follow that state, so each scenario owns its recovery case.
    linked=config.scenario==="baseline" ? await linkedOperationJourney({store,auth,bearer,ownerId:config.ownerId,sourceJobId:config.jobId,runtime:client,reconciler,requests:()=>requests,
      prepareBatch:commandId=>driveOwnerWatchBatch({store,broker,reconciler,...key,commandId,model})}) : {kind:"not_requested"};
    if (config.scenario === "retained-stop") retainedStop = await retainedStopJourney(auth, bearer, temporal, reconciler);
    else {
      const commandId = randomUUID();
      await auth.within(`Bearer ${bearer}`, (db, actor) => jobs.admit(db, actor, config.jobId, { commandId, action: { kind: "stop" } }));
      assert.equal((await reconciler.flush()).acknowledged, 1); await temporal.workflow.getHandle(codingJobWorkflowId(config.jobId)).result();
      assert.equal((await store.transaction(db => jobs.receipt(db, config.ownerId, config.jobId, commandId))).outcome.kind, "applied");
    }
    assert.equal((await store.transaction(db => jobs.get(db, config.ownerId, config.jobId))).execution.kind, "stopped");
    const {rows:[stoppedWatch]}=await store.transaction(db=>db.query<{watchId:string}>(`SELECT watch_id AS "watchId" FROM birbcrew_ts.job_watches
      WHERE owner_id=$1 AND job_id=$2 AND lifecycle IN ('open','stopped') ORDER BY created_at DESC LIMIT 1`,[key.ownerId,key.jobId]));assert.ok(stoppedWatch);
    assert.equal((await new JobWatchController(store,broker).tick({...key,watchId:stoppedWatch.watchId})).kind,"terminal");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_execution_slots WHERE job_id IS NOT NULL")).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM birbcrew_ts.job_operations WHERE native_call_id='relay-native-command'")).rows[0].n, 1);
  } catch(error) {
    try {
    const [job, execution, operations, segments, episodes, cards, pending] = await Promise.all([
      pool.query("SELECT state FROM birbcrew_ts.coding_jobs WHERE owner_id=$1 AND job_id=$2",[key.ownerId,key.jobId]),
      pool.query("SELECT generation,state->>'kind' AS phase,owner_operation_id FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 LIMIT 32",[key.ownerId,key.jobId]),
      pool.query(`SELECT operation_id,native_call_id,kind,generation,state->>'kind' AS phase,state->>'reason' AS reason,
        delivered_at IS NOT NULL AS delivered,physical_start_nonce IS NOT NULL AS started,
        birbcrew_ts.job_result_acknowledged(runtime_result_receipt,effect_result_receipt) AS acknowledged
        FROM birbcrew_ts.job_operations WHERE owner_id=$1 AND job_id=$2 ORDER BY generation,operation_id LIMIT 32`,[key.ownerId,key.jobId]),
      pool.query(`SELECT segment_id,generation,purpose->>'kind' AS purpose,state->>'kind' AS phase,state->>'reason' AS reason,state->'budget' AS budget
        FROM birbcrew_ts.job_model_segments WHERE owner_id=$1 AND job_id=$2 ORDER BY created_at LIMIT 32`,[key.ownerId,key.jobId]),
      pool.query(`SELECT episode_id,rollover->>'kind' AS phase,octet_length(checkpoint::text) AS checkpoint_bytes
        FROM birbcrew_ts.job_episodes WHERE owner_id=$1 AND job_id=$2 LIMIT 8`,[key.ownerId,key.jobId]),
      pool.query(`SELECT card_id,body->>'kind' AS kind,body->>'operationId' AS operation_id,body->'terminationProven' AS termination_proven
        FROM birbcrew_ts.job_cards WHERE owner_id=$1 AND job_id=$2 AND closed_at IS NULL LIMIT 16`,[key.ownerId,key.jobId]),
      pool.query(`SELECT command_id,payload->>'kind' AS kind FROM birbcrew_ts.job_commands
        WHERE owner_id=$1 AND job_id=$2 AND receipt->'outcome'->>'kind'='admitted' LIMIT 16`,[key.ownerId,key.jobId]),
    ]);
    process.stderr.write(JSON.stringify({event:"owned_relay_failure_state",scenario:config.scenario,requests,job:job.rows,execution:execution.rows,
      operations:operations.rows,segments:segments.rows,episodes:episodes.rows,cards:cards.rows,pending:pending.rows})+"\n");
    const generation=execution.rows.reduce((latest,row)=>Math.max(latest,z.coerce.number().int().positive().parse(row.generation)),1),scope={jobId:key.jobId,generation};
    const [runtimeInventory,candidateInventory]=await Promise.allSettled([client.inventory(),
      candidateBackend.controlCandidates({action:"status",scope})]);
    const code=(reason:unknown)=>{
      const value=reason instanceof Error && "code" in reason ? reason.code : "unclassified";
      return typeof value==="string" && /^[A-Za-z0-9_]{1,80}$/.test(value) ? value : "unclassified";
    };
    const runtime=runtimeInventory.status==="fulfilled" ? (()=>{
      const value=runtimeInventory.value,attempts=value.registry.attempts.filter(attempt=>attempt.jobId===key.jobId);
      return {kind:"observed",authority:value.registry.jobs.find(job=>job.jobId===key.jobId),settled:runtimeCoverageHasNoJobWriters(value,scope),
        attempts:attempts.slice(-64).map(attempt=>({generation:attempt.generation,attemptId:attempt.attemptId,phase:attempt.phase.kind,settled:runtimeAttemptSettled(attempt),containerId:runtimeContainerId(attempt)})),
        containerCount:value.containers.length,containers:value.containers.slice(0,64),
        orphanedCount:value.orphanedContainerIds.length,orphaned:value.orphanedContainerIds.slice(0,64),
        changedCount:value.changedContainerIds.length,changed:value.changedContainerIds.slice(0,64),
        unknownEndpoints:runtimeUnrecognizedJobEndpoints(value).slice(0,64),unverifiedResources:value.network.unverifiedResources.slice(0,64),
        jobProxies:value.network.proxies.filter(proxy=>proxy.jobId===key.jobId).slice(0,8),
        jobNetworks:value.network.networks.filter(network=>network.jobId===key.jobId).slice(0,8).map(network=>({id:network.id,name:network.name,
          verified:network.verified,containerCount:network.containerIds.length,containerIds:network.containerIds.slice(0,64)})),
        jobLeases:value.registry.network?.leases.filter(lease=>lease.jobId===key.jobId).slice(0,8)};
    })() : {kind:"unavailable",code:code(runtimeInventory.reason)};
    const allocator=candidateInventory.status==="fulfilled" ? {kind:"observed",authority:candidateInventory.value.registry.authority,
      attempts:candidateInventory.value.registry.attempts.slice(-64).map(attempt=>({generation:attempt.generation,attemptId:attempt.attemptId,phase:attempt.phase.kind}))} :
      {kind:"unavailable",code:code(candidateInventory.reason)};
    const coverage=JSON.stringify({event:"owned_relay_failure_coverage",scope,runtime,allocator});
    process.stderr.write((Buffer.byteLength(coverage)<=128*1024 ? coverage : JSON.stringify({event:"owned_relay_failure_coverage_refused",scope,code:"byte_limit"}))+"\n");
    } catch(snapshotError) { process.stderr.write(JSON.stringify({event:"owned_relay_failure_snapshot_refused",code:snapshotError instanceof Error?snapshotError.name:"unknown"})+"\n"); }
    throw error;
  } finally {
    if (worker?.getState() === "RUNNING") worker.shutdown();
    try { await running; } finally {
      try { await native?.close(); } finally { try { await connection?.close(); } finally { await server?.stop(); } }
    }
  }
  const serverVersion = (await pool.query("SHOW server_version")).rows[0].server_version;
  assert.ok(checkedOut);
  assert.ok(maintenance);
  const evidence = { codingRuntimeRelay: "passed", scenario: config.scenario, maintenance, retainedStop, linkedOperation:linked, checkout: { ...checkedOut, stopped: true }, postgresqlVersion: serverVersion, workerUid: process.getuid?.(), workerPrimaryGid: process.getgid?.(),
    actualConfinedPiWorker: true, committedSqlBeforeRuntime: true, workerDeathAfterDispatchRecovered: true, oneLogicalAttempt: true,
    actualWorkspaceEffectCount: 1, completionSurvivedNativeDeliveryLoss: true, deliveryRollbackAtomic: true, storedResultReachedFreshPiWorker: true,
    modelRequestsInFinishProcess: requests, operationId: saved.operationId, attemptId: saved.attemptId,
    actualModelProcessReceiptAndScopedCleanup: true, temporalWorkflowIntegration: "passed", temporalRuntimeRead: true,
    actualOwnerAdoptedVerifiedResult: true, lostDispatchReplyHeldForOwnerDecision: true,
    lostRuntimeAcknowledgmentAfterNativeDeliveryRecovered: true, releasedGenerations: (await pool.query("SELECT generation::float8 AS generation FROM birbcrew_ts.job_executions WHERE owner_id=$1 AND job_id=$2 AND state->>'kind'='released' ORDER BY generation",[config.ownerId,config.jobId])).rows.map(row=>z.int().positive().parse(row.generation)), stoppedWorkflowAndFreedSlots: true };
  const serialized = JSON.stringify(evidence);
  await writeFile(join(config.directory,"relay-result.json"),serialized,{mode:0o600,flag:"wx"});
  process.stdout.write(serialized);
} finally { await pool.end(); }
