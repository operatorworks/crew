import { constants } from "node:fs";
import { open, mkdir, realpath, lstat, readdir, readlink, symlink, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { canonical, canonicalDigest } from "./canonical-json.ts";
import { checkoutImport, checkoutImportReceipt } from "./job-checkout-contract.ts";
import { gitBundleHeader } from "./job-git-bundle-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, maximumGitSourceMetadataBytes, parseGitSourceListing, GitSourceBatch } from "./job-git-source-tree.ts";

const configuration = z.strictObject({ directory: z.string().refine(isAbsolute), inputDirectory: z.string().refine(isAbsolute), inputOwnerUid: z.int().nonnegative().max(65536) });
export class CheckoutImportRefused extends Error {
  constructor() { super("checkout_import_unproven"); this.name = "CheckoutImportRefused"; }
}
const hold = () => new CheckoutImportRefused();
const environment = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", XDG_CONFIG_HOME: "/nonexistent", LC_ALL: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false", GIT_SSH_COMMAND: "/bin/false" };
const policy = "[core]\n\tbare = false\n\tfilemode = true\n\tsharedRepository = 0600\n\tlogallrefupdates = false\n\thooksPath = /dev/null\n\tfsmonitor = false\n\tuntrackedCache = false\n\tattributesFile = /dev/null\n\tautocrlf = false\n\tprotectHFS = true\n\tprotectNTFS = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[protocol]\n\tallow = never\n[credential]\n\thelper =\n";

/** Runs only inside the supervised unprivileged checkout helper. Its caller
 * supplies private staging/input directories, never model-selected paths. A
 * failed stage is retained as incomplete; this function never cleans or retries it. */
