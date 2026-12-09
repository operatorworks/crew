import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { gitObjectFormat } from "../../src/service/job-git-objects.ts";

const helper = fileURLToPath(new URL("../../.proof/bin/job-git-push-guard",import.meta.url));
async function fixture(t: TestContext,format: typeof gitObjectFormat.options[number] = "sha1") {
  const root = await mkdtemp(join(tmpdir(),"crew-push-guard-")), source = join(root,"source.git"), remote = join(root,"remote.git"), hooks = join(root,"hooks"), home = join(root,"home");
  t.after(() => rm(root,{ recursive: true, force: true })); await mkdir(home); await mkdir(hooks);
  await copyFile(helper,join(hooks,"pre-push")); await chmod(join(hooks,"pre-push"),0o700);
  const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: "1700000000 +0000", GIT_COMMITTER_DATE: "1700000000 +0000" };
  const git = (directory: string,args: string[],input: string = "") => execFileSync("/usr/bin/git",[`--git-dir=${directory}`,...args],{ env, input, stdio: "pipe" }).toString().trim();
  for (const directory of [source,remote]) git(directory,["init","--bare","--template=",`--object-format=${format}`,directory]);
  const tree = git(source,["mktree"]), first = git(source,["commit-tree",tree],"First\n"), second = git(source,["commit-tree",tree,"-p",first],"Second\n"), third = git(source,["commit-tree",tree,"-p",second],"Third\n");
  const jobId = randomUUID(), ref = `refs/heads/codex/crew-${jobId}`, zero = "0".repeat(first.length);
  const policy = (old: string,target: string) => ({ CREW_GIT_PUSH_JOB_ID: jobId, CREW_GIT_PUSH_REMOTE: remote, CREW_GIT_PUSH_OLD: old, CREW_GIT_PUSH_TARGET: target });
  const push = (old: string,target: string,refs = [`${target}:${ref}`]) => spawnSync("/usr/bin/git",[`--git-dir=${source}`,"-c",`core.hooksPath=${hooks}`,
    "push","--porcelain","--no-follow-tags","--recurse-submodules=no","--",remote,...refs],{ env: { ...env, ...policy(old,target) }, encoding: "utf8" });
  return { root, source, remote, hooks, env, git, first, second, third, jobId, ref, zero, policy, push };
}

for (const format of gitObjectFormat.options) test(`${format} normal pushes create and advance only the expected job ref`, async t => {
  const f = await fixture(t,format);
  let result = f.push(f.zero,f.first); assert.equal(result.status,0,result.stderr); assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.first);
  result = f.push(f.first,f.second); assert.equal(result.status,0,result.stderr); assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.second);
  result = f.push(f.second,f.second); assert.equal(result.status,0,result.stderr); assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.second);
});

test("a remote rewind which would otherwise permit a fast-forward is refused before sending new objects", async t => {
  const f = await fixture(t); assert.equal(f.push(f.zero,f.first).status,0); assert.equal(f.push(f.first,f.second).status,0);
  f.git(f.remote,["update-ref",f.ref,f.first,f.second]);
  const result = f.push(f.second,f.third); assert.notEqual(result.status,0); assert.match(result.stderr,/broker_push_precondition_refused/);
  assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.first);
  assert.throws(() => f.git(f.remote,["cat-file","-e",f.third]));
});

test("an expected advertised head still cannot permit a non-fast-forward update", async t => {
  const f = await fixture(t); assert.equal(f.push(f.zero,f.third).status,0);
  const result = f.push(f.third,f.second); assert.notEqual(result.status,0);
  assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.third);
});

test("wrong refs and extra updates abort the entire push without creating a tag or branch", async t => {
  const f = await fixture(t); assert.equal(f.push(f.zero,f.first).status,0);
  assert.notEqual(f.push(f.zero,f.second,[`${f.second}:refs/heads/main`]).status,0);
  assert.throws(() => f.git(f.remote,["rev-parse","--verify","refs/heads/main"]));
  assert.notEqual(f.push(f.first,f.second,[`${f.second}:${f.ref}`,`${f.second}:refs/tags/unapproved`]).status,0);
  assert.equal(f.git(f.remote,["rev-parse",f.ref]),f.first); assert.throws(() => f.git(f.remote,["rev-parse","--verify","refs/tags/unapproved"]));
});

test("the repository's own hook cannot replace the broker policy hook", async t => {
  const f = await fixture(t); await mkdir(join(f.source,"hooks"));
  const script = '#!/bin/sh\nprintf untrusted > "$HOME/untrusted-hook-ran"\nexit 0\n';
  await writeFile(join(f.source,"hooks/pre-push"),script,{ mode: 0o700 });
  assert.equal(f.push(f.zero,f.first).status,0);
  await assert.rejects(readFile(join(f.env.HOME,"untrusted-hook-ran")),{ code: "ENOENT" });
});

test("Git's server comparison still rejects movement after the policy hook accepted the advertisement", async t => {
  const f = await fixture(t); assert.equal(f.push(f.zero,f.first).status,0); await mkdir(join(f.remote,"hooks"));
  await writeFile(join(f.remote,"hooks/pre-receive"),'#!/bin/sh\nset -eu\nread old new ref\nunset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES\n/usr/bin/git -c core.hooksPath=/dev/null update-ref -d "$ref" "$old"\n',{ mode: 0o700 });
  // A real separate receive-pack configuration models the remote server; a
  // local file transport would otherwise inherit the client's hook setting.
  const receiver = join(f.root,"server-receive-pack");
  await writeFile(receiver,'#!/bin/sh\nunset GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT\nexec /usr/bin/git-receive-pack "$@"\n',{ mode: 0o700 });
  const quote = (value: string) => "'" + value.replaceAll("'","'\\''") + "'";
  const result = spawnSync("/usr/bin/git",[`--git-dir=${f.source}`,"-c",`core.hooksPath=${f.hooks}`,"push","--porcelain",
    `--receive-pack=${quote(receiver)}`,"--",f.remote,`${f.third}:${f.ref}`],{ env: { ...f.env, ...f.policy(f.first,f.third) }, encoding: "utf8" });
  assert.notEqual(result.status,0); assert.match(result.stderr,/cannot lock ref|expected/);
  assert.throws(() => f.git(f.remote,["rev-parse","--verify",f.ref]));
});

test("the hook refuses changed remote arguments, deletion, unprepared sources, truncated and binary input", async t => {
  const f = await fixture(t), policy = f.policy(f.first,f.second), line = `${f.second} ${f.second} ${f.ref} ${f.first}\n`;
  const run = (input: string | Buffer,args = [f.remote,f.remote],fields: NodeJS.ProcessEnv = policy) => spawnSync(helper,args,{ input, env: fields });
  assert.equal(run(line).status,0);
  for (const input of ["",line + line,line.slice(0,-1),line.replace(f.second,"HEAD"),line.replace(f.ref,"refs/heads/main"),
    `(delete) ${f.zero} ${f.ref} ${f.first}\n`,Buffer.concat([Buffer.from(line.slice(0,-1)),Buffer.from([0,10])]),"x".repeat(2048)]) assert.notEqual(run(input).status,0);
  assert.notEqual(run(line,[f.remote,f.remote + "-other"]).status,0);
  assert.notEqual(run(line,[f.remote + "-other",f.remote]).status,0);
  assert.notEqual(run(line,[f.remote,f.remote],{ ...policy, CREW_GIT_PUSH_TARGET: f.zero }).status,0);
  assert.notEqual(run(line,[f.remote,f.remote],{ ...policy, CREW_GIT_PUSH_JOB_ID: "main" }).status,0);
});
