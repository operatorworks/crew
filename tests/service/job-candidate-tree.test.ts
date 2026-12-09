import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { candidateEntry, prepareCandidateTree, CandidateTreeRefused } from "../../src/service/job-candidate-tree.ts";
import { encodeGitBlob, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { gitObjectsFixture } from "./job-git-fixtures.ts";
import { candidateSourcePathSchema } from "@birbcrew/client/contract";

function entry(format: typeof gitObjectFormat.options[number], path: string, text: string, kind: "file" | "symlink" = "file") {
  const body = Buffer.from(text), blob = encodeGitBlob({ format, bytes: body });
  const common = { path, bytes: body.length, digest: createHash("sha256").update(body).digest("hex"), gitBlob: blob.id };
  return { value: candidateEntry.parse(kind === "file" ? { ...common, kind, mode: "100644" } : { ...common, kind, mode: "120000", target: text }), blob };
}

for (const format of gitObjectFormat.options) test(`the complete frozen ${format} candidate imports into Git with exact files, modes and safe symbolic links`, async t => {
  const { git } = await gitObjectsFixture(t, format);
  const files = [entry(format, "src/prefix/file\t🪶\n", "e\u0301\n"), entry(format, "src/prefix.c", "Other\0bytes"),
    entry(format, "src/link", "prefix/file\t🪶\n", "symlink"), entry(format, "run.sh", "#!/bin/sh\nexit 0\n")];
  const values = files.map(file => file.value.path === "run.sh" ? { ...file.value, mode: "100755" } : file.value);
  const candidate = prepareCandidateTree({ format, entries: values });
  for (const file of files) assert.equal(git(["hash-object", "--no-filters", "-w", "--stdin"], file.blob.bytes).toString().trim(), file.blob.id.hex);
  for (const tree of candidate.trees) assert.equal(git(["hash-object", "-t", "tree", "-w", "--stdin"], tree.bytes).toString().trim(), tree.id.hex);
  const raw = git(["ls-tree", "-rz", "--full-tree", candidate.gitTree.hex]).toString("utf8").split("\0").filter(Boolean);
  const actual = raw.map(row => { const tab = row.indexOf("\t"), [mode, type, object] = row.slice(0,tab).split(" "); return { path: row.slice(tab + 1), mode, type, object }; });
  const expected = candidate.entries.map(value => ({ path: value.path, mode: value.mode, type: "blob", object: value.gitBlob.hex }));
  assert.deepEqual(actual, expected);
  assert.deepEqual(prepareCandidateTree({ format, entries: values.toReversed() }), candidate);
});

test("candidate identity is Git-normalized and independent of the repository hash format", () => {
  const candidates = gitObjectFormat.options.map(format => prepareCandidateTree({ format, entries: [entry(format, "source", "bytes").value] }));
  assert.equal(candidates[0].treeDigest, candidates[1].treeDigest); assert.notEqual(candidates[0].gitTree.hex, candidates[1].gitTree.hex);
  const format = "sha1", value = entry(format, "source", "bytes").value;
  assert.notEqual(prepareCandidateTree({ format, entries: [value] }).treeDigest, prepareCandidateTree({ format, entries: [{ ...value, mode: "100755" }] }).treeDigest);
});

test("safe symbolic links may use parents inside the tree, but composed escapes, cycles and forged targets are refused", () => {
  const format = "sha1", file = entry(format, "sibling", "safe").value;
  assert.doesNotThrow(() => prepareCandidateTree({ format, entries: [file, entry(format, "dir/link", "../sibling", "symlink").value] }));
  assert.doesNotThrow(() => prepareCandidateTree({ format, entries: [entry(format, "link", "missing/file", "symlink").value] }));
  for (const entries of [
    [entry(format, "link", "../outside", "symlink").value], [entry(format, "link", "/etc/passwd", "symlink").value],
    [entry(format, "a/b", "..", "symlink").value, entry(format, "link", "a/b/../outside", "symlink").value],
    [entry(format, "one", "two", "symlink").value, entry(format, "two", "one", "symlink").value],
    [file, entry(format, "sibling/child", "impossible").value], [file, file],
    [{ ...entry(format, "link", "sibling", "symlink").value, digest: "0".repeat(64) }],
  ]) assert.throws(() => prepareCandidateTree({ format, entries }), CandidateTreeRefused);
});

test("frozen trees reject case and Unicode aliases in files and directory components", () => {
  for (const paths of [["source", "SOURCE"], ["src/one", "SRC/two"], ["e\u0301/source", "é/other"], ["nested/e\u0301", "nested/é"]]) {
    assert.throws(() => prepareCandidateTree({ format: "sha1", entries: paths.map(path => entry("sha1", path, "retained bytes").value) }), CandidateTreeRefused);
  }
  const path = "nested/e\u0301 🪶";
  assert.equal(prepareCandidateTree({ format: "sha1", entries: [entry("sha1", path, "retained bytes").value] }).entries[0].path, path);
});

test("portable symbolic-link lookup refuses alias-based escapes and cycles", () => {
  for (const entries of [
    [entry("sha1", "Link", "LINK", "symlink").value],
    [entry("sha1", "é", "e\u0301", "symlink").value],
    [entry("sha1", "dir/Up", "..", "symlink").value, entry("sha1", "link", "dir/UP/../outside", "symlink").value],
  ]) assert.throws(() => prepareCandidateTree({ format: "sha1", entries }), CandidateTreeRefused);
  assert.doesNotThrow(() => prepareCandidateTree({ format: "sha1", entries: [entry("sha1", "dir/File", "bytes").value,
    entry("sha1", "link", "DIR/file", "symlink").value] }));
});

test("Git metadata aliases cannot become frozen files or symbolic-link targets", async t => {
  const blob = encodeGitBlob({ format: "sha1", bytes: Buffer.from("metadata") });
  const aliases = [".git", ".GIT", ".git . . ", "git~1", "GiT~1 .", ".git::$INDEX_ALLOCATION", "git~1:stream",
    ...[0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f, 0xfeff]
      .map(code => `.g${String.fromCodePoint(code)}it`)];
  for (const name of aliases) {
    const { git } = await gitObjectsFixture(t, "sha1");
    git(["hash-object", "--no-filters", "-w", "--stdin"], blob.bytes);
    const raw = Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(blob.id.hex, "hex")]);
    const object = git(["hash-object", "--literally", "-t", "tree", "-w", "--stdin"], raw).toString().trim();
    assert.throws(() => git(["fsck", "--strict", "--no-reflogs", object]), error => error instanceof Error && "stderr" in error &&
      Buffer.isBuffer(error.stderr) && /hasDotgit/.test(error.stderr.toString()), JSON.stringify(name));
    assert.equal(candidateSourcePathSchema.safeParse(`src/${name}/config`).success, false, JSON.stringify(name));
    assert.throws(() => prepareCandidateTree({ format: "sha1", entries: [entry("sha1", "link", `nested/${name}/config`, "symlink").value] }), CandidateTreeRefused);
  }
  for (const name of [".github", ".gitignore", ".gitmodules", ".gitattributes", "git~10", ".git-extra", ".git space"]) {
    assert.equal(candidateSourcePathSchema.safeParse(`src/${name}`).success, true, name);
    assert.doesNotThrow(() => prepareCandidateTree({ format: "sha1", entries: [entry("sha1", name, "ordinary source").value] }));
  }
});
