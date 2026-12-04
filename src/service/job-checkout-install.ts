import { constants } from "node:fs";
import { open, realpath, lstat, rename, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { checkoutDirectoryIdentity, checkoutInstallation, checkoutInstallationReceipt, checkoutStageName } from "./job-checkout-contract.ts";
import { workspaceLease } from "./job-workspace-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/), absolute = z.string().refine(isAbsolute);
const configuration = z.strictObject({ installationId: z.uuid(), runtimePolicyDigest: digest, directory: absolute, poolPath: absolute,
  poolUuid: z.uuid(), allocatorPolicyDigest: digest, device: z.string().regex(/^[1-9][0-9]{0,19}$/),
  executionUid: z.int().min(1000).max(60000), executionGid: z.int().min(1000).max(60000),
  writableUid: z.int().min(1000).max(4294967294), writableGid: z.int().min(1000).max(4294967294) });
const intent = z.strictObject({ version: z.literal(1), installationId: z.uuid(), runtimePolicyDigest: digest, plan: checkoutInstallation });
type Plan = z.infer<typeof checkoutInstallation>;
type Lease = z.infer<typeof workspaceLease>;
type Observation = { kind: "not_prepared" } | { kind: "prepared" } | { kind: "installed"; receipt: z.infer<typeof checkoutInstallationReceipt> };
const brand = Symbol("checkoutInstallationPermit");
export type CheckoutInstallationPermit = Readonly<{ [brand]: true }>;
export class CheckoutInstallationRefused extends Error {
  readonly code: "checkout_installation_unproven" | "checkout_workspace_not_empty";
  constructor(code: CheckoutInstallationRefused["code"] = "checkout_installation_unproven") { super(code); this.name = "CheckoutInstallationRefused"; this.code = code; }
}
const hold = () => new CheckoutInstallationRefused();
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const at = (file: FileHandle, name: string) => `/proc/self/fd/${file.fd}/${name}`;

/** A filesystem primitive beneath the runtime's generation lock and complete
 * writer-death check. An existing intent is observation, never a fresh permit.
 * The caller owns admission and joins this IO before returning Stop/quiescence. */
export class CheckoutInstallation {
  private readonly config: z.infer<typeof configuration>;
  private readonly permits = new WeakMap<CheckoutInstallationPermit, { lease: Lease; plan: Plan }>();
  constructor(input: unknown) {
    this.config = configuration.parse(input);
    if (process.getuid?.() !== this.config.executionUid || process.geteuid?.() !== this.config.executionUid || process.getgid?.() !== this.config.executionGid) throw hold();
  }
  private record(plan: Plan) { return intent.parse({ version: 1, installationId: this.config.installationId, runtimePolicyDigest: this.config.runtimePolicyDigest, plan }); }
  private async roots(lease: Lease, plan: Plan) {
    const { config } = this, handles: FileHandle[] = [];
    try {
      if (lease.jobId !== plan.target.jobId || lease.root !== join(config.poolPath, lease.jobId) || lease.poolUuid !== config.poolUuid || lease.device !== config.device ||
          lease.policyDigest !== config.allocatorPolicyDigest || canonicalDigest(lease) !== plan.stage.leaseDigest || plan.stage.device !== config.device ||
          await realpath(lease.root) !== lease.root || await realpath(config.directory) !== config.directory) throw hold();
      const journal = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(journal);
      const workspace = await open(lease.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(workspace);
      for (const file of handles) { const metadata = await file.stat(); if (metadata.uid !== config.executionUid || metadata.gid !== config.executionGid || (metadata.mode & 0o7777) !== 0o700) throw hold(); }
      const metadata = await workspace.stat({ bigint: true }); if (metadata.dev.toString() !== config.device ||
        canonicalDigest({ inode: metadata.ino.toString(), birthtimeNs: metadata.birthtimeNs.toString() }) !== canonicalDigest(plan.stage.root)) throw hold();
      return { journal, workspace, close: async () => { const results = await Promise.allSettled(handles.map(file => file.close())); if (results.some(result => result.status === "rejected")) throw hold(); } };
    } catch (error) { const closed = await Promise.allSettled(handles.map(file => file.close())); if (closed.some(result => result.status === "rejected")) throw hold(); throw error; }
  }
  private async namedDirectory(root: FileHandle, name: string) {
    let metadata;
    try { metadata = await lstat(at(root, name), { bigint: true }); } catch (error) { if (absent(error)) return null; throw error; }
    if (!metadata.isDirectory() || metadata.uid !== BigInt(this.config.writableUid) || metadata.gid !== BigInt(this.config.writableGid) ||
        (metadata.mode & 0o7777n) !== 0o700n || metadata.dev.toString() !== this.config.device) throw hold();
    return checkoutDirectoryIdentity.parse({ inode: metadata.ino.toString(), birthtimeNs: metadata.birthtimeNs.toString() });
  }
  private async read(journal: FileHandle, plan: Plan) {
    let file;
    try { file = await open(at(journal, `checkout-${plan.target.attemptId}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (absent(error)) return null; throw error; }
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== BigInt(this.config.executionUid) || before.gid !== BigInt(this.config.executionGid) || before.nlink !== 1n ||
          (before.mode & 0o7777n) !== 0o400n || before.size < 1n || before.size > 65536n) throw hold();
      const bytes = Buffer.alloc(Number(before.size) + 1); let count = 0;
      while (count < bytes.length) { const next = await file.read(bytes, count, bytes.length - count, null); if (!next.bytesRead) break; count += next.bytesRead; }
      const value = intent.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count))));
      const after = await file.stat({ bigint: true });
      if (count !== Number(before.size) || after.size !== before.size || after.nlink !== 1n || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
          canonicalDigest(value) !== canonicalDigest(this.record(plan)) || !bytes.subarray(0, count).equals(Buffer.from(canonical(value)))) throw hold();
      return value;
    } finally { await file.close(); }
  }
  private async observe(journal: FileHandle, workspace: FileHandle, plan: Plan): Promise<Observation> {
    if (!await this.read(journal, plan)) return { kind: "not_prepared" };
    const installed = await this.namedDirectory(workspace, "workspace"), staged = await this.namedDirectory(workspace, checkoutStageName(plan.target.attemptId));
    if (canonicalDigest(installed) === canonicalDigest(plan.stage.staged) && staged === null) {
      await workspace.sync();
      return { kind: "installed", receipt: checkoutInstallationReceipt.parse({ version: 1, installationId: this.config.installationId,
        runtimePolicyDigest: this.config.runtimePolicyDigest, plan, workspaceIdentity: installed }) };
    }
    if (canonicalDigest(installed) === canonicalDigest(plan.stage.workspace) && canonicalDigest(staged) === canonicalDigest(plan.stage.staged)) return { kind: "prepared" };
    throw hold();
  }
  async inspect(leaseInput: unknown, planInput: unknown): Promise<Observation> {
    const lease = workspaceLease.parse(leaseInput), plan = checkoutInstallation.parse(planInput), roots = await this.roots(lease, plan);
    try { return await this.observe(roots.journal, roots.workspace, plan); } finally { await roots.close(); }
  }
  async prepare(leaseInput: unknown, planInput: unknown, signal: AbortSignal) {
    const lease = workspaceLease.parse(leaseInput), plan = checkoutInstallation.parse(planInput); signal.throwIfAborted();
    const roots = await this.roots(lease, plan);
    try {
      const observation = await this.observe(roots.journal, roots.workspace, plan);
      if (observation.kind !== "not_prepared") return { kind: "retained", observation } as const;
      if (canonicalDigest(await this.namedDirectory(roots.workspace, "workspace")) !== canonicalDigest(plan.stage.workspace) ||
          canonicalDigest(await this.namedDirectory(roots.workspace, checkoutStageName(plan.target.attemptId))) !== canonicalDigest(plan.stage.staged)) throw hold();
      signal.throwIfAborted();
      const file = await open(at(roots.journal, `checkout-${plan.target.attemptId}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await file.writeFile(canonical(this.record(plan))); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
      await roots.journal.sync(); signal.throwIfAborted();
      const permit: CheckoutInstallationPermit = Object.freeze({ [brand]: true }); this.permits.set(permit, { lease, plan });
      return { kind: "fresh", permit } as const;
    } finally { await roots.close(); }
  }
  async apply(permit: CheckoutInstallationPermit, signal: AbortSignal) {
    const saved = this.permits.get(permit); if (!saved) throw hold(); this.permits.delete(permit); signal.throwIfAborted();
    const { lease, plan } = saved, roots = await this.roots(lease, plan);
    try {
      if ((await this.observe(roots.journal, roots.workspace, plan)).kind !== "prepared") throw hold(); signal.throwIfAborted();
      try { await rename(at(roots.workspace, checkoutStageName(plan.target.attemptId)), at(roots.workspace, "workspace")); }
      catch (error) {
        if (error instanceof Error && "code" in error && ["ENOTEMPTY", "EEXIST"].includes(String(error.code))) throw new CheckoutInstallationRefused("checkout_workspace_not_empty");
        throw error;
      }
      await roots.workspace.sync(); const observed = await this.observe(roots.journal, roots.workspace, plan);
      if (observed.kind !== "installed") throw hold(); return observed.receipt;
    } finally { await roots.close(); }
  }
}
