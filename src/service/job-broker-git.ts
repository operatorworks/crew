import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, realpath, readdir, rm, unlink, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { GitSourceBatch, gitSourceTree, gitSourceTreeRequest, gitSourceTreeReceipt, gitSourceTreeReceiptFor, parseGitSourceListing } from "./job-git-source-tree.ts";
import { collectGitConfiguration, gitConfiguration, gitConfigurationReceipt, gitConfigurationReceiptFor, verifyGitConfiguration } from "./job-git-configuration.ts";
import { candidateManifest } from "./job-candidate-contract.ts";
import { candidateEntry, prepareCandidateTree } from "./job-candidate-tree.ts";
import { encodeGitCommit, gitCommitPlan, gitObjectFormat, gitObjectId } from "./job-git-objects.ts";
import { gitBundleHeader, gitBundleReceipt, gitBundleRef, gitBundleRequest } from "./job-git-bundle-contract.ts";
import { gitBranchFetchRequest, gitFetchPlan, gitFetchRef, gitNetworkCredentials, gitNetworkPolicy, gitPushConfiguration, gitPushPlan, gitPushRef } from "./job-git-network.ts";

const execute = promisify(execFile), maximumMetadataBytes = 32 * 1024 * 1024;
const configuration = z.strictObject({ directory: z.string().refine(value => isAbsolute(value) && value !== "/" && !value.includes("\0")),
  format: gitObjectFormat, maxBytes: z.int().min(1048576).max(5 * 1024 ** 3) });
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
export class BrokerGitRefused extends Error {
  readonly code: "broker_git_conflict" | "broker_git_capacity" | "broker_git_failed";
  constructor(code: BrokerGitRefused["code"]) { super(code); this.name = "BrokerGitRefused"; this.code = code; }
}
const conflict = () => new BrokerGitRefused("broker_git_conflict");
const failed = () => new BrokerGitRefused("broker_git_failed");

function policy(format: z.infer<typeof gitObjectFormat>) {
  return Buffer.from(`[core]\n\trepositoryformatversion = ${format === "sha1" ? "0" : "1"}\n\tbare = true\n\tfilemode = true\n\tsharedRepository = 0600\n\tlogallrefupdates = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n\tuntrackedCache = false\n\tattributesFile = /dev/null\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n[protocol]\n\tallow = never\n${format === "sha256" ? "[extensions]\n\tobjectformat = sha256\n" : ""}`);
}

/** Independent Git storage and fixed credentialed recipes. The caller owns
 * job authorization, serialized scope and selected credentials after the
 * durable gate. No container .git data or arbitrary command is accepted. */
