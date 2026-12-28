import { contentErasureActivities, textLocationCleanupActivity } from "./content-erasure-activities.ts";
import { textStateLocation } from "./text-state-location.ts";
import { textCleanupQueue } from "./queues.ts";
import { startContentErasureReconciliation } from "./content-erasure-reconciliation.ts";
import type { claudeBindings } from "./claude-catalog.ts";
import { registerProfiles } from "./deployment.ts";
import { Pool } from "pg";
import { progressActivity } from "./progress-activity.ts";
import { cancelLive, decideLiveActivity } from "./codex-calls.ts";
import { open, mkdir, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { DelegationReconciler } from "./delegation-control.ts";
import { TemporalDelegationWorkflows } from "./delegation-control-workflows.ts";
import { startDelegationReconciliation } from "./delegation-reconciliation.ts";
import { NativeConnection, Worker } from "@temporalio/worker";
import { ChildStore } from "./children.ts";
import { startSupervisor } from "./supervisor.ts";
import { engineSchema, textEngines } from "./domain.ts";
import type { MemberProfile } from "./profiles.ts";
import { expiryActivity, memberActivities } from "./activities.ts";
import { memberTaskQueue, activityQueue } from "./queues.ts";
import { ownerAdmissionActivity, MemberStore } from "./store.ts";
import { temporalConnectionOptions, type TemporalSettings } from "./temporal-config.ts";
import { JobReconciler, startJobReconciliation, temporalJobWake } from "./job-reconciliation.ts";
import { codingJobQueue, type CodingJobActivities } from "./job-workflow-protocol.ts";
import { jobWatchQueue } from "./job-watch-workflow-protocol.ts";
import type { JobWatchController } from "./job-watch-controller.ts";
import { JobWatchReconciler,temporalJobWatchWake } from "./job-watch-reconciliation.ts";

async function touch(path: string) {
  const file = await open(path, "a");
  try { const now = new Date(); await file.utimes(now, now); } finally { await file.close(); }
}

/** Coding jobs have their own queue and activities. Ordinary member workflows
 * retain their existing workers and their own native checkpoint contract. */
export async function runCodingWorker({ store, temporal, activities, watch, heartbeat, signal }: {
  store: MemberStore; temporal: TemporalSettings; activities: CodingJobActivities; watch:Pick<JobWatchController,"tick">; heartbeat?: string; signal?:AbortSignal;
}) {
  if(signal?.aborted)return;
  const connection = await NativeConnection.connect(await temporalConnectionOptions(temporal));
  let clientConnection: Connection | undefined, worker: Worker | undefined,watchWorker:Worker|undefined;
  let reconciler: ReturnType<typeof startJobReconciliation> | undefined, beats: ReturnType<typeof setInterval> | undefined;
  let watchReconciler:ReturnType<typeof startJobReconciliation>|undefined;
  let running: Promise<void> | undefined;
  let abort: (()=>void)|undefined;
  const runs:Promise<void>[]=[];
  try {
    clientConnection = await Connection.connect(await temporalConnectionOptions(temporal));
    worker = await Worker.create({ connection, namespace: temporal.namespace, taskQueue: codingJobQueue, activities,
      workflowsPath: fileURLToPath(new URL("./job-workflow.ts", import.meta.url)), maxConcurrentActivityTaskExecutions: 4 });
    watchWorker=await Worker.create({connection,namespace:temporal.namespace,taskQueue:jobWatchQueue,
      activities:{runWatchTick:(input:unknown)=>watch.tick(input)},workflowsPath:fileURLToPath(new URL("./job-watch-workflow.ts",import.meta.url)),maxConcurrentActivityTaskExecutions:4});
    const codingRun=worker.run(),watchRun=watchWorker.run();void codingRun.catch(()=>{});void watchRun.catch(()=>{});
    runs.push(codingRun,watchRun);
    running=Promise.race([codingRun,watchRun]);void running.catch(()=>{});
    const client=new Client({connection:clientConnection,namespace:temporal.namespace});
    reconciler = startJobReconciliation(new JobReconciler(store, temporalJobWake(client)));
    watchReconciler=startJobReconciliation(new JobWatchReconciler(store,temporalJobWatchWake(client)));
    if (heartbeat !== undefined) beats = setInterval(() => {
      if (worker?.getState() === "RUNNING" && watchWorker?.getState()==="RUNNING" && reconciler?.healthy() && watchReconciler?.healthy()) void touch(heartbeat).catch(() => {
        console.error(JSON.stringify({ event: "coding_worker_heartbeat_failed" }));
      });
    }, 5_000);
    if(signal){
      const stopped=new Promise<void>(resolve=>{abort=()=>resolve();signal.addEventListener("abort",abort,{once:true});if(signal.aborted)resolve();});
      await Promise.race([running,stopped]);
    }else await running;
  } finally {
    if(signal && abort)signal.removeEventListener("abort",abort);
    clearInterval(beats);
    try {
      if (worker?.getState() === "RUNNING") worker.shutdown();
      if(watchWorker?.getState()==="RUNNING")watchWorker.shutdown();
      await Promise.all([reconciler?.stop(),watchReconciler?.stop()]);
      const settled=await Promise.allSettled(runs);const failed=settled.find(result=>result.status==="rejected");
      if(failed?.status==="rejected")throw failed.reason;
    } finally { try { await clientConnection?.close(); } finally { await connection.close(); } }
  }
}

/** The activities the member task queue serves beside the conversation workflows. */
export function memberQueueActivities(store: MemberStore, erasureStore: MemberStore = store) {
  const children = new ChildStore(store.pool);
  return { ...contentErasureActivities(erasureStore), rejectUnstartedAdmission:store.rejectUnstartedAdmission.bind(store), recordAcceptance:ownerAdmissionActivity(store), rejectAccepted:store.rejectAccepted.bind(store), conversationProgress:progressActivity(store), cancelGenerating:store.cancelGenerating.bind(store), decideLive:decideLiveActivity.bind(null,store.pool), cancelLive:cancelLive.bind(null,store.pool),
    reconcileTurn: store.reconcileTurn.bind(store), reconcileChild:children.reconcile.bind(children),
    closeExitedChild: children.closeExitedChild.bind(children), quarantineDelegation: children.quarantineDelegation.bind(children),
    expireApproval: expiryActivity(store) };
}

export async function runMemberWorker({ store, temporal, profiles, discovery, configPath, stateDir, heartbeat, controlPool }: {
  store: MemberStore; temporal: TemporalSettings; profiles: ReadonlyMap<string, MemberProfile>;
  discovery?: ReturnType<typeof claudeBindings>; configPath: string; stateDir: string; heartbeat?: string; controlPool: Pool;
}) {
  await mkdir(stateDir,{recursive:true,mode:0o700});
  stateDir=await realpath(stateDir);
  const { namespace } = temporal;
  const erasurePool = new Pool({ ...store.pool.options, password: store.pool.options.password, max: 2, connectionTimeoutMillis: 2000, statement_timeout: 5000, query_timeout: 7000 });
  // The reconciler reports active pool failures. Keep shutdown errors handled too.
  erasurePool.on("error", () => {});
  const erasureStore = new MemberStore(erasurePool);
  const workers: Worker[] = [];
  const running: Promise<void>[] = [];
  let connection: NativeConnection | undefined;
  let supervisor: Awaited<ReturnType<typeof startSupervisor>> | undefined;
  let clientConnection: Connection | undefined;
  let reconciler: ReturnType<typeof startDelegationReconciliation> | undefined;
  let erasureReconciler: ReturnType<typeof startContentErasureReconciliation> | undefined;
  let beats: ReturnType<typeof setInterval> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRefresh: Promise<void> | undefined;
  let stopRefresh: (() => void) | undefined;
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => {});
  const serve = (worker: Worker) => {
    workers.push(worker);
    const run = worker.run();
    void run.catch(failure.reject);
    running.push(run);
  };
  try {
    connection = await NativeConnection.connect(await temporalConnectionOptions(temporal));
    clientConnection = await Connection.connect(await temporalConnectionOptions(temporal));
    const control = new DelegationReconciler({ pool: controlPool, workflows: new TemporalDelegationWorkflows(
      new Client({ connection: clientConnection, namespace })) });
    serve(await Worker.create({
      connection, namespace, taskQueue: memberTaskQueue, activities: memberQueueActivities(store, erasureStore),
      workflowsPath: fileURLToPath(new URL("./workflow.ts", import.meta.url)),
    }));
    for (const engine of textEngines) {
      if (![...profiles.values()].some(entry=>entry[engine])) continue;
      const { locationId } = await textStateLocation(stateDir,engine);
      serve(await Worker.create({ connection, namespace, taskQueue:textCleanupQueue(locationId),
        activities:{cleanTextLocation:textLocationCleanupActivity(erasureStore,stateDir,locationId,engine)} }));
    }
    supervisor = await startSupervisor(configPath, stateDir);
    const consumers: { engine: string; profile: string; label: string; worker: Worker }[] = [];
    for (const [profile, engines] of profiles) {
      for (const engine of engineSchema.options) {
        if (!engines[engine]) continue;
        const activities = memberActivities(store, supervisor, profiles, stateDir, engine);
        const worker = await Worker.create({
          connection, namespace, activities, taskQueue: activityQueue(engine, profile),
          ...(engine === "codex" && { maxConcurrentActivityTaskExecutions: 2 }),
        });
        serve(worker);
        const label = engine === "pi" ? engines.pi?.model.id : engines[engine]?.model;
        consumers.push({ engine, profile, label: label ?? profile, worker });
      }
    }
    const prepared = new Set(profiles.keys());
    let stopping = false;
    const refresh = async () => {
      try { await discovery?.refresh(store.pool, async names => {
        for (const name of names) {
          if (prepared.has(name) || stopping) continue;
          const binding = profiles.get(name)!;
          await registerProfiles(store.pool, new Map([[name, binding]]), stateDir);
          const worker = await Worker.create({ connection, namespace, activities: memberActivities(store, supervisor!, profiles, stateDir, "claude"),
            taskQueue: activityQueue("claude", name) });
          serve(worker);
          consumers.push({engine:"claude",profile:name,label:binding.claude!.model,worker});
          prepared.add(name);
        }
      }); } catch { console.error("Claude catalog refresh unavailable"); }
      const ready = consumers.filter(c => c.worker.getState() === "RUNNING");
      await store.pool.query(`INSERT INTO birbcrew_ts.creation_leases(engine,profile,label,expires_at)
        SELECT engine,profile,label,now()+interval '3 minutes' FROM unnest($1::text[],$2::text[],$3::text[]) t(engine,profile,label)
        ON CONFLICT(engine,profile) DO UPDATE SET label=excluded.label,expires_at=excluded.expires_at`,
        [ready.map(c=>c.engine),ready.map(c=>c.profile),ready.map(c=>c.label)]);
    };
    {
      const tick = async () => {
        try { await refresh(); } catch { console.error("Creation leases unavailable"); }
        if (!stopping) refreshTimer = setTimeout(() => { pendingRefresh = tick(); }, 60000);
      };
      stopRefresh = () => { stopping = true; clearTimeout(refreshTimer); };
      pendingRefresh = tick();
    }
    if (workers.length === 1) throw new Error("No member engines configured");
    reconciler = startDelegationReconciliation(control, controlPool);
    erasureReconciler = startContentErasureReconciliation(erasurePool,new Client({connection:clientConnection,namespace}));
    let reported = false;
    const beat = () => {
      if (!erasureReconciler?.healthy() || !reconciler?.healthy() || heartbeat === undefined || !workers.every((worker) => worker.getState() === "RUNNING")) return;
      void touch(heartbeat).catch(() => {
        if (!reported) console.error("Cannot update BIRBCREW_WORKER_HEARTBEAT_FILE");
        reported = true;
      });
    };
    beats = heartbeat === undefined ? undefined : setInterval(beat, 5000);
    await Promise.race([failure.promise, Promise.all(running), supervisor.exited.then(() => { throw new Error("SDK supervisor stopped"); })]);
  } finally {
    stopRefresh?.();
    await pendingRefresh;
    clearInterval(beats);
    const settled = Promise.all([reconciler?.stop(),erasureReconciler?.stop()]);
    try {
      const errors: unknown[] = [];
      for (const worker of workers.filter(worker => worker.getState() === "RUNNING")) {
        try { worker.shutdown(); } catch (error) { errors.push(error); }
      }
      try { await settled; } finally { await Promise.allSettled(running); }
      if (errors.length) throw new AggregateError(errors, "Member worker shutdown failed");
    } finally {
      try { await supervisor?.close(); }
      finally {
        try { await clientConnection?.close(); }
        finally { try { await connection?.close(); } finally { await erasurePool.end(); } }
      }
    }
  }
}
