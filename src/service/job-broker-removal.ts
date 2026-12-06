import { constants, type Dir } from "node:fs";
import { lstat, open, opendir, readFile, realpath, rmdir, statfs, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { BrokerStateRefused } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import { brokerReadRemovalPlan, brokerReadRemovalPolicy, brokerRemovalDirectory } from "./job-broker-read-removal-contract.ts";
import { publicationReadTerminal, pushReadPermissionTarget, type pushReadTarget } from "./job-publication-readback-contract.ts";
import { brokerWorkspaceLease } from "./job-workspace-contract.ts";
import { brokerGcTerminalAttempt, brokerTarget } from "./job-broker-contract.ts";
import { brokerOriginalRemovalPlan } from "./job-broker-original-removal-contract.ts";
import { brokerOriginalPlanMatchesAttempt, brokerNeverLaunchedAbsence } from "./job-broker-history-contract.ts";
import { brokerWatchAttempt } from "./job-watch-journal-contract.ts";
import { brokerWatchRemovalPlan } from "./job-watch-removal-contract.ts";

const removalPlan = z.union([brokerReadRemovalPlan, brokerOriginalRemovalPlan,brokerWatchRemovalPlan]);
type Plan = z.infer<typeof removalPlan>;
type Pin = z.infer<typeof brokerRemovalDirectory>;
type Directory = { file: FileHandle; pin: Pin; mount: string };
type Subject = { kind: "started"; handle: Plan["handle"] } | { kind: "never_launched"; target: z.infer<typeof pushReadTarget> };
type Path = string | Buffer;
const slots = ["home", "tmp", "output"] as const;
const hold = () => new BrokerStateRefused("broker_recovery_required");
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const fdPath = (file: FileHandle) => { if (file.fd < 0) throw hold(); return `/proc/self/fd/${file.fd}`; };
const childPath = (file: FileHandle, name: string | Buffer): Path => Buffer.isBuffer(name) ? Buffer.concat([Buffer.from(fdPath(file) + "/"), name]) : fdPath(file) + "/" + name;
const pinOf = (info: { dev: bigint; ino: bigint }) => brokerRemovalDirectory.parse({ device: info.dev.toString(), inode: info.ino.toString() });
const same = (left: unknown, right: unknown) => canonicalDigest(left) === canonicalDigest(right);
// Linux O_PATH pins sockets and symlinks without opening their targets or data.
const pathOnly = 0x200000;
export class BrokerRemovalFailure extends BrokerStateRefused {
  readonly session: BrokerRemovalSession;
  constructor(session: BrokerRemovalSession, cause: unknown) { super("broker_recovery_required"); this.session = session; this.cause = cause; }
}
async function mountId(file: FileHandle) {
  const value = await readFile(`/proc/self/fdinfo/${file.fd}`, "utf8"), matches = [...value.matchAll(/^mnt_id:[\t ]+([1-9][0-9]{0,19})$/gm)];
  if (Buffer.byteLength(value) > 8192 || matches.length !== 1) throw hold();
  return matches[0][1];
}
async function protectedPath(path: string) {
  if (await realpath(path) !== path) throw hold();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold();
    if (parent === "/") return;
  }
}

/** Root-only filesystem session. Its caller retains the exact plan durably
 * before remove; only resume may interpret that plan's missing objects. No
 * caller path, PID, removal callback or filesystem recipe crosses the API. */
