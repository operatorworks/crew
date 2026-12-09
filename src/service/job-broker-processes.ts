import { constants, type Dir } from "node:fs";
import { lstat, open, opendir, readFile, readdir, readlink, realpath, statfs, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerActor, brokerDeath, brokerHandle, brokerScope, brokerScopeInventoryEntry as inventoryEntry } from "./job-broker-contract.ts";
import { brokerLaunchReceipt, brokerResourcePolicy, brokerViewReceipt } from "./job-broker-launch-contract.ts";
import { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { brokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { BrokerRemovalSession, BrokerRemovalFailure } from "./job-broker-removal.ts";
import { brokerOriginalRemovalCertificate } from "./job-broker-original-removal-contract.ts";
import { brokerNeverLaunchedAbsence } from "./job-broker-history-contract.ts";
import { brokerInventoryPolicy } from "./job-broker-process-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase()), inode = brokerHandle.shape.cgroupInode;
const configuration = z.strictObject({ cgroupRoot: z.string().startsWith("/sys/fs/cgroup/"), credentialUid: brokerHandle.shape.credentialUid });
const scopeIdentity = z.strictObject({ attemptId: uuid, cgroupInode: inode });
const viewContext = z.strictObject({ lease: brokerWorkspaceLease, mode: brokerViewReceipt.shape.mode });
const pidList = z.string().refine(value => value === "" || /^(?:[1-9][0-9]*\n)+$/.test(value))
  .transform(value => value === "" ? [] : value.trimEnd().split("\n").map(value => brokerActor.shape.pid.parse(Number(value))))
  .pipe(inventoryEntry.shape.pids);
// An open /proc/<pid>/stat descriptor reports ESRCH if the task is reaped
// before read; opening after removal reports ENOENT. Neither proves scope death.
const actorMissing = (error: unknown) => error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH");
export class BrokerProcessRefused extends Error {
  constructor(cause?: unknown) { super("broker_process_unproven", { cause }); this.name = "BrokerProcessRefused"; }
}
export class BrokerProcessCleanupFailed extends BrokerProcessRefused {
  constructor(cause: unknown) { super(cause); this.name = "BrokerProcessCleanupFailed"; }
}
const hold = (cause?: unknown): never => { throw new BrokerProcessRefused(cause); };
async function actor(pid: number) {
  const text = await readFile(`/proc/${pid}/stat`, "utf8"), end = text.lastIndexOf(")");
  if (!text.startsWith(`${pid} (`) || end < 0) return hold();
  const fields = text.slice(end + 2).split(" ");
  const identity = brokerActor.parse({ bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(), pid, birth: fields[19] });
  return { identity, state: z.enum(["R", "S", "D", "T", "t", "Z", "X", "I", "P", "W", "K"]).parse(fields[0]),
    parentPid: z.int().nonnegative().parse(Number(fields[1])) };
}

// Verify the only public runtime file preserved across the /run mask. The
// source can belong to a static system resolver service, never a job identity.
async function observeResolver(childPid: number, mounts: Array<{ point: string; options: string[] }>) {
  let source: string;
  try { source = await realpath("/etc/resolv.conf"); }
  catch (error) { if (actorMissing(error)) return ["crew-worker"]; throw error; }
  if (!source.startsWith("/run/")) return ["crew-worker"];
  const visible = `/proc/${childPid}/root`, original = await lstat(source), mounted = await lstat(visible + source);
  for (const info of [original, mounted]) if (!info.isFile() || info.uid >= 1000 || info.nlink !== 1 ||
    (info.mode & 0o022) || !(info.mode & 0o004) || info.size > 65536) return hold();
  if (original.ino !== mounted.ino || original.dev !== mounted.dev) return hold();
  const entries = mounts.filter(mount => mount.point === source);
  if (entries.length !== 1 || ["ro", "nosuid", "nodev", "noexec"].some(option => !entries[0].options.includes(option))) return hold();
  let child = basename(source);
  for (let path = dirname(source); ; path = dirname(path)) {
    const host = await lstat(path), view = await lstat(visible + path);
    if (!host.isDirectory() || host.uid >= 1000 || (host.mode & 0o022) || !(host.mode & 0o001) ||
      !view.isDirectory() || view.uid !== 0 || (view.mode & 0o7777) !== 0o755) return hold();
    if (path === "/run") return ["crew-worker", child].sort();
    if (canonicalDigest((await readdir(visible + path)).sort()) !== canonicalDigest([child])) return hold();
    child = basename(path);
  }
}

/** Root-only observation of deterministic native scopes. No PID or process
 * group exit substitutes for an empty, unpopulated retained cgroup. */
export class BrokerProcesses {
  private readonly config: z.infer<typeof configuration>;
  private readonly root: FileHandle;
  private readonly removalSessions = new Set<BrokerRemovalSession>();
  private readonly failedDescriptors = new Set<FileHandle>();
  private readonly failedReaders = new Set<Dir>();
  private readonly path: string;
  private constructor(config: z.infer<typeof configuration>, root: FileHandle) {
    this.config = config; this.root = root; this.path = `/proc/self/fd/${root.fd}`;
  }
  static async open(input: unknown) {
    const config = configuration.parse(input);
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    const root = await open(config.cgroupRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const processes = new BrokerProcesses(config, root);
    try { await processes.verify(); return processes; } catch { await processes.closeFile(root); return hold(); }
  }
  async close() {
    const results = await Promise.allSettled([
      ...[...this.removalSessions].map(async session => { await this.closeProofSession(session); this.removalSessions.delete(session); }),
      ...[...this.failedDescriptors].map(file => this.closeFile(file)),
      ...[...this.failedReaders].map(reader => this.closeReader(reader)),
    ]);
    await this.closeFile(this.root); if (results.some(result => result.status === "rejected")) throw new BrokerProcessCleanupFailed(results);
  }
  private async closeFile(file: FileHandle) {
    try { await file.close(); this.failedDescriptors.delete(file); }
    catch (error) { this.failedDescriptors.add(file); throw new BrokerProcessCleanupFailed(error); }
  }
  private async closeReader(reader: Dir) {
    try { await reader.close(); this.failedReaders.delete(reader); }
    catch (error) { this.failedReaders.add(reader); throw new BrokerProcessCleanupFailed(error); }
  }
  private async kernelText(path: string, maximum: number) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(maximum + 1); let bytes = 0;
      for (;;) {
        const next = await file.read(buffer, bytes, buffer.length - bytes, null); bytes += next.bytesRead;
        if (bytes > maximum) return hold();
        if (!next.bytesRead) return buffer.subarray(0, bytes).toString("utf8");
      }
    } finally { await this.closeFile(file); }
  }
  private async verify() {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || await realpath(this.config.cgroupRoot) !== this.config.cgroupRoot) return hold();
    const actual = await lstat(this.config.cgroupRoot, { bigint: true }), pinned = await this.root.stat({ bigint: true });
    if (!actual.isDirectory() || actual.uid !== 0n || (actual.mode & 0o7777n) !== 0o700n || actual.ino !== pinned.ino || actual.dev !== pinned.dev ||
      (await statfs(this.path, { bigint: true })).type !== 0x63677270n) return hold();
    for (let path = this.config.cgroupRoot; ; path = dirname(path)) {
      const metadata = await lstat(path), procs = await lstat(join(path, "cgroup.procs"));
      if (!metadata.isDirectory() || metadata.uid !== 0 || (metadata.mode & 0o022) || !procs.isFile() || procs.uid !== 0 || (procs.mode & 0o022)) return hold();
      if (path === "/sys/fs/cgroup") break;
      if (path === "/") return hold();
    }
  }
  private async scope(value: z.infer<typeof scopeIdentity>) {
    await this.verify();
    const path = join(this.path, `crew-attempt-${value.attemptId}`), file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat({ bigint: true });
      if (metadata.uid !== 0n || (metadata.mode & 0o7777n) !== 0o700n || metadata.ino.toString() !== value.cgroupInode) return hold();
      return file;
    } catch { await this.closeFile(file); return hold(); }
  }
  private async members(scope: FileHandle) {
    const path = `/proc/self/fd/${scope.fd}`;
    const pids = pidList.parse(await this.kernelText(join(path, "cgroup.procs"), brokerInventoryPolicy.pidTextBytes));
    const events = await this.kernelText(join(path, "cgroup.events"), brokerInventoryPolicy.eventsBytes);
    const populated = /^populated ([01])$/m.exec(events);
    if (!populated) return hold();
    return { pids, populated: populated[1] === "1" };
  }
  async inventory() {
    await this.verify();
    const inventory: z.infer<typeof inventoryEntry>[] = [];
    const reader = await opendir(this.path, { bufferSize: brokerInventoryPolicy.directoryBufferEntries }); let entries = 0;
    try {
      for (;;) {
        const entry = await reader.read(); if (!entry) break;
        if (++entries > brokerInventoryPolicy.directoryEntries) return hold();
        const name = entry.name;
        if (!name.startsWith("crew-attempt-")) {
          // Kernel control files are allowed; any other child scope is an orphan.
          if ((await lstat(join(this.path, name))).isDirectory()) return hold();
          continue;
        }
        if (inventory.length >= brokerInventoryPolicy.scopes) return hold();
        const attemptId = uuid.parse(name.slice("crew-attempt-".length));
        if (name !== `crew-attempt-${attemptId}`) return hold();
        const metadata = await lstat(join(this.path, name), { bigint: true });
        const identity = scopeIdentity.parse({ attemptId, cgroupInode: metadata.ino.toString() }), file = await this.scope(identity);
        try { inventory.push(inventoryEntry.parse({ ...identity, ...await this.members(file) })); } finally { await this.closeFile(file); }
      }
    } finally { await this.closeReader(reader); }
    return inventory.sort((a, b) => a.attemptId.localeCompare(b.attemptId));
  }
  private async observeViews(ready: z.infer<typeof brokerLaunchReceipt>, input: unknown) {
    const { lease, mode } = viewContext.parse(input), views = ready.views;
    if (views.mode !== mode) return hold();
    if (lease.credentialUid !== this.config.credentialUid || lease.device !== views.device || lease.projectId !== views.projectId || lease.rootInode !== views.rootInode ||
      lease.bytes !== views.hardBytes || lease.inodes !== views.hardInodes ||
      await realpath(lease.root) !== lease.root) return hold();
    for (let path = lease.root; ; path = dirname(path)) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) return hold();
      if (path === "/") break;
    }
    const root = await lstat(lease.root, { bigint: true });
    if ((root.mode & 0o7777n) !== 0o700n || root.ino.toString() !== views.rootInode || root.dev.toString() !== views.device) return hold();
    const container = await lstat(`/proc/${ready.childPid}/root/run/crew-worker`);
    if (!container.isDirectory() || container.uid !== 0 || container.gid !== 0 || (container.mode & 0o7777) !== 0o755) return hold();
    const text = await readFile(`/proc/${ready.childPid}/mountinfo`, "utf8");
    const mounts = text.trimEnd().split("\n").map(line => {
      const fields = line.split(" "), separator = fields.indexOf("-");
      if (fields.length < 10 || separator < 6 || fields[4].includes("\\")) return hold();
      return { point: fields[4], options: fields[5].split(","), filesystem: fields[separator + 1] };
    });
    const runtimeNames = await observeResolver(ready.childPid, mounts);
    const writable = new Set(["/run/crew-worker/home", "/run/crew-worker/tmp", "/run/crew-worker/output", "/tmp", "/var/tmp",
      ...(views.mode === "mutation" ? ["/run/crew-worker/work"] : [])]);
    for (const mount of mounts) if (!mount.options.includes("ro") && (!mount.options.includes("rw") || !writable.has(mount.point))) return hold();
    for (const path of ["/", "/home", "/root", "/run", ...writable, "/run/crew-worker/work"]) {
      const entries = mounts.filter(mount => mount.point === path);
      const masked = ["/home", "/root", "/run"].includes(path);
      if (!entries.length || (!masked && entries.length !== 1) || entries.some(entry => !entry.options.includes(writable.has(path) ? "rw" : "ro"))) return hold();
      if ((writable.has(path) || path === "/run/crew-worker/work") && entries.some(entry => !entry.options.includes("nosuid") || !entry.options.includes("nodev"))) return hold();
      if (masked) {
        const visible = `/proc/${ready.childPid}/root${path}`, names = await readdir(visible), info = await lstat(visible);
        if ((await statfs(visible, { bigint: true })).type !== 0x01021994n || !info.isDirectory() || info.uid !== 0 || (info.mode & 0o7777) !== 0o755 ||
          canonicalDigest(names.sort()) !== canonicalDigest(path === "/run" ? runtimeNames : [])) return hold();
      }
    }
    const status = await readFile(`/proc/${ready.childPid}/status`, "utf8");
    const gids = /^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
    if (!gids || gids.slice(1).some(value => Number(value) !== lease.credentialGid) || !/^Groups:[ \t]*$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status) ||
      ["CapEff", "CapPrm", "CapBnd", "CapInh", "CapAmb"].some(field => !new RegExp(`^${field}:\\s+0000000000000000$`, "m").test(status))) return hold();
    for (const [name, inode] of [["work", views.workInode], ["home", views.homeInode], ["tmp", views.tmpInode], ["output", views.outputInode]]) {
      const source = join(lease.root, name, ...(name === "work" ? [] : [ready.attemptId]));
      const original = await lstat(source, { bigint: true }), mounted = await lstat(`/proc/${ready.childPid}/root/run/crew-worker/${name}`, { bigint: true });
      for (const info of [original, mounted]) if (!info.isDirectory() || info.uid !== BigInt(lease.credentialUid) || info.gid !== BigInt(lease.credentialGid) ||
        (info.mode & 0o7777n) !== 0o700n || info.ino.toString() !== inode || info.dev.toString() !== views.device) return hold();
    }
    for (const path of ["/tmp", "/var/tmp"]) {
      const info = await lstat(`/proc/${ready.childPid}/root${path}`, { bigint: true });
      if (!info.isDirectory() || info.ino.toString() !== views.tmpInode || info.dev.toString() !== views.device) return hold();
    }
    return canonicalDigest(lease);
  }
  async observeReady(input: unknown, context: unknown) {
    const ready = brokerLaunchReceipt.parse(input), file = await this.scope({ attemptId: ready.attemptId, cgroupInode: ready.cgroupInode });
    try {
      const policy = brokerResourcePolicy;
      if (await readlink(`/proc/${ready.pid}/fd/${ready.deadlineFd}`) !== "anon_inode:[timerfd]") return hold();
      const before = process.hrtime.bigint(), timer = await readFile(`/proc/${ready.pid}/fdinfo/${ready.deadlineFd}`, "utf8"), after = process.hrtime.bigint();
      const remaining = /^it_value:\s+\(([0-9]+), ([0-9]+)\)$/m.exec(timer);
      if (!remaining || !/^clockid:\s+1$/m.test(timer) || !/^settime flags:\s+0*1$/m.test(timer) || !/^it_interval:\s+\(0, 0\)$/m.test(timer)) return hold();
      const nanos = BigInt(remaining[1]) * 1000000000n + BigInt(remaining[2]), expires = BigInt(ready.deadlineNs), maximum = BigInt(policy.lifetimeSeconds) * 1000000000n;
      if (nanos <= 0n || nanos > maximum || expires <= after || expires > before + maximum || expires < before + nanos - 1000000n || expires > after + nanos + 1000000n) return hold();
      for (const [name, value] of [["memory.max", String(policy.memoryBytes)], ["memory.swap.max", String(policy.swapBytes)],
        ["memory.oom.group", policy.oomGroup ? "1" : "0"], ["pids.max", String(policy.pids)], ["cpu.max", `${policy.cpuMicros} ${policy.cpuPeriodMicros}`]]) {
        if ((await readFile(`/proc/self/fd/${file.fd}/${name}`, "utf8")).trim() !== value) return hold();
      }
      const supervisor = await actor(ready.pid), worker = await actor(ready.childPid);
      for (const [observed, uid] of [[supervisor, 0], [worker, this.config.credentialUid]] satisfies [Awaited<ReturnType<typeof actor>>, number][]) {
        if (["Z", "X"].includes(observed.state)) return hold();
        if ((await readFile(`/proc/${observed.identity.pid}/oom_score_adj`, "utf8")).trim() !== String(policy.oomScoreAdj)) return hold();
        const status = await readFile(`/proc/${observed.identity.pid}/status`, "utf8");
        if (observed.identity.pid === ready.childPid && (!/^Seccomp:\s+2$/m.test(status) || !/^Seccomp_filters:\s+[1-9][0-9]*$/m.test(status))) return hold();
        const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
        if (!ids || ids.slice(1).some(value => Number(value) !== uid) ||
          await readFile(`/proc/${observed.identity.pid}/cgroup`, "utf8") !== `0::${this.config.cgroupRoot.slice("/sys/fs/cgroup".length)}/crew-attempt-${ready.attemptId}\n`) return hold();
      }
      if (supervisor.parentPid !== process.pid || worker.parentPid !== ready.pid || !/^NSpid:\s+\d+\s+1$/m.test(await readFile(`/proc/${ready.childPid}/status`, "utf8"))) return hold();
      const members = await this.members(file);
      if (!members.populated || !members.pids.includes(ready.pid) || !members.pids.includes(ready.childPid)) return hold();
      const workspaceLeaseDigest = await this.observeViews(ready, context);
      const handle = brokerHandle.parse({ version: 1, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), workspaceLeaseDigest, views: ready.views,
        deadlineNs: ready.deadlineNs,
        attemptId: ready.attemptId, nonce: ready.nonce, cgroupInode: ready.cgroupInode,
        credentialUid: this.config.credentialUid, supervisor: supervisor.identity, worker: worker.identity });
      if (canonicalDigest((await actor(ready.pid)).identity) !== canonicalDigest(handle.supervisor) ||
        canonicalDigest((await actor(ready.childPid)).identity) !== canonicalDigest(handle.worker)) return hold();
      return handle;
    } catch (error) { if (error instanceof BrokerProcessCleanupFailed) throw error; return hold(error); } finally { await this.closeFile(file); }
  }
  async discoverScope(input: unknown) {
    const value = scopeIdentity.parse(input), file = await this.scope(value);
    try { return brokerScope.parse({ ...value, bootId: (await actor(process.pid)).identity.bootId, credentialUid: this.config.credentialUid }); }
    finally { await this.closeFile(file); }
  }
  async proveDeath(input: unknown) { return this.death(input, false); }
  async proveReadRemoval(input: unknown) {
    const probe = brokerPushReadProbe.parse(input);
    if (probe.physical?.kind !== "removed" || probe.physical.certificate.plan.handle.credentialUid !== this.config.credentialUid) return hold();
    await this.proveRemoval(probe.physical.certificate.plan);
    return probe.physical.certificate;
  }
  async proveOriginalRemoval(input: unknown) {
    const certificate = brokerOriginalRemovalCertificate.parse(input);
    if (certificate.plan.handle.credentialUid !== this.config.credentialUid) return hold();
    await this.proveRemoval(certificate.plan);
    return certificate;
  }
  async proveNeverLaunched(input: { terminal: unknown; proof: unknown }) {
    const proof = brokerNeverLaunchedAbsence.parse(input.proof);
    if (proof.lease.credentialUid !== this.config.credentialUid) return hold();
    await this.closeProofSessions();
    let session;
    try { session = await BrokerRemovalSession.resumeNeverLaunched({ ...input, proof, cgroupRoot: this.config.cgroupRoot }); }
    catch (error) { if (error instanceof BrokerRemovalFailure) { this.removalSessions.add(error.session); throw new BrokerProcessCleanupFailed(error); } throw error; }
    await this.assertClosedAbsent(session); return proof;
  }
  async certifyNeverLaunched(input: { terminal: unknown; lease: unknown }) {
    const lease = brokerWorkspaceLease.parse(input.lease);
    if (lease.credentialUid !== this.config.credentialUid) return hold();
    await this.closeProofSessions();
    let session;
    try { session = await BrokerRemovalSession.neverLaunched({ ...input, lease, cgroupRoot: this.config.cgroupRoot }); }
    catch (error) { if (error instanceof BrokerRemovalFailure) { this.removalSessions.add(error.session); throw new BrokerProcessCleanupFailed(error); } throw error; }
    try { const proof = await session.certifyNeverLaunched(input.terminal); await session.assertAbsent(); return proof; }
    finally { await this.closeProofSession(session); }
  }
  private async closeProofSessions() {
    for (const prior of this.removalSessions) { await this.closeProofSession(prior); this.removalSessions.delete(prior); }
  }
  private async proveRemoval(plan: unknown) {
    await this.closeProofSessions();
    let session;
    try { session = await BrokerRemovalSession.resume({ cgroupRoot: this.config.cgroupRoot, plan }); }
    catch (error) { if (error instanceof BrokerRemovalFailure) { this.removalSessions.add(error.session); throw new BrokerProcessCleanupFailed(error); } throw error; }
    await this.assertClosedAbsent(session);
  }
  private async assertClosedAbsent(session: BrokerRemovalSession) {
    try { await session.assertAbsent(); }
    finally { await this.closeProofSession(session); }
  }
  private async closeProofSession(session: BrokerRemovalSession) {
    try { await session.close(); } catch (error) { this.removalSessions.add(session); throw new BrokerProcessCleanupFailed(error); }
  }
  async terminate(input: unknown) { return this.death(input, true); }
  /** A crash can lose Ready before its durable handle. Discover and kill that
   * retained deterministic scope, preserving an unknown operation outcome. */
  async terminateDiscovered(input: unknown) { return this.settle(brokerScope.parse(input), null, true); }
  async proveDiscoveredDeath(input: unknown) { return this.settle(brokerScope.parse(input), null, false); }
  private async death(input: unknown, kill: boolean) {
    const handle = brokerHandle.parse(input);
    return this.settle(brokerScope.parse({ attemptId: handle.attemptId, cgroupInode: handle.cgroupInode,
      bootId: handle.supervisor.bootId, credentialUid: handle.credentialUid }), [handle.supervisor, handle.worker], kill);
  }
  private async settle(scope: z.infer<typeof brokerScope>, originals: z.infer<typeof brokerActor>[] | null, kill: boolean) {
    const file = await this.scope(scope);
    try {
      if (scope.credentialUid !== this.config.credentialUid || (await actor(process.pid)).identity.bootId !== scope.bootId) return hold();
      if (originals === null) {
        originals = [];
        for (const pid of (await this.members(file)).pids) {
          try { originals.push((await actor(pid)).identity); } catch (error) { if (!actorMissing(error)) throw error; }
        }
      }
      if (kill) {
        const control = await open(`/proc/self/fd/${file.fd}/cgroup.kill`, constants.O_WRONLY | constants.O_NOFOLLOW);
        try { await control.writeFile("1"); } finally { await this.closeFile(control); }
      }
      const deadline = Date.now() + (kill ? 10000 : 0);
      for (;;) {
        const before = await this.members(file);
        const gone = await Promise.all(originals.map(async original => {
          try { return canonicalDigest((await actor(original.pid)).identity) !== canonicalDigest(original); }
          catch (error) { if (actorMissing(error)) return true; throw error; }
        }));
        const after = await this.members(file);
        if (!before.populated && !before.pids.length && !after.populated && !after.pids.length && gone.every(Boolean)) break;
        if (Date.now() >= deadline) return hold();
        await delay(10);
      }
      const evidence = { version: 1, attemptId: scope.attemptId, bootId: scope.bootId, cgroupInode: scope.cgroupInode,
        observedBy: (await actor(process.pid)).identity, observedAt: new Date().toISOString(), procsEmpty: true, populated: false,
        observedProcesses: originals, observedProcessesGone: true };
      return brokerDeath.parse({ ...evidence, evidenceDigest: canonicalDigest(evidence) });
    } catch (error) { if (error instanceof BrokerProcessCleanupFailed) throw error; return hold(error); } finally { await this.closeFile(file); }
  }
}