export async function importCheckout(input: unknown, trustedConfiguration: unknown, signal: AbortSignal) {
  const request = checkoutImport.parse(input), config = configuration.parse(trustedConfiguration), uid = process.getuid?.();
  if (uid === undefined || uid < 1000 || process.geteuid?.() !== uid) throw hold();
  signal.throwIfAborted();
  if (await realpath(config.directory) !== config.directory || await realpath(config.inputDirectory) !== config.inputDirectory) throw hold();
  for (let path = "/usr/bin/git"; ; path = dirname(path)) {
    const info = await lstat(path);
    if (info.uid !== 0 || (info.mode & 0o022) || (path === "/usr/bin/git" ? !info.isFile() || !(info.mode & 0o111) : !info.isDirectory())) throw hold();
    if (path === "/") break;
  }
  const handles: FileHandle[] = [];
  const at = (parent: FileHandle, name: string) => `/proc/self/fd/${parent.fd}/${name}`;
  try {
    const root = await open(config.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(root);
    const rootInfo = await root.stat();
    if (rootInfo.uid !== uid || (rootInfo.mode & 0o7777) !== 0o700 || (await readdir(at(root, "."))).length) throw hold();
    const inputs = await open(config.inputDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(inputs);
    const inputInfo = await inputs.stat(); if (inputInfo.uid !== config.inputOwnerUid || (inputInfo.mode & 0o022)) throw hold();
    async function readInput(name: string, bytes: number, digest: string) {
      const file = await open(at(inputs, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); handles.push(file);
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== BigInt(config.inputOwnerUid) || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o444n || before.size !== BigInt(bytes)) throw hold();
      const hash = createHash("sha256"); let count = 0;
      for (;;) { signal.throwIfAborted(); const buffer = Buffer.alloc(65536), part = await file.read(buffer, 0, buffer.length, null); if (!part.bytesRead) break;
        count += part.bytesRead; if (count > bytes) throw hold(); hash.update(buffer.subarray(0, part.bytesRead)); }
      const unchanged = async () => {
        const after = await file.stat({ bigint: true });
        if (after.nlink !== before.nlink || after.uid !== before.uid || after.mode !== before.mode || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) throw hold();
      };
      if (count !== bytes || hash.digest("hex") !== digest) throw hold(); await unchanged(); return { file, unchanged };
    }
    const sourceFile = await readInput("source.json", request.source.metadataBytes, request.source.manifestDigest);
    if (request.source.metadataBytes > maximumGitSourceMetadataBytes) throw hold();
    const sourceBytes = Buffer.alloc(request.source.metadataBytes); let sourceSize = 0;
    while (sourceSize < sourceBytes.length) { const part = await sourceFile.file.read(sourceBytes, sourceSize, sourceBytes.length - sourceSize, sourceSize); if (!part.bytesRead) throw hold(); sourceSize += part.bytesRead; }
    const source = gitSourceTree.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(sourceBytes)));
    if (!sourceBytes.equals(Buffer.from(canonical(source))) || canonicalDigest(gitSourceTreeReceiptFor({ sourceId: request.source.sourceId, source })) !== canonicalDigest(request.source)) throw hold();
    // Refuse aliases before writing any tracked file, including directory aliases.
    const portable = new Map<string, string>();
    for (const entry of source.entries) {
      const parts = entry.path.split("/");
      for (let count = 1; count <= parts.length; count++) {
        const path = parts.slice(0, count).join("/"), key = path.normalize("NFC").toUpperCase(), prior = portable.get(key);
        if (prior && prior !== path) throw hold(); portable.set(key, path);
      }
    }
    const bundle = await readInput("repository.bundle", request.bundle.bytes, request.bundle.digest), header = gitBundleHeader(request.bundle), pack = Buffer.alloc(header.length + 12);
    const first = await bundle.file.read(pack, 0, pack.length, 0);
    if (first.bytesRead !== pack.length || !pack.subarray(0, header.length).equals(header) || pack.toString("ascii", header.length, header.length + 4) !== "PACK" ||
        ![2, 3].includes(pack.readUInt32BE(header.length + 4)) || pack.readUInt32BE(header.length + 8) < 1 || pack.readUInt32BE(header.length + 8) > 1000000) throw hold();
    const gitDirectory = join(config.directory, ".git"), args = ["--no-pager", "--no-optional-locks", `--git-dir=${gitDirectory}`, `--work-tree=${config.directory}`];
    function git(command: string[], bundleInput = false, batchInput = false) {
      signal.throwIfAborted();
      const child = spawn("/usr/bin/git", [...args, ...command], { cwd: config.directory, env: environment, detached: true,
        stdio: bundleInput ? ["ignore", "pipe", "pipe", bundle.file.fd] : [batchInput ? "pipe" : "ignore", "pipe", "pipe"] });
      let failed = false; child.once("error", () => { failed = true; });
      const kill = () => { if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; } } };
      const ended = new Promise<number | null>(resolve => child.once("close", code => resolve(failed ? null : code)));
      signal.addEventListener("abort", kill, { once: true }); void ended.then(() => signal.removeEventListener("abort", kill));
      const stdout = child.stdout, stderr = child.stderr; if (!stdout || !stderr) { kill(); throw hold(); } stderr.resume();
      return { child, stdout, stdin: child.stdin, ended, kill };
    }
    async function command(argv: string[], bundleInput = false) {
      const { stdout, ended, kill } = git(argv, bundleInput); const chunks: Buffer[] = []; let bytes = 0;
      try {
        for await (const chunk of stdout) { bytes += chunk.length; if (bytes > maximumGitSourceMetadataBytes) throw hold(); chunks.push(chunk); }
        if (await ended !== 0) throw hold(); return Buffer.concat(chunks);
      } catch (error) { stdout.destroy(); kill(); await ended; throw error; }
    }
    await command(["init", "--quiet", "--template=", "--shared=0600", "--initial-branch=crew-unborn", `--object-format=${request.bundle.commit.format}`]);
    await mkdir(join(gitDirectory, "info"), { recursive: true, mode: 0o700 });
    const configFile = await open(join(gitDirectory, "config"), constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try { await configFile.writeFile(policy + (request.bundle.commit.format === "sha256" ? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n" : "")); await configFile.chmod(0o600); await configFile.sync(); } finally { await configFile.close(); }
    const attributes = await open(join(gitDirectory, "info/attributes"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o444);
    try { await attributes.writeFile("* -text -filter -ident -working-tree-encoding\n"); await attributes.chmod(0o444); await attributes.sync(); } finally { await attributes.close(); }
    await command(["-c", "transfer.fsckObjects=true", "bundle", "unbundle", "/proc/self/fd/3"], true);
    await command(["fsck", "--full", "--strict", "--no-reflogs", "--no-dangling", request.bundle.commit.hex]);
    const tree = await command(["rev-parse", "--verify", `${request.bundle.commit.hex}^{tree}`]);
    if (!tree.equals(Buffer.from(request.source.gitTree.hex + "\n"))) throw hold();
    const listing = parseGitSourceListing(await command(["ls-tree", "-rz", "--full-tree", request.bundle.commit.hex]), request.bundle.commit.format);
    const actual = listing.toSorted((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    if (canonicalDigest(actual) !== canonicalDigest(source.entries.map(entry => ({ path: entry.path, mode: entry.mode, object: entry.gitBlob })))) throw hold();
    // Populate only the index. Worktree bytes come directly from verified blobs.
    await command(["read-tree", "--no-sparse-checkout", request.bundle.commit.hex]);
    async function parent(path: string, create: boolean, gitMetadata = false) {
      const parts = path.split("/"), name = parts.pop()!; let directory = root;
      try {
        for (const part of parts) {
          signal.throwIfAborted(); let created = false;
          if (create) {
            try { await mkdir(at(directory, part), { mode: 0o755 }); created = true; }
            catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
          }
          const child = await open(at(directory, part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), previous = directory;
          directory = child; if (previous !== root) await previous.close(); if (created) await child.chmod(0o755);
          const metadata = await child.stat();
          if (metadata.uid !== uid || metadata.dev !== rootInfo.dev || (gitMetadata ? (metadata.mode & 0o022) !== 0 : (metadata.mode & 0o7777) !== 0o755)) throw hold();
        }
        return { directory, name, close: async () => { if (directory !== root) await directory.close(); } };
      } catch (error) { if (directory !== root) await directory.close(); throw error; }
    }
    const batch = git(["cat-file", "--batch"], false, true), inputStream = batch.stdin;
    if (!inputStream) { batch.kill(); await batch.ended; throw hold(); }
    const reader = new GitSourceBatch(batch.stdout); inputStream.on("error", () => {});
    try {
      for (const entry of source.entries) {
        signal.throwIfAborted(); const destination = await parent(entry.path, true); let file: FileHandle | null = null;
        try {
          if (entry.kind === "file") file = await open(at(destination.directory, destination.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          await new Promise<void>((resolve, reject) => inputStream.write(entry.gitBlob.hex + "\n", error => error ? reject(error) : resolve()));
          const output = file;
          const observed = await reader.blob({ path: entry.path, mode: entry.mode, object: entry.gitBlob }, entry.bytes, output ? async bytes => { signal.throwIfAborted(); await output.writeFile(bytes); } : undefined);
          if (canonicalDigest(observed) !== canonicalDigest(entry)) throw hold();
          if (file) { await file.chmod(entry.mode === "100755" ? 0o755 : 0o644); await file.sync(); }
        } finally { try { await file?.close(); } finally { await destination.close(); } }
      }
      inputStream.end(); await reader.end(); if (await batch.ended !== 0) throw hold();
    } catch (error) { inputStream.destroy(); batch.stdout.destroy(); batch.kill(); await batch.ended; throw error; }
    for (const entry of source.entries) if (entry.kind === "symlink") {
      const destination = await parent(entry.path, false);
      try { await symlink(entry.target, at(destination.directory, destination.name)); } finally { await destination.close(); }
    }
    await command(["update-ref", "--no-deref", "HEAD", request.bundle.commit.hex]);
    // Check stored bytes independently after all Git writers have exited.
    const names = new Map<string, Set<string>>([["", new Set([".git"])]]);
    for (const entry of source.entries) {
      const parts = entry.path.split("/"); let prefix = "";
      for (const part of parts) { const children = names.get(prefix) ?? new Set<string>(); children.add(part); names.set(prefix, children); prefix = prefix ? prefix + "/" + part : part; }
      const destination = await parent(entry.path, false);
      try {
        const path = at(destination.directory, destination.name), before = await lstat(path, { bigint: true });
        if (before.uid !== BigInt(uid) || before.dev !== BigInt(rootInfo.dev) || before.nlink !== 1n) throw hold();
        if (entry.kind === "symlink") {
          if (!before.isSymbolicLink() || await readlink(path) !== entry.target) throw hold();
        } else {
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const opened = await file.stat({ bigint: true });
            if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== BigInt(entry.bytes) ||
                (opened.mode & 0o7777n) !== (entry.mode === "100755" ? 0o755n : 0o644n)) throw hold();
            const hash = createHash("sha256"); let bytes = 0;
            for (;;) { signal.throwIfAborted(); const buffer = Buffer.alloc(65536), part = await file.read(buffer, 0, buffer.length, null); if (!part.bytesRead) break;
              bytes += part.bytesRead; if (bytes > entry.bytes) throw hold(); hash.update(buffer.subarray(0, part.bytesRead)); }
            if (bytes !== entry.bytes || hash.digest("hex") !== entry.digest) throw hold();
          } finally { await file.close(); }
        }
        const after = await lstat(path, { bigint: true });
        if (after.ino !== before.ino || after.nlink !== before.nlink || after.mode !== before.mode || after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) throw hold();
      } finally { await destination.close(); }
    }
    for (const [path, expected] of names) {
      const directory = await parent(path ? path + "/placeholder" : "placeholder", false);
      try { if (canonicalDigest((await readdir(at(directory.directory, "."))).sort()) !== canonicalDigest([...expected].sort())) throw hold(); await directory.directory.sync(); }
      finally { await directory.close(); }
    }
    // Git's imported pack, index, HEAD and configuration must also be durable.
    const pending = [".git"], gitDirectories: string[] = []; let count = 0;
    while (pending.length) {
      const path = pending.pop()!, directory = await parent(path + "/placeholder", false, true); gitDirectories.push(path);
      try {
        for (const name of await readdir(at(directory.directory, "."))) {
          signal.throwIfAborted(); if (++count > 1000000) throw hold(); const childPath = at(directory.directory, name), info = await lstat(childPath);
          if (info.isDirectory()) { pending.push(path + "/" + name); continue; }
          const file = await open(childPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try { const metadata = await file.stat(); if (!metadata.isFile() || metadata.uid !== uid || metadata.dev !== rootInfo.dev || metadata.nlink !== 1 || (metadata.mode & 0o022)) throw hold(); await file.sync(); }
          finally { await file.close(); }
        }
      } finally { await directory.close(); }
    }
    for (const path of gitDirectories.reverse()) { const directory = await parent(path + "/placeholder", false, true); try { await directory.directory.sync(); } finally { await directory.close(); } }
    await sourceFile.unchanged(); await bundle.unchanged(); signal.throwIfAborted();
    await root.sync();
    return checkoutImportReceipt.parse({ ...request, treeDigest: source.treeDigest, entries: source.entries.length, bytes: source.bytes });
  } finally { const closed = await Promise.allSettled(handles.map(file => file.close())); if (closed.some(result => result.status === "rejected")) throw hold(); }
}