export class BrokerRemovalSession {
  private readonly handles: FileHandle[] = [];
  private readonly readers = new Set<Dir>();
  private closed = false;
  private used = false;
  private savedPlan: Plan | null = null;
  private root!: Directory;
  private work!: Directory;
  private cgroupRoot!: Directory;
  private cgroup: Directory | null = null;
  private readonly directories = new Map<typeof slots[number], { parent: Directory; child: Directory | null }>();
  private readonly lease: z.infer<typeof brokerWorkspaceLease>;
  private readonly subject: Subject;
  private get handle() { if (this.subject.kind !== "started") throw hold(); return this.subject.handle; }
  private get attemptId() { return this.subject.kind === "started" ? this.subject.handle.attemptId : this.subject.target.probeId; }
  private readonly cgroupPath: string;
  private constructor(input: { lease: z.infer<typeof brokerWorkspaceLease>; subject: Subject; cgroupRoot: string }) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || process.platform !== "linux") throw hold();
    this.lease = input.lease; this.subject = input.subject; this.cgroupPath = z.string().startsWith("/sys/fs/cgroup/").parse(input.cgroupRoot);
  }
  private async directory(path: Path, input: { uid: number; gid: number; expected?: Pin; mount?: string; absent?: boolean }): Promise<Directory | null> {
    let file: FileHandle;
    try { file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch (error) { if (input.absent && missing(error)) return null; throw error; }
    this.handles.push(file);
    const info = await file.stat({ bigint: true }), pin = pinOf(info), mount = await mountId(file);
    if (!info.isDirectory() || info.uid !== BigInt(input.uid) || info.gid !== BigInt(input.gid) || (info.mode & 0o7777n) !== 0o700n ||
      input.expected && !same(pin, input.expected) || input.mount && mount !== input.mount) throw hold();
    return { file, pin, mount };
  }
  private async load(plan?: Plan) {
    const { lease, handle } = this;
    await protectedPath(lease.root); await protectedPath(this.cgroupPath);
    const root = await this.directory(lease.root, { uid: 0, gid: 0, expected: { device: lease.device, inode: lease.rootInode } });
    const cgroupRoot = await this.directory(this.cgroupPath, { uid: 0, gid: 0 });
    if (!root || !cgroupRoot || (await statfs(fdPath(root.file), { bigint: true })).type !== 0xef53n ||
      (await statfs(fdPath(cgroupRoot.file), { bigint: true })).type !== 0x63677270n) throw hold();
    this.root = root; this.cgroupRoot = cgroupRoot;
    const sameBoot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() === handle.supervisor.bootId;
    if (!sameBoot && !plan || plan && sameBoot && !same(cgroupRoot.pin, plan.pins.cgroupRoot)) throw hold();
    const cgroup = await this.directory(childPath(cgroupRoot.file, `crew-attempt-${handle.attemptId}`), {
      uid: 0, gid: 0, expected: { device: cgroupRoot.pin.device, inode: handle.cgroupInode }, mount: cgroupRoot.mount, absent: !!plan });
    if (!sameBoot && cgroup) throw hold();
    this.cgroup = cgroup;
    const expected = (inode: string) => ({ device: lease.device, inode });
    const identity = { uid: lease.credentialUid, gid: lease.credentialGid, mount: root.mount };
    const work = await this.directory(childPath(root.file, "work"), { ...identity, expected: expected(handle.views.workInode) });
    if (!work) throw hold(); this.work = work;
    for (const slot of slots) {
      const parent = await this.directory(childPath(root.file, slot), { ...identity, expected: plan?.pins.parents[slot] });
      if (!parent) throw hold();
      const child = await this.directory(childPath(parent.file, handle.attemptId), { ...identity,
        expected: expected(handle.views[`${slot}Inode`]), absent: !!plan });
      this.directories.set(slot, { parent, child });
    }
  }
  private async prepareResources(processes: BrokerProcesses) {
    const death = await processes.proveDeath(this.handle); await this.load();
    const parents = { home: this.slot("home").parent.pin, tmp: this.slot("tmp").parent.pin, output: this.slot("output").parent.pin };
    const children = { home: this.child("home").pin, tmp: this.child("tmp").pin, output: this.child("output").pin };
    return { lease: this.lease, handle: this.handle, death, pins: { root: this.root.pin, work: this.work.pin, parents, children, cgroupRoot: this.cgroupRoot.pin } };
  }
  static async prepareRead(input: { cgroupRoot: string; processes: BrokerProcesses; lease: unknown; terminal: unknown; authority: z.infer<typeof brokerReadRemovalPlan>["authority"] }) {
    const terminal = publicationReadTerminal.parse(input.terminal), lease = brokerWorkspaceLease.parse(input.lease);
    const handle = terminal.kind === "read" ? terminal.receipt.handle : terminal.kind === "interrupted" && "handle" in terminal.receipt.launch ? terminal.receipt.launch.handle : null;
    if (!handle || handle.views.mode !== "read_only" || canonicalDigest(lease) !== handle.workspaceLeaseDigest) throw hold();
    const session = new BrokerRemovalSession({ lease, cgroupRoot: input.cgroupRoot, subject: { kind: "started", handle } });
    try {
      const resources = await session.prepareResources(input.processes);
      const body = { version: 1, target: pushReadPermissionTarget(terminal.receipt.permission), terminalDigest: canonicalDigest(terminal),
        authority: input.authority, ...resources };
      const plan = brokerReadRemovalPlan.parse({ ...body, evidenceDigest: canonicalDigest(body) }); session.savedPlan = plan;
      return { session, plan: structuredClone(plan) };
    } catch (error) {
      try { await session.close(); } catch (closeError) { throw new BrokerRemovalFailure(session, new AggregateError([error, closeError])); }
      throw error;
    }
  }
  static async prepareWatch(input:{cgroupRoot:string;processes:BrokerProcesses;attempt:unknown;authority:z.infer<typeof brokerWatchRemovalPlan>["authority"]}){
    const attempt=brokerWatchAttempt.parse(input.attempt),phase=attempt.phase,launch=phase.kind==="interrupted"?phase.launch:phase;
    if((phase.kind!=="completed" && phase.kind!=="interrupted") || !("handle" in launch) || attempt.physical!==null)throw hold();
    const session=new BrokerRemovalSession({lease:attempt.intent.lease,cgroupRoot:input.cgroupRoot,subject:{kind:"started",handle:launch.handle}});
    try{
      const resources=await session.prepareResources(input.processes);
      const body={version:1,target:attempt.intent.target,terminalDigest:canonicalDigest({intent:attempt.intent,phase,exit:attempt.exit}),authority:input.authority,...resources};
      const plan=brokerWatchRemovalPlan.parse({...body,evidenceDigest:canonicalDigest(body)});session.savedPlan=plan;
      return {session,plan:structuredClone(plan)};
    }catch(error){
      try{await session.close();}catch(closeError){throw new BrokerRemovalFailure(session,new AggregateError([error,closeError]));}throw error;
    }
  }
  static async prepareOriginal(input: { cgroupRoot: string; processes: BrokerProcesses; lease: unknown; attempt: unknown;
    authority: z.infer<typeof brokerOriginalRemovalPlan>["authority"] }) {
    const attempt = brokerGcTerminalAttempt.parse(input.attempt), lease = brokerWorkspaceLease.parse(input.lease),
      handle = attempt.phase.kind==="uncertain" ? attempt.phase.launch.handle : attempt.phase.handle;
    if (canonicalDigest(lease) !== handle.workspaceLeaseDigest || lease.jobId !== attempt.jobId) throw hold();
    const session = new BrokerRemovalSession({ lease, cgroupRoot: input.cgroupRoot, subject: { kind: "started", handle } });
    try {
      const resources = await session.prepareResources(input.processes);
      const body = { version: 1, target: brokerTarget.strip().parse(attempt), terminalDigest: canonicalDigest(attempt), authority: input.authority, ...resources };
      const plan = brokerOriginalRemovalPlan.parse({ ...body, evidenceDigest: canonicalDigest(body) });
      if (!brokerOriginalPlanMatchesAttempt(attempt, plan)) throw hold();
      session.savedPlan = plan; return { session, plan: structuredClone(plan) };
    } catch (error) {
      try { await session.close(); } catch (closeError) { throw new BrokerRemovalFailure(session, new AggregateError([error, closeError])); }
      throw error;
    }
  }
  static async resume(input: { cgroupRoot: string; plan: unknown }) {
    const plan = removalPlan.parse(input.plan), session = new BrokerRemovalSession({ lease: plan.lease, cgroupRoot: input.cgroupRoot, subject: { kind: "started", handle: plan.handle } });
    try { await session.load(plan); session.savedPlan = plan; return session; }
    catch (error) {
      try { await session.close(); } catch (closeError) { throw new BrokerRemovalFailure(session, new AggregateError([error, closeError])); }
      throw error;
    }
  }
  static async neverLaunched(input: { cgroupRoot: string; lease: unknown; terminal: unknown }) {
    const lease = brokerWorkspaceLease.parse(input.lease), terminal = publicationReadTerminal.parse(input.terminal);
    if (terminal.kind !== "never_launched" || terminal.receipt.permission.workspaceLeaseDigest !== canonicalDigest(lease)) throw hold();
    const target = pushReadPermissionTarget(terminal.receipt.permission);
    if (target.original.jobId !== lease.jobId) throw hold();
    const session = new BrokerRemovalSession({ lease, cgroupRoot: input.cgroupRoot, subject: { kind: "never_launched", target } });
    try {
      await protectedPath(lease.root); await protectedPath(input.cgroupRoot);
      const root = await session.directory(lease.root, { uid: 0, gid: 0, expected: { device: lease.device, inode: lease.rootInode } });
      const cgroupRoot = await session.directory(input.cgroupRoot, { uid: 0, gid: 0 });
      if (!root || !cgroupRoot || (await statfs(fdPath(root.file), { bigint: true })).type !== 0xef53n ||
          (await statfs(fdPath(cgroupRoot.file), { bigint: true })).type !== 0x63677270n) throw hold();
      session.root = root; session.cgroupRoot = cgroupRoot;
      const identity = { uid: lease.credentialUid, gid: lease.credentialGid, mount: root.mount };
      const work = await session.directory(childPath(root.file, "work"), identity); if (!work) throw hold(); session.work = work;
      for (const slot of slots) {
        const parent = await session.directory(childPath(root.file, slot), identity); if (!parent) throw hold();
        session.directories.set(slot, { parent, child: null });
      }
      await session.assertAbsent();
      await session.rootsUnchanged();
      return session;
    } catch (error) {
      try { await session.close(); } catch (closeError) { throw new BrokerRemovalFailure(session, new AggregateError([error, closeError])); }
      throw error;
    }
  }
  async certifyNeverLaunched(input: unknown) {
    const terminal = publicationReadTerminal.parse(input);
    if (this.closed || this.subject.kind !== "never_launched" || terminal.kind !== "never_launched" ||
        !same(pushReadPermissionTarget(terminal.receipt.permission), this.subject.target)) throw hold();
    await this.assertAbsent(); await this.rootsUnchanged();
    const body = { version: 1, target: this.subject.target, terminalDigest: canonicalDigest(terminal), lease: this.lease,
      bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(), observedAt: new Date().toISOString(),
      pins: { root: this.root.pin, work: this.work.pin,
        parents: { home: this.slot("home").parent.pin, tmp: this.slot("tmp").parent.pin, output: this.slot("output").parent.pin }, cgroupRoot: this.cgroupRoot.pin },
      absent: { scope: true, home: true, tmp: true, output: true } };
    return brokerNeverLaunchedAbsence.parse({ ...body, evidenceDigest: canonicalDigest(body) });
  }
  static async resumeNeverLaunched(input: { cgroupRoot: string; terminal: unknown; proof: unknown }) {
    const proof = brokerNeverLaunchedAbsence.parse(input.proof), terminal = publicationReadTerminal.parse(input.terminal);
    if (terminal.kind !== "never_launched" || proof.terminalDigest !== canonicalDigest(terminal) ||
        !same(proof.target, pushReadPermissionTarget(terminal.receipt.permission))) throw hold();
    const session = await this.neverLaunched({ cgroupRoot: input.cgroupRoot, lease: proof.lease, terminal });
    try {
      const current = await session.certifyNeverLaunched(terminal);
      if (!same(current.pins.root, proof.pins.root) || !same(current.pins.work, proof.pins.work) || !same(current.pins.parents, proof.pins.parents) ||
          current.bootId === proof.bootId && !same(current.pins.cgroupRoot, proof.pins.cgroupRoot)) throw hold();
      return session;
    } catch (error) {
      try { await session.close(); } catch (closeError) { throw new BrokerRemovalFailure(session, new AggregateError([error, closeError])); }
      throw error;
    }
  }
  private slot(name: typeof slots[number]) {
    const value = this.directories.get(name); if (!value) throw hold(); return value;
  }
  private child(name: typeof slots[number]) {
    const child = this.slot(name).child; if (!child) throw hold(); return child;
  }
  private async named(parent: Directory, name: string | Buffer, expected: Pin) {
    const file = await open(childPath(parent.file, name), pathOnly | constants.O_NOFOLLOW);
    this.handles.push(file);
    try { if (!same(pinOf(await file.stat({ bigint: true })), expected) || await mountId(file) !== parent.mount) throw hold(); }
    finally { await this.release(file); }
  }
  private async rootsUnchanged() {
    for (const [path, directory] of [[this.lease.root, this.root], [this.cgroupPath, this.cgroupRoot]] satisfies Array<[string, Directory]>) {
      const file = await open(path, pathOnly | constants.O_NOFOLLOW);
      this.handles.push(file);
      try { if (!same(pinOf(await file.stat({ bigint: true })), directory.pin) || await mountId(file) !== directory.mount) throw hold(); }
      finally { await this.release(file); }
    }
    await this.named(this.root, "work", this.work.pin);
    for (const slot of slots) await this.named(this.root, slot, this.slot(slot).parent.pin);
  }
  private async contents(directory: Directory, depth: number, budget: { entries: number }) {
    if (depth > brokerReadRemovalPolicy.maximumDepth) throw hold();
    const reader = await opendir(fdPath(directory.file), { encoding: "latin1", bufferSize: brokerReadRemovalPolicy.directoryBufferEntries });
    this.readers.add(reader);
    try {
      for (;;) {
        const entry = await reader.read(); if (!entry) break;
        if (++budget.entries > brokerReadRemovalPolicy.maximumEntries) throw hold();
        // Latin-1 preserves every filename byte without replacement decoding.
        const name = Buffer.from(entry.name, "latin1");
        if (!name.length || name.includes(0) || name.includes(47) || name.equals(Buffer.from(".")) || name.equals(Buffer.from(".."))) throw hold();
        const path = childPath(directory.file, name), file = await open(path, pathOnly | constants.O_NOFOLLOW);
        this.handles.push(file);
        try {
          const info = await file.stat({ bigint: true });
          if (info.dev.toString() !== this.lease.device || await mountId(file) !== this.root.mount) throw hold();
          const pin = pinOf(info);
          if (info.isDirectory()) {
            const child = await this.directory(path, { uid: this.lease.credentialUid, gid: this.lease.credentialGid, expected: pin, mount: this.root.mount });
            if (!child) throw hold();
            try { await this.contents(child, depth + 1, budget); await this.named(directory, name, pin); await rmdir(path); }
            finally { await this.release(child.file); }
          } else {
            if (!info.isFile() && !info.isSymbolicLink() && !info.isSocket()) throw hold();
            await this.named(directory, name, pin); await unlink(path);
          }
        } finally { await this.release(file); }
      }
      await directory.file.sync();
    } finally { await this.releaseReader(reader); }
  }
  async remove(input: { plan: unknown; processes: BrokerProcesses }) {
    if (this.closed || this.used) throw hold(); this.used = true;
    const plan = removalPlan.parse(input.plan);
    if (!this.savedPlan || !same(plan, this.savedPlan)) throw hold();
    await this.rootsUnchanged();
    const budget = { entries: 0 };
    for (const slot of slots) {
      const { parent, child } = this.slot(slot); if (!child) continue;
      if (!same(parent.pin, plan.pins.parents[slot]) || !same(child.pin, plan.pins.children[slot])) throw hold();
      await this.contents(child, 0, budget); await this.named(parent, this.handle.attemptId, child.pin);
      await rmdir(childPath(parent.file, this.handle.attemptId)); await parent.file.sync();
    }
    if (this.cgroup) {
      await input.processes.proveDeath(this.handle);
      await this.named(this.cgroupRoot, `crew-attempt-${this.handle.attemptId}`, this.cgroup.pin);
      await rmdir(childPath(this.cgroupRoot.file, `crew-attempt-${this.handle.attemptId}`));
    }
    await this.assertAbsent();
  }
  async assertAbsent() {
    await this.rootsUnchanged();
    for (const slot of slots) {
      try { await lstat(childPath(this.slot(slot).parent.file, this.attemptId)); }
      catch (error) { if (missing(error)) continue; throw error; }
      throw hold();
    }
    try { await lstat(childPath(this.cgroupRoot.file, `crew-attempt-${this.attemptId}`)); }
    catch (error) { if (missing(error)) return; throw error; }
    throw hold();
  }
  async close() {
    this.closed = true;
    const readers = await Promise.allSettled([...this.readers].map(reader => this.releaseReader(reader)));
    const files = [...this.handles].reverse(), results = await Promise.allSettled(files.map(file => file.close()));
    this.handles.length = 0;
    for (const file of files) if (file.fd >= 0) this.handles.push(file);
    if ([...readers, ...results].some(result => result.status === "rejected")) throw hold();
  }
  private async release(file: FileHandle) {
    await file.close(); const index = this.handles.indexOf(file); if (index >= 0) this.handles.splice(index, 1);
  }
  private async releaseReader(reader: Dir) {
    try { await reader.close(); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ERR_DIR_CLOSED")) throw error; }
    this.readers.delete(reader);
  }
}
