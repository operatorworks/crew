import { constants } from "node:fs";
import { lstat, open, readFile, readdir, realpath, statfs, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerActor, brokerDeath, brokerHandle, brokerScope } from "./job-broker-contract.ts";
import { brokerLaunchReceipt, brokerResourcePolicy } from "./job-broker-launch-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase()), inode = brokerHandle.shape.cgroupInode;
const configuration = z.strictObject({ cgroupRoot: z.string().startsWith("/sys/fs/cgroup/"), credentialUid: brokerHandle.shape.credentialUid });
const scopeIdentity = z.strictObject({ attemptId: uuid, cgroupInode: inode });
const inventoryEntry = scopeIdentity.extend({ populated: z.boolean(), pids: z.array(brokerActor.shape.pid).max(65536) });
const pidList = z.string().refine(value => value === "" || /^(?:[1-9][0-9]*\n)+$/.test(value))
  .transform(value => value === "" ? [] : value.trimEnd().split("\n").map(value => brokerActor.shape.pid.parse(Number(value))));
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
export class BrokerProcessRefused extends Error {
  constructor(cause?: unknown) { super("broker_process_unproven", { cause }); this.name = "BrokerProcessRefused"; }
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

/** Root-only observation of deterministic native scopes. No PID or process
 * group exit substitutes for an empty, unpopulated retained cgroup. */
export class BrokerProcesses {
  private readonly config: z.infer<typeof configuration>;
  private readonly root: FileHandle;
  private readonly path: string;
  private constructor(config: z.infer<typeof configuration>, root: FileHandle) {
    this.config = config; this.root = root; this.path = `/proc/self/fd/${root.fd}`;
  }
  static async open(input: unknown) {
    const config = configuration.parse(input);
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    const root = await open(config.cgroupRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const processes = new BrokerProcesses(config, root);
    try { await processes.verify(); return processes; } catch { await root.close(); return hold(); }
  }
  async close() { await this.root.close(); }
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
    } catch { await file.close(); return hold(); }
  }
  private async members(scope: FileHandle) {
    const path = `/proc/self/fd/${scope.fd}`;
    const pids = pidList.parse(await readFile(join(path, "cgroup.procs"), "utf8"));
    const events = await readFile(join(path, "cgroup.events"), "utf8");
    const populated = /^populated ([01])$/m.exec(events);
    if (!populated) return hold();
    return { pids, populated: populated[1] === "1" };
  }
  async inventory() {
    await this.verify();
    const inventory: z.infer<typeof inventoryEntry>[] = [];
    for (const name of await readdir(this.path)) {
      if (!name.startsWith("crew-attempt-")) {
        // Kernel control files are allowed; any other child scope is an orphan.
        if ((await lstat(join(this.path, name))).isDirectory()) return hold();
        continue;
      }
      const attemptId = uuid.parse(name.slice("crew-attempt-".length));
      if (name !== `crew-attempt-${attemptId}`) return hold();
      const metadata = await lstat(join(this.path, name), { bigint: true });
      const identity = scopeIdentity.parse({ attemptId, cgroupInode: metadata.ino.toString() }), file = await this.scope(identity);
      try { inventory.push(inventoryEntry.parse({ ...identity, ...await this.members(file) })); } finally { await file.close(); }
    }
    return inventory.sort((a, b) => a.attemptId.localeCompare(b.attemptId));
  }
  async observeReady(input: unknown) {
    const ready = brokerLaunchReceipt.parse(input), file = await this.scope({ attemptId: ready.attemptId, cgroupInode: ready.cgroupInode });
    try {
      const policy = brokerResourcePolicy;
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
      if (worker.parentPid !== ready.pid || !/^NSpid:\s+\d+\s+1$/m.test(await readFile(`/proc/${ready.childPid}/status`, "utf8"))) return hold();
      const members = await this.members(file);
      if (!members.populated || !members.pids.includes(ready.pid) || !members.pids.includes(ready.childPid)) return hold();
      const handle = brokerHandle.parse({ version: 1, resourcePolicyDigest: canonicalDigest(brokerResourcePolicy), attemptId: ready.attemptId, nonce: ready.nonce, cgroupInode: ready.cgroupInode,
        credentialUid: this.config.credentialUid, supervisor: supervisor.identity, worker: worker.identity });
      if (canonicalDigest((await actor(ready.pid)).identity) !== canonicalDigest(handle.supervisor) ||
        canonicalDigest((await actor(ready.childPid)).identity) !== canonicalDigest(handle.worker)) return hold();
      return handle;
    } catch { return hold(); } finally { await file.close(); }
  }
  async discoverScope(input: unknown) {
    const value = scopeIdentity.parse(input), file = await this.scope(value);
    try { return brokerScope.parse({ ...value, bootId: (await actor(process.pid)).identity.bootId, credentialUid: this.config.credentialUid }); }
    finally { await file.close(); }
  }
  async proveDeath(input: unknown) { return this.death(input, false); }
  async terminate(input: unknown) { return this.death(input, true); }
  /** A crash can lose Ready before its durable handle. Discover and kill that
   * retained deterministic scope, preserving an unknown operation outcome. */
  async terminateDiscovered(input: unknown) { return this.settle(brokerScope.parse(input), null, true); }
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
          try { originals.push((await actor(pid)).identity); } catch (error) { if (!missing(error)) throw error; }
        }
      }
      if (kill) {
        const control = await open(`/proc/self/fd/${file.fd}/cgroup.kill`, constants.O_WRONLY | constants.O_NOFOLLOW);
        try { await control.writeFile("1"); } finally { await control.close(); }
      }
      const deadline = Date.now() + (kill ? 10000 : 0);
      for (;;) {
        const before = await this.members(file);
        const gone = await Promise.all(originals.map(async original => {
          try { return canonicalDigest((await actor(original.pid)).identity) !== canonicalDigest(original); }
          catch (error) { if (missing(error)) return true; throw error; }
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
    } catch (error) { return hold(error); } finally { await file.close(); }
  }
}
