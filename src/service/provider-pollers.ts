import {isTextEngine,type Engine} from "./domain.ts";
import {textStateLocation} from "./text-state-location.ts";
import {randomUUID,createHash} from "node:crypto";
import {Worker,type NativeConnection} from "@temporalio/worker";
import {memberActivities} from "./activities.ts";
import {activityQueue} from "./queues.ts";
import type {MemberStore} from "./store.ts";
import type {Supervisor} from "./supervisor.ts";
import {qualifyManagedLauncher} from "./provider-channel.ts";
import {providerTemplates,type ResolvedTemplate} from "./provider-templates.ts";

export async function startProviderPollers(store: MemberStore, supervisor: Supervisor, connection: NativeConnection,
  namespace: string, stateDir: string, path: string, onConnectionLoss: () => void) {
  const guard = await store.pool.connect();
  const pollerId = randomUUID();
  const lanes = new Map<string,{worker:Worker;run:Promise<void>}>();
  const starting = new Map<string,Promise<void>>();
  let closed = false;
  let leader = false;
  let healthy = true;
  let pending: Promise<void> | undefined;
  const shutdown = (profile:string) => {
    const lane = lanes.get(profile);
    if (lane?.worker.getState() === "RUNNING") lane.worker.shutdown();
  };
  const lost = () => { closed = true; for (const name of lanes.keys()) shutdown(name); };
  const disconnected = () => { if (!closed) { healthy = false; lost(); onConnectionLoss(); } };
  guard.on("error",disconnected);
  guard.on("end",disconnected);
  const attempted = new Map<string,number>();
  let launcherGeneration: string | undefined;
  async function startLane(profile:string,slot_id:string,engine:Engine,template:ResolvedTemplate) {
    await qualifyManagedLauncher(path,template);
    if (closed) return;
    const digest = createHash("sha256").update(slot_id).digest();
    if (isTextEngine(engine)) {
      const volume = await textStateLocation(stateDir,engine);
      await guard.query("INSERT INTO birbcrew_ts.text_state_locations(location_id,engine) VALUES($1,$2) ON CONFLICT DO NOTHING",[volume.locationId,engine]);
    }
    const volumeId = engine === "claude" || engine === "codex" ? slot_id : null;
    // Historical member rows keep their profile identity after replacement or disconnect.
    // The revocable provider_models row, rather than profile existence, grants admission.
    await guard.query(`INSERT INTO birbcrew_ts.profiles(name,engine,account_digest,volume)
      VALUES($1,$3,$2,$4) ON CONFLICT DO NOTHING`,[profile,digest,engine,volumeId]);
    const {rowCount} = await guard.query(`SELECT 1 FROM birbcrew_ts.profiles WHERE name=$1 AND engine=$3
      AND account_digest=$2 AND volume IS NOT DISTINCT FROM $4::uuid AND NOT delegate_task AND protected_tool IS NULL
      AND human_tool IS NULL AND capabilities IS NULL`,[profile,digest,engine,volumeId]);
    if (!rowCount || closed) return;
    const worker = await Worker.create({connection,namespace,taskQueue:activityQueue(engine,profile),
      activities:memberActivities(store,supervisor,new Map(),stateDir,engine,{profile,poller:pollerId})});
    const run = worker.run().catch(() => {}).finally(() => lanes.delete(profile));
    lanes.set(profile,{worker,run});
  }
  async function reconcile() {
    if (closed) return;
    if (!leader) {
      const lock = await guard.query("SELECT pg_try_advisory_lock(hashtextextended('crew.provider-pollers',0)) AS acquired");
      leader = lock.rows[0].acquired;
      if (!leader) return;
    }
    const policies = new Map((await providerTemplates()).map(t => [t.policyDigest,t]));
    const {rows} = await guard.query<{profile:string;slot_id:string;engine:Engine;policy_digest:string}>(`SELECT profile,slot_id,engine,policy_digest FROM birbcrew_ts.provider_models
      WHERE validated_at IS NOT NULL AND policy_digest=ANY($1::text[])
      AND EXISTS (SELECT FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open')
      AND EXISTS (SELECT FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active')`,[[...policies.keys()]]);
    if (rows.length) {
      const generation = await qualifyManagedLauncher(path);
      if (launcherGeneration && generation !== launcherGeneration) {
        await guard.query("UPDATE birbcrew_ts.provider_models SET status='unavailable',lease_until=NULL WHERE poller_id=$1",[pollerId]);
        await Promise.allSettled(starting.values());
        for (const name of lanes.keys()) shutdown(name);
        await Promise.allSettled([...lanes.values()].map(lane => lane.run));
      }
      launcherGeneration = generation;
    }
    const enabled = new Set(rows.map(row => row.profile));
    for (const profile of lanes.keys()) if (!enabled.has(profile)) shutdown(profile);
    for (const profile of attempted.keys()) if (!enabled.has(profile)) attempted.delete(profile);
    rows.sort((a,b) => (attempted.get(a.profile) ?? 0) - (attempted.get(b.profile) ?? 0));
    for (const {profile,slot_id,engine,policy_digest} of rows) {
      if (closed) return;
      if (!lanes.has(profile)) {
        if (!starting.has(profile) && starting.size < 2) {
          attempted.set(profile,Date.now());
          starting.set(profile,startLane(profile,slot_id,engine,policies.get(policy_digest)!).catch(() => {}).finally(() => starting.delete(profile)));
        }
        continue;
      }
      try {
        if (closed || lanes.get(profile)?.worker.getState() !== "RUNNING") { shutdown(profile); continue; }
        await guard.query(`UPDATE birbcrew_ts.provider_models SET status='ready',poller_id=$2,
          lease_until=clock_timestamp()+interval '20 seconds' WHERE profile=$1 AND slot_id=$3 AND validated_at IS NOT NULL`,
          [profile,pollerId,slot_id]);
      } catch { shutdown(profile); }
    }
  }
  const tick = () => {
    if (!pending && !closed) pending = reconcile().catch(() => {
      for (const profile of lanes.keys()) shutdown(profile);
    }).finally(() => { pending = undefined; });
  };
  tick();
  const timer = setInterval(tick,2000);
  return async () => {
    clearInterval(timer);
    lost();
    await pending;
    await Promise.all(starting.values());
    for (const name of lanes.keys()) shutdown(name);
    await Promise.allSettled([...lanes.values()].map(lane => lane.run));
    try {
      if (leader && healthy) await guard.query(`UPDATE birbcrew_ts.provider_models SET poller_id=NULL,lease_until=NULL,status='unavailable'
        WHERE poller_id=$1`,[pollerId]);
    } finally { guard.release(true); }
  };
}
