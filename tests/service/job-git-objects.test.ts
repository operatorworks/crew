import assert from "node:assert/strict";
import test from "node:test";
import { encodeGitBlob, encodeGitTree, encodeGitCommit, gitObjectFormat } from "../../src/service/job-git-objects.ts";
import { gitObjectsFixture } from "./job-git-fixtures.ts";

for (const format of gitObjectFormat.options) test(`prepared ${format} blobs, ordered trees and pinned commits match actual Git byte for byte`, async t => {
  const { git } = await gitObjectsFixture(t, format);
  const blobs = [Buffer.from([0,1,255,0,10]), Buffer.from("e\u0301 🪶\n"), Buffer.from("inside/target")].map(bytes => encodeGitBlob({ format, bytes }));
  for (const blob of blobs) {
    assert.equal(git(["hash-object", "--no-filters", "-w", "--stdin"], blob.bytes).toString().trim(), blob.id.hex);
    assert.deepEqual(git(["cat-file", "blob", blob.id.hex]), blob.bytes);
  }
  const subtree = encodeGitTree({ format, entries: [{ kind: "blob", name: "target", mode: "100644", object: blobs[1].id }] });
  assert.equal(git(["hash-object", "-t", "tree", "-w", "--stdin"], subtree.bytes).toString().trim(), subtree.id.hex);
  const entries = [
    { kind: "tree", name: "prefix", object: subtree.id },
    { kind: "blob", name: "prefix.c", mode: "100644", object: blobs[0].id },
    { kind: "blob", name: "run\t🪶\n.sh", mode: "100755", object: blobs[1].id },
    { kind: "blob", name: "link", mode: "120000", object: blobs[2].id },
  ];
  const tree = encodeGitTree({ format, entries });
  const listing = Buffer.from(entries.map(entry => `${entry.kind === "tree" ? "040000 tree" : `${entry.mode} blob`} ${entry.object.hex}\t${entry.name}\0`).join(""));
  assert.equal(git(["mktree", "-z"], listing).toString().trim(), tree.id.hex);
  assert.deepEqual(git(["cat-file", "tree", tree.id.hex]), tree.bytes);
  const author = { name: "Crew Fixture e\u0301", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const message = "A fixed message 🪶\n\nBody preserved verbatim.\n";
  const commit = encodeGitCommit({ format, tree: tree.id, parent: null, author, committer: author, message });
  const actual = git(["commit-tree", tree.id.hex, "--no-gpg-sign", "-F", "-"], Buffer.from(message), {
    GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: `@${author.unixSeconds} +0000`,
    GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email, GIT_COMMITTER_DATE: `@${author.unixSeconds} +0000`,
  }).toString().trim();
  assert.equal(actual, commit.id.hex); assert.deepEqual(git(["cat-file", "commit", actual]), commit.bytes);
  const child = encodeGitCommit({ format, tree: tree.id, parent: commit.id, author, committer: author, message: "No final newline\nparent is message data" });
  assert.equal(git(["hash-object", "-t", "commit", "-w", "--stdin"], child.bytes).toString().trim(), child.id.hex);
  assert.deepEqual(git(["cat-file", "commit", child.id.hex]), child.bytes);
  assert.equal(git(["show", "-s", "--format=%P", child.id.hex]).toString().trim(), commit.id.hex);
  git(["update-ref", "refs/heads/main", child.id.hex]); git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(["fsck", "--strict", "--no-reflogs"]);
});

test("prepared trees and commit headers refuse ambiguous paths, modes, object formats and injected identities", () => {
  const blob = encodeGitBlob({ format: "sha1", bytes: Buffer.from("test") });
  for (const name of ["..", ".", ".git", ".GIT", "sub/file", "sub\\file", "bad\0name"]) assert.throws(() => encodeGitTree({ format: "sha1", entries: [{ kind: "blob", name, mode: "100644", object: blob.id }] }));
  const valid = { kind: "blob", name: "source", mode: "100644", object: blob.id };
  assert.throws(() => encodeGitTree({ format: "sha1", entries: [valid, valid] }));
  assert.throws(() => encodeGitTree({ format: "sha256", entries: [valid] }));
  for (const mode of ["160000", "1004755", "040000"]) assert.throws(() => encodeGitTree({ format: "sha1", entries: [{ ...valid, mode }] }));
  const tree = encodeGitTree({ format: "sha1", entries: [valid] });
  const identity = { name: "Crew", email: "fixture@example.invalid", unixSeconds: 1700000000 };
  const commit = { format: "sha1", tree: tree.id, parent: null, author: identity, committer: identity, message: "Safe message" };
  for (const name of ["Crew\ncommitter Attacker", "Crew\tInjected", "Crew <other@example.invalid>"]) assert.throws(() => encodeGitCommit({ ...commit, author: { ...identity, name } }));
  assert.throws(() => encodeGitCommit({ ...commit, author: { ...identity, email: "a@example.invalid\nparent bad" } }));
  assert.throws(() => encodeGitCommit({ ...commit, message: "bad\0message" }));
});