export class BrokerGitRepository {
  readonly config: Readonly<z.infer<typeof configuration>>;
  private readonly root: FileHandle;
  private readonly expectedConfig: Buffer;
  private constructor(config: z.infer<typeof configuration>,root: FileHandle) {
    this.config = config; this.root = root; this.expectedConfig = policy(config.format);
  }
  static create(input: unknown) { return this.acquire(input,"create"); }
  static open(input: unknown) { return this.acquire(input,"read"); }
  private static async acquire(input: unknown,mode: "create" | "read") {
    const config = configuration.parse(input), uid = process.getuid?.();
    if (uid === undefined || uid < 1000 || process.geteuid?.() !== uid) throw conflict();
    let fresh = false;
    if (mode === "create") {
      try { await mkdir(config.directory,{ mode: 0o700 }); fresh = true; }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
    }
    const root = await open(config.directory,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const metadata = await root.stat();
      if (metadata.uid !== uid || (metadata.mode & 0o7777) !== 0o700 || await realpath(config.directory) !== config.directory) throw conflict();
      const store = new BrokerGitRepository(config,root);
      if (fresh) {
        await mkdir(join(config.directory,"crew-home"),{ mode: 0o700 });
        await store.command(["init","--bare","--shared=0600","--template=","--initial-branch=crew-unborn",`--object-format=${config.format}`,config.directory],false);
        const file = await open(join(config.directory,"config"),constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
        try { await file.chmod(0o600); await file.writeFile(store.expectedConfig); await file.sync(); } finally { await file.close(); }
        await root.sync();
      }
      await store.verify();
      const actual = (await store.command(["rev-parse","--show-object-format"])).toString("ascii").trim();
      if (actual !== config.format) throw conflict();
      return store;
    } catch (error) { await root.close(); throw error; }
  }
  close() { return this.root.close(); }
  private environment() {
    const home = join(this.config.directory,"crew-home");
    return { PATH: "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: home, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TZ: "UTC",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_COUNT: "0",
      GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "/bin/cat", GIT_EDITOR: "/bin/false", GIT_SEQUENCE_EDITOR: "/bin/false" };
  }
  private async verify() {
    const path = this.config.directory, metadata = await lstat(path), pinned = await this.root.stat();
    if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o7777) !== 0o700 || metadata.dev !== pinned.dev || metadata.ino !== pinned.ino) throw conflict();
    const file = await open(join(path,"config"),constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size !== this.expectedConfig.length ||
          !(await file.readFile()).equals(this.expectedConfig)) throw conflict();
    } finally { await file.close(); }
    const head = await open(join(path,"HEAD"),constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await head.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o022) || metadata.size > 1024 ||
          await head.readFile("utf8") !== "ref: refs/heads/crew-unborn\n") throw conflict();
    } finally { await head.close(); }
    for (const relative of ["objects","objects/info","objects/pack","refs","refs/heads","refs/tags","refs/crew","refs/crew/export","refs/crew/fetch","refs/crew/commits","info"]) {
      let directory;
      try { directory = await lstat(join(path,relative)); }
      catch (error) { if (absent(error) && relative !== "objects" && relative !== "refs") continue; throw error; }
      if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.dev !== pinned.dev || (directory.mode & 0o022)) throw conflict();
    }
    for (const name of await readdir(join(path,"objects"))) {
      if (name === "info" || name === "pack") continue;
      const directory = await lstat(join(path,"objects",name));
      if (!/^[a-f0-9]{2}$/.test(name) || !directory.isDirectory() || directory.uid !== process.getuid?.() || directory.dev !== pinned.dev || (directory.mode & 0o022)) throw conflict();
    }
    for (const name of await readdir(join(path,"objects/pack"))) {
      const file = await lstat(join(path,"objects/pack",name));
      if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || file.dev !== pinned.dev || (file.mode & 0o022)) throw conflict();
    }
    for (const relative of ["commondir","gitdir","shallow","packed-refs","info/grafts","objects/info/alternates","objects/info/http-alternates","refs/replace"]) {
      try { await lstat(join(path,relative)); throw conflict(); } catch (error) { if (!absent(error)) throw error; }
    }
    const home = await lstat(join(path,"crew-home"));
    if (!home.isDirectory() || home.uid !== process.getuid?.() || (home.mode & 0o7777) !== 0o700 || (await readdir(join(path,"crew-home"))).length) throw conflict();
  }
  private arguments(args: string[]) {
    return ["--no-pager","--no-replace-objects",`--git-dir=${this.config.directory}`,"-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
      "-c","core.commitGraph=false","-c","core.multiPackIndex=false",...args];
  }
  private async command(args: string[],verify = true,environment: NodeJS.ProcessEnv = {}) {
    if (verify) await this.verify();
    try { return (await execute("/usr/bin/git",this.arguments(args),{ env: { ...this.environment(), ...environment }, encoding: "buffer", maxBuffer: maximumMetadataBytes, timeout: 30000, killSignal: "SIGKILL" })).stdout; }
    catch { throw failed(); }
  }
  private requireFormat(id: z.infer<typeof gitObjectId>) { if (id.format !== this.config.format) throw conflict(); }
  private async verifyObjectLocation(id: z.infer<typeof gitObjectId>) {
    this.requireFormat(id);
    let file;
    try { file = await lstat(join(this.config.directory,"objects",id.hex.slice(0,2),id.hex.slice(2))); }
    catch (error) { if (absent(error)) return; throw error; }
    if (!file.isFile() || file.uid !== process.getuid?.() || file.nlink !== 1 || file.dev !== (await this.root.stat()).dev || (file.mode & 0o022)) throw conflict();
  }
  private async importObject(input: { kind: "blob" | "tree" | "commit"; object: z.infer<typeof gitObjectId>; bytes: number;
    digest: string; source: AsyncIterable<Uint8Array> }) {
    this.requireFormat(input.object);
    if (input.bytes > this.config.maxBytes) throw new BrokerGitRefused("broker_git_capacity");
    await this.verify();
    const temporary = join(this.config.directory,`.crew-object-${randomUUID()}`);
    try {
      const file = await open(temporary,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600);
      const content = createHash("sha256"), git = createHash(input.object.format).update(`${input.kind} ${input.bytes}\0`); let bytes = 0;
      try {
        for await (const chunk of input.source) {
          bytes += chunk.byteLength; if (bytes > input.bytes) throw conflict();
          content.update(chunk); git.update(chunk); await file.writeFile(chunk);
        }
        if (bytes !== input.bytes || content.digest("hex") !== input.digest || git.digest("hex") !== input.object.hex) throw conflict();
        await file.sync();
      } finally { await file.close(); }
      await this.verifyObjectLocation(input.object);
      const oid = (await this.command(["hash-object","--no-filters","-t",input.kind,"-w","--",temporary])).toString("ascii").trim();
      if (oid !== input.object.hex) throw conflict();
      await this.syncObject(input.object);
      await this.verifyStored(input);
      return input.object;
    } finally { await unlink(temporary).catch(error => { if (!absent(error)) throw error; }); }
  }
  private async syncObject(id: z.infer<typeof gitObjectId>) {
    const objects = join(this.config.directory,"objects"), prefix = join(objects,id.hex.slice(0,2));
    const sync = async (path: string,directory = false) => {
      const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
      try { await file.sync(); } finally { await file.close(); }
    };
    try { await sync(join(prefix,id.hex.slice(2))); await sync(prefix,true); }
    catch (error) {
      if (!absent(error)) throw error;
      // Git may reuse an object already in a fetched pack. Keep its bytes and
      // index durable too; a receipt must survive more than a worker exit.
      for (const name of await readdir(join(objects,"pack"))) await sync(join(objects,"pack",name));
      await sync(join(objects,"pack"),true);
    }
    await sync(objects,true);
  }
  private async verifyStored(input: { kind: "blob" | "tree" | "commit"; object: z.infer<typeof gitObjectId>; bytes: number; digest: string }) {
    await this.verify();
    await this.verifyObjectLocation(input.object);
    const child = spawn("/usr/bin/git",this.arguments(["cat-file",input.kind,input.object.hex]),{ env: this.environment(), stdio: ["ignore","pipe","pipe"] });
    const closed = once(child,"close").then(([code]) => ({ kind: "closed", code }) satisfies { kind: "closed"; code: unknown },
      () => ({ kind: "failed" }) satisfies { kind: "failed" });
    const content = createHash("sha256"); let bytes = 0;
    child.stderr.resume();
    try {
      for await (const chunk of child.stdout) {
        if (!Buffer.isBuffer(chunk)) throw failed(); bytes += chunk.length; if (bytes > input.bytes) throw conflict(); content.update(chunk);
      }
      const status = await closed; if (status.kind !== "closed" || status.code !== 0) throw failed();
      if (bytes !== input.bytes || content.digest("hex") !== input.digest) throw conflict();
    } catch (error) { child.kill("SIGKILL"); await closed; throw error; }
  }
  async sourceTree(input: unknown) {
    const commit = gitObjectId.parse(input); this.requireFormat(commit); await this.verify();
    if (!(await this.command(["cat-file", "-t", commit.hex])).equals(Buffer.from("commit\n"))) throw conflict();
    const tree = gitObjectId.parse({ format: commit.format, hex: (await this.command(["rev-parse", "--verify", `${commit.hex}^{tree}`])).toString("ascii").trim() });
    const listing = parseGitSourceListing(await this.command(["ls-tree", "-rz", "--full-tree", commit.hex]), commit.format);
    const child = spawn("/usr/bin/git", this.arguments(["cat-file", "--batch"]), { env: this.environment(), stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close").then(([code]) => code, () => null);
    child.stderr.resume(); child.stdin.on("error", () => {});
    const reader = new GitSourceBatch(child.stdout), entries: Array<z.infer<typeof candidateEntry>> = [];
    let bytes = 0;
    try {
      for (const entry of listing) {
        await this.verifyObjectLocation(entry.object);
        await new Promise<void>((resolve, reject) => child.stdin.write(entry.object.hex + "\n", error => error ? reject(error) : resolve()));
        const observed = await reader.blob(entry, this.config.maxBytes - bytes); bytes += observed.bytes; entries.push(observed);
      }
      child.stdin.end(); await reader.end(); if (await closed !== 0) throw failed();
      const normalized = prepareCandidateTree({ format: commit.format, entries });
      if (canonicalDigest(normalized.gitTree) !== canonicalDigest(tree)) throw conflict();
      return gitSourceTree.parse({ version: 1, commit, gitTree: tree, treeDigest: normalized.treeDigest, entries: normalized.entries, bytes });
    } catch (error) {
      child.stdin.destroy(); child.stdout.destroy(); child.kill("SIGKILL"); await closed; throw error;
    }
  }
  async retainSourceTree(input: unknown) {
    const request = gitSourceTreeRequest.parse(input), source = await this.sourceTree(request.commit);
    const receipt = gitSourceTreeReceiptFor({ sourceId: request.sourceId, source }), bytes = Buffer.from(canonical(source));
    const path = `/proc/self/fd/${this.root.fd}/crew-source-${request.sourceId}.json`;
    let file: FileHandle;
    try { file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      await this.inspectSourceTree(receipt); return receipt;
    }
    try { await file.writeFile(bytes); await file.chmod(0o444); await file.sync(); } finally { await file.close(); }
    await this.root.sync(); await this.inspectSourceTree(receipt); return receipt;
  }
  async inspectSourceTree(input: unknown) {
    const receipt = gitSourceTreeReceipt.parse(input); this.requireFormat(receipt.commit); await this.verify();
    const file = await open(`/proc/self/fd/${this.root.fd}/crew-source-${receipt.sourceId}.json`, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== (await this.root.stat({ bigint: true })).uid || before.nlink !== 1n ||
          before.dev !== (await this.root.stat({ bigint: true })).dev || (before.mode & 0o7777n) !== 0o444n || before.size !== BigInt(receipt.metadataBytes)) throw conflict();
      const buffer = Buffer.alloc(receipt.metadataBytes + 1); let length = 0;
      while (length < buffer.length) {
        const read = await file.read(buffer, length, buffer.length - length, length); if (!read.bytesRead) break; length += read.bytesRead;
      }
      if (length !== receipt.metadataBytes) throw conflict();
      const bytes = buffer.subarray(0, length), source = gitSourceTree.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      const after = await file.stat({ bigint: true });
      if (before.ino !== after.ino || before.dev !== after.dev || before.mode !== after.mode || before.size !== after.size ||
          before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
          !bytes.equals(Buffer.from(canonical(source))) || canonicalDigest(gitSourceTreeReceiptFor({ sourceId: receipt.sourceId, source })) !== canonicalDigest(receipt)) throw conflict();
      return source;
    } finally { await file.close(); }
  }
  async retainConfiguration(input: unknown) {
    const sourceReceipt = gitSourceTreeReceipt.parse(input), source = await this.inspectSourceTree(sourceReceipt);
    const child = spawn("/usr/bin/git",this.arguments(["cat-file","--batch"]),{env:this.environment(),stdio:["pipe","pipe","pipe"]});
    const closed = once(child,"close").then(([code]) => code,() => null), reader = new GitSourceBatch(child.stdout);
    child.stderr.resume(); child.stdin.on("error",() => {});
    let configuration: z.infer<typeof gitConfiguration>;
    const repository = this;
    try {
      configuration = await collectGitConfiguration(source,async function* (entry) {
        await repository.verifyObjectLocation(entry.gitBlob);
        await new Promise<void>((resolve,reject) => child.stdin.write(entry.gitBlob.hex + "\n",error => error ? reject(error) : resolve()));
        const chunks: Buffer[] = [];
        const observed = await reader.blob({path:entry.path,mode:entry.mode,object:entry.gitBlob},entry.bytes,
          async bytes => { chunks.push(Buffer.from(bytes)); });
        if (canonicalDigest(observed) !== canonicalDigest(entry)) throw conflict();
        yield* chunks;
      });
      child.stdin.end(); await reader.end(); if (await closed !== 0) throw failed();
    } catch (error) {
      child.stdin.destroy(); child.stdout.destroy(); child.kill("SIGKILL"); await closed; throw error;
    }
    const receipt = gitConfigurationReceiptFor({sourceId:sourceReceipt.sourceId,configuration});
    const path = `/proc/self/fd/${this.root.fd}/crew-config-${receipt.sourceId}.json`;
    let file: FileHandle;
    try { file = await open(path,constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      await this.inspectConfiguration({receipt,source}); return receipt;
    }
    try { await file.writeFile(canonical(configuration)); await file.chmod(0o444); await file.sync(); }
    finally { await file.close(); }
    await this.root.sync(); await this.inspectConfiguration({receipt,source}); return receipt;
  }
  async inspectConfiguration(input: {receipt: z.infer<typeof gitConfigurationReceipt>; source: z.infer<typeof gitSourceTree>}) {
    const receipt = gitConfigurationReceipt.parse(input.receipt); this.requireFormat(receipt.commit); await this.verify();
    const file = await open(`/proc/self/fd/${this.root.fd}/crew-config-${receipt.sourceId}.json`,constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await file.stat({bigint:true}), root = await this.root.stat({bigint:true});
      if (!before.isFile() || before.uid !== root.uid || before.nlink !== 1n || before.dev !== root.dev ||
          (before.mode & 0o7777n) !== 0o444n || before.size !== BigInt(receipt.metadataBytes)) throw conflict();
      const buffer = Buffer.alloc(receipt.metadataBytes + 1); let length = 0;
      while (length < buffer.length) {
        const read = await file.read(buffer,length,buffer.length-length,length); if (!read.bytesRead) break; length += read.bytesRead;
      }
      if (length !== receipt.metadataBytes) throw conflict();
      const bytes = buffer.subarray(0,length);
      const configuration = verifyGitConfiguration(input.source,JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes)));
      const after = await file.stat({bigint:true});
      if (before.ino !== after.ino || before.dev !== after.dev || before.mode !== after.mode || before.size !== after.size ||
          before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || !bytes.equals(Buffer.from(canonical(configuration))) ||
          canonicalDigest(gitConfigurationReceiptFor({sourceId:receipt.sourceId,configuration})) !== canonicalDigest(receipt)) throw conflict();
      return configuration;
    } finally { await file.close(); }
  }
  async importCandidate(input: unknown,readBlob: (entry: z.infer<typeof candidateEntry>) => AsyncIterable<Uint8Array>) {
    const manifest = candidateManifest.parse(input), tree = prepareCandidateTree({ format: manifest.request.format, entries: manifest.entries });
    if (manifest.request.format !== this.config.format || tree.treeDigest !== manifest.treeDigest || canonicalDigest(tree.gitTree) !== canonicalDigest(manifest.gitTree) ||
        tree.entries.reduce((total,entry) => total + entry.bytes,0) !== manifest.bytes || manifest.bytes > this.config.maxBytes) throw conflict();
    for (const entry of tree.entries) await this.importObject({ kind: "blob", object: entry.gitBlob, bytes: entry.bytes, digest: entry.digest, source: readBlob(entry) });
    for (const object of tree.trees) await this.importObject({ kind: "tree", object: object.id, bytes: object.bytes.length,
      digest: createHash("sha256").update(object.bytes).digest("hex"), source: (async function* () { yield object.bytes; })() });
    return { manifestDigest: canonicalDigest(manifest), treeDigest: tree.treeDigest, gitTree: tree.gitTree };
  }
  private commitRef(commit: z.infer<typeof gitObjectId>) { return `refs/crew/commits/${commit.hex}`; }
  private async retainedCommit(commit: z.infer<typeof gitObjectId>) {
    let file: FileHandle;
    try { file = await open(join(this.config.directory,this.commitRef(commit)),constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (absent(error)) return false; throw error; }
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || metadata.dev !== (await this.root.stat()).dev ||
          (metadata.mode & 0o022) || metadata.size !== commit.hex.length + 1 || await file.readFile("utf8") !== commit.hex + "\n") throw conflict();
      return true;
    } finally { await file.close(); }
  }
  private async retainCommit(commit: z.infer<typeof gitObjectId>) {
    await this.verify();
    if (!await this.retainedCommit(commit)) {
      await mkdir(join(this.config.directory,"refs/crew/commits"),{ recursive: true, mode: 0o700 });
      await this.verify();
      await this.command(["update-ref",this.commitRef(commit),commit.hex,"0".repeat(commit.hex.length)]);
    }
    if (!await this.retainedCommit(commit)) throw conflict();
    for (const relative of [this.commitRef(commit),"refs/crew/commits","refs/crew","refs"]) {
      const file = await open(join(this.config.directory,relative),constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await file.sync(); } finally { await file.close(); }
    }
    await this.root.sync();
  }
  async commit(input: unknown) {
    const plan = gitCommitPlan.parse(input); if (plan.format !== this.config.format) throw conflict();
    const object = encodeGitCommit(plan);
    await this.verifyGraph(plan);
    await this.importObject({ kind: "commit", object: object.id, bytes: object.bytes.length,
      digest: createHash("sha256").update(object.bytes).digest("hex"), source: (async function* () { yield object.bytes; })() });
    await this.retainCommit(object.id);
    return { commit: object.id, tree: plan.tree, parent: plan.parent, metadataDigest: canonicalDigest(plan) };
  }
  private async verifyGraph(plan: z.infer<typeof gitCommitPlan>) {
    await this.command(["cat-file","-e",`${plan.tree.hex}^{tree}`]);
    if (plan.parent) await this.command(["cat-file","-e",`${plan.parent.hex}^{commit}`]);
    await this.command(["fsck","--strict","--no-reflogs","--no-dangling",plan.tree.hex,...(plan.parent ? [plan.parent.hex] : [])]);
  }
  async inspectCommit(input: unknown) {
    const plan = gitCommitPlan.parse(input); if (plan.format !== this.config.format) throw conflict();
    const object = encodeGitCommit(plan);
    try { await this.command(["cat-file","-e",object.id.hex]); }
    catch (error) {
      if (!(error instanceof BrokerGitRefused) || error.code !== "broker_git_failed") throw error;
      // Unavailable readback never authorizes creating the object again.
      return { kind: "unproven", commit: object.id } as const;
    }
    await this.verifyStored({ kind: "commit", object: object.id, bytes: object.bytes.length, digest: createHash("sha256").update(object.bytes).digest("hex") });
    await this.verifyGraph(plan);
    if (!await this.retainedCommit(object.id)) return { kind: "unproven", commit: object.id } as const;
    return { kind: "verified", commit: object.id, tree: plan.tree, parent: plan.parent, metadataDigest: canonicalDigest(plan) } as const;
  }
  private bundlePath(request: z.infer<typeof gitBundleRequest>) { return join(this.config.directory,`crew-bundle-${request.bundleId}.bundle`); }
  private async verifyBundle(request: z.infer<typeof gitBundleRequest>,file: FileHandle) {
    const header = gitBundleHeader(request), actual = Buffer.alloc(header.length), metadata = await file.stat();
    if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || metadata.dev !== (await this.root.stat()).dev ||
        metadata.size <= header.length || metadata.size > this.config.maxBytes) throw conflict();
    const read = await file.read(actual,0,actual.length,0);
    if (read.bytesRead !== actual.length || !actual.equals(header)) throw conflict();
    const digest = createHash("sha256"); let bytes = 0;
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) {
      if (!Buffer.isBuffer(chunk)) throw failed(); bytes += chunk.length;
      if (bytes > this.config.maxBytes) throw new BrokerGitRefused("broker_git_capacity");
      digest.update(chunk);
    }
    if (bytes !== metadata.size) throw conflict();
    // `bundle verify` alone only checks the header and prerequisites. Unpack
    // into an empty repository, then check the entire expected history graph.
    const temporary = await mkdtemp(join(this.config.directory,".crew-bundle-check-"));
    try {
      const verifier = await BrokerGitRepository.create({ ...this.config, directory: join(temporary,"verify.git") });
      try {
        await verifier.command(["-c","transfer.fsckObjects=true","bundle","unbundle",this.bundlePath(request)]);
        await verifier.command(["cat-file","-e",`${request.commit.hex}^{commit}`]);
        await verifier.command(["fsck","--strict","--no-reflogs","--no-dangling",request.commit.hex]);
      } finally { await verifier.close(); }
    } finally { await rm(temporary,{ recursive: true, force: true }); }
    return gitBundleReceipt.parse({ version: 1, ...request, bytes, digest: digest.digest("hex") });
  }
  async exportBundle(input: unknown) {
    const request = gitBundleRequest.parse(input); this.requireFormat(request.commit); await this.verify();
    await this.command(["cat-file","-e",`${request.commit.hex}^{commit}`]);
    await this.command(["fsck","--strict","--no-reflogs","--no-dangling",request.commit.hex]);
    const file = await open(this.bundlePath(request),constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600);
    let refCreated = false;
    try {
      const ref = gitBundleRef(request);
      await this.command(["update-ref",ref,request.commit.hex,"0".repeat(request.commit.hex.length)]); refCreated = true;
      const child = spawn("/usr/bin/git",this.arguments(["bundle","create","--quiet","--version=3","-",ref]),
        { env: this.environment(), stdio: ["ignore","pipe","pipe"], detached: true });
      const closed = once(child,"close").then(([code]) => ({ kind: "closed", code }) satisfies { kind: "closed"; code: unknown },
        () => ({ kind: "failed" }) satisfies { kind: "failed" });
      const kill = () => { if (child.pid) { try { process.kill(-child.pid,"SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; } } };
      const deadline = setTimeout(kill,30000); child.stderr.resume();
      let bytes = 0;
      try {
        for await (const chunk of child.stdout) {
          if (!Buffer.isBuffer(chunk)) throw failed(); bytes += chunk.length;
          if (bytes > this.config.maxBytes) throw new BrokerGitRefused("broker_git_capacity");
          await file.writeFile(chunk);
        }
        const status = await closed; if (status.kind !== "closed" || status.code !== 0) throw failed();
      } catch (error) { kill(); await closed; throw error; }
      finally { clearTimeout(deadline); }
      await file.sync();
      const receipt = await this.verifyBundle(request,file);
      await file.chmod(0o400); await file.sync(); await this.root.sync();
      return receipt;
    } finally {
      await file.close();
      if (refCreated) await this.command(["update-ref","-d",gitBundleRef(request),request.commit.hex]);
    }
  }
  async inspectBundle(input: unknown) {
    const request = gitBundleRequest.parse(input); this.requireFormat(request.commit); await this.verify();
    let file;
    try { file = await open(this.bundlePath(request),constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (absent(error)) return { kind: "unproven" } as const; throw error; }
    try {
      if (((await file.stat()).mode & 0o7777) !== 0o400) return { kind: "unproven" } as const;
      return { kind: "verified", receipt: await this.verifyBundle(request,file) } as const;
    } finally { await file.close(); }
  }
  async inspectBranch(input: unknown, credentialInput: unknown) {
    const request = gitBranchFetchRequest.parse(input), credentials = gitNetworkCredentials.parse(credentialInput);
    const policy = gitNetworkPolicy(request, credentials), ref = `refs/heads/${request.branch}`;
    const bytes = await this.command([...policy.args, "ls-remote", "--heads", "--refs", "--", policy.remote, ref], true, policy.env);
    if (!bytes.length) return { ref, tip: null };
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.endsWith("\n")) throw conflict();
    let tip: z.infer<typeof gitObjectId> | null = null;
    for (const line of text.slice(0, -1).split("\n")) {
      const match = /^([a-f0-9]+)\t(refs\/heads\/[^\p{Cc}]+)$/u.exec(line);
      if (!match) throw conflict();
      const object = gitObjectId.parse({ format: this.config.format, hex: match[1] });
      // ls-remote patterns match ref tails too. Only the complete requested
      // ref can supply authority; a similarly named nested branch cannot.
      if (match[2] === ref) { if (tip) throw conflict(); tip = object; }
    }
    return { ref, tip };
  }
  async resolveFetch(input: unknown, credentialInput: unknown) {
    const request = gitBranchFetchRequest.parse(input), observed = await this.inspectBranch(request, credentialInput);
    if (!observed.tip) throw conflict();
    return gitFetchPlan.parse({ ...request, expected: observed.tip });
  }
  async fetch(input: unknown,credentialInput: unknown) {
    const plan = gitFetchPlan.parse(input); this.requireFormat(plan.expected); await this.verify();
    const credentials = gitNetworkCredentials.parse(credentialInput), policy = gitNetworkPolicy(plan,credentials), ref = gitFetchRef(plan);
    try { await lstat(join(this.config.directory,ref)); throw conflict(); } catch (error) { if (!absent(error)) throw error; }
    await this.command([...policy.args,"fetch","--no-tags","--no-recurse-submodules","--no-write-fetch-head","--no-auto-maintenance","--no-write-commit-graph",
      "--refmap=","--",policy.remote,`refs/heads/${plan.branch}:${ref}`],true,policy.env);
    const observed = (await this.command(["rev-parse","--verify",`${ref}^{commit}`])).toString("ascii").trim();
    if (observed !== plan.expected.hex) throw conflict();
    await this.command(["fsck","--strict","--no-reflogs","--no-dangling",plan.expected.hex]);
    for (const name of await readdir(join(this.config.directory,"objects/pack"))) {
      const file = await open(join(this.config.directory,"objects/pack",name),constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await file.sync(); } finally { await file.close(); }
    }
    for (const relative of [ref,"refs/crew/fetch","refs/crew","refs","objects/pack","objects"]) {
      const file = await open(join(this.config.directory,relative),constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await file.sync(); } finally { await file.close(); }
    }
    await this.root.sync();
    return { commit: plan.expected, ref };
  }
  async inspectFetch(input: unknown) {
    const plan = gitFetchPlan.parse(input); this.requireFormat(plan.expected); await this.verify();
    let file;
    try { file = await open(join(this.config.directory,gitFetchRef(plan)),constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (absent(error)) return { kind: "unproven" } as const; throw error; }
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || metadata.size !== plan.expected.hex.length + 1 ||
          (metadata.mode & 0o022) || await file.readFile("utf8") !== plan.expected.hex + "\n") throw conflict();
    } finally { await file.close(); }
    await this.command(["cat-file","-e",`${plan.expected.hex}^{commit}`]);
    await this.command(["fsck","--strict","--no-reflogs","--no-dangling",plan.expected.hex]);
    return { kind: "verified", commit: plan.expected, ref: gitFetchRef(plan) } as const;
  }
  async push(input: unknown,configurationInput: unknown) {
    const plan = gitPushPlan.parse(input), configuration = gitPushConfiguration.parse(configurationInput); this.requireFormat(plan.target);
    const policy = gitNetworkPolicy(plan,configuration.credentials), ref = gitPushRef(plan);
    await this.command(["cat-file","-e",`${plan.target.hex}^{commit}`]);
    if (plan.expectedOld) {
      await this.command(["cat-file","-e",`${plan.expectedOld.hex}^{commit}`]);
      await this.command(["merge-base","--is-ancestor",plan.expectedOld.hex,plan.target.hex]);
    }
    const env = { ...policy.env, CREW_GIT_PUSH_JOB_ID: plan.jobId, CREW_GIT_PUSH_REMOTE: policy.remote,
      CREW_GIT_PUSH_OLD: plan.expectedOld?.hex ?? "0".repeat(plan.target.hex.length), CREW_GIT_PUSH_TARGET: plan.target.hex };
    await this.command([...policy.args,"-c",`core.hooksPath=${configuration.hooksDirectory}`,"push","--porcelain","--no-follow-tags","--recurse-submodules=no",
      "--",policy.remote,`${plan.target.hex}:${ref}`],true,env);
    return { target: plan.target, ref };
  }
  async inspectPush(input: unknown,credentialInput: unknown) {
    const plan = gitPushPlan.parse(input), credentials = gitNetworkCredentials.parse(credentialInput); this.requireFormat(plan.target);
    const policy = gitNetworkPolicy(plan,credentials), ref = gitPushRef(plan);
    const bytes = await this.command([...policy.args,"ls-remote","--refs","--",policy.remote,ref],true,policy.env);
    if (!bytes.length) return { kind: "absent" } as const;
    const text = new TextDecoder("utf-8",{ fatal: true }).decode(bytes), expected = new RegExp(`^([a-f0-9]{${plan.target.hex.length}})\\t${ref}\\n$`).exec(text);
    if (!expected) throw conflict();
    const observed = gitObjectId.parse({ format: plan.target.format, hex: expected[1] });
    if (observed.hex === plan.target.hex) return { kind: "verified", target: observed, ref } as const;
    if (observed.hex === plan.expectedOld?.hex) return { kind: "unchanged", observed, ref } as const;
    return { kind: "conflict", observed, ref } as const;
  }
}
