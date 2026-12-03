import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const helper = fileURLToPath(new URL("../../.proof/bin/job-git-credential",import.meta.url));
const token = "fixture_only_git_credential_not_a_live_token", repository = "crew-fixture/repository";
const description = `protocol=https\nhost=github.com\npath=${repository}.git\nusername=x-access-token\n\n`;
const environment = { CREW_GIT_REPOSITORY: repository, CREW_GIT_TOKEN: token };

test("the credential helper releases only the supplied synthetic token for the exact prepared GitHub path", () => {
  for (const input of [description,description.replace(".git\n",".git/\n"),description.replace("\n\n","\nwwwauth[]=Basic realm=GitHub\ncapability[]=authtype\n\n")]) {
    const result = spawnSync(helper,["get"],{ input, env: environment, encoding: "utf8" });
    assert.equal(result.status,0,result.stderr); assert.equal(result.stdout,`username=x-access-token\npassword=${token}\n\n`); assert.equal(result.stderr,"");
  }
});

test("another host, repository, scheme or identity cannot receive the token", () => {
  for (const input of [description.replace("github.com","attacker.invalid"),description.replace("https","http"),description.replace("repository.git","other.git"),
    description.replace("x-access-token","another-user"),description.replace(`path=${repository}.git\n`,""),description.replace("host=github.com","host=github.com:443"),
    description.replace("\n\n","\nhost=github.com\n\n"),description.replace("\n\n","\nurl=https://attacker.invalid/\n\n"),
    description.replace("\n\n","\npassword=injected\n\n"),Buffer.concat([Buffer.from(description.slice(0,-2)),Buffer.from([0,10,10])]),"x".repeat(10000)]) {
    const result = spawnSync(helper,["get"],{ input, env: environment, encoding: "utf8" });
    assert.notEqual(result.status,0); assert.equal(result.stdout,""); assert.equal(result.stderr.includes(token),false);
  }
  for (const env of [{ ...environment, CREW_GIT_REPOSITORY: "../repository" },{ ...environment, CREW_GIT_TOKEN: "bad\npassword=leaked" },{}]) {
    const result = spawnSync(helper,["get"],{ input: description, env, encoding: "utf8" }); assert.notEqual(result.status,0); assert.equal(result.stdout,"");
  }
});

test("capability discovery and cache notifications never emit or discover credentials", () => {
  const capability = spawnSync(helper,["capability"],{ env: {}, encoding: "utf8" }); assert.equal(capability.status,0); assert.equal(capability.stdout,"version 0\n");
  for (const action of ["store","erase"]) {
    const result = spawnSync(helper,[action],{ input: description.replace("\n\n",`\npassword=${token}\n\n`), env: {}, encoding: "utf8" });
    assert.equal(result.status,0); assert.equal(result.stdout,""); assert.equal(result.stderr,"");
  }
});

test("actual Git uses the scoped helper without consulting profiles, prompting or creating a credential cache", async t => {
  const directory = await mkdtemp(join(tmpdir(),"crew-git-credential-")); t.after(() => rm(directory,{ recursive: true, force: true }));
  const env = { ...environment, PATH: "/usr/bin:/bin", HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false", GIT_TERMINAL_PROMPT: "0" };
  const args = ["-c","credential.helper=","-c",`credential.helper=${helper}`,"-c","credential.useHttpPath=true","-c","credential.username=x-access-token","credential"];
  const invoke = (action: string,input: string) => spawnSync("/usr/bin/git",[...args,action],{ cwd: directory, env, input, encoding: "utf8" });
  const result = invoke("fill",`url=https://github.com/${repository}.git\n\n`);
  assert.equal(result.status,0,result.stderr); assert.ok(result.stdout.includes(`password=${token}\n`)); assert.ok(result.stdout.includes(`path=${repository}.git\n`));
  assert.equal(invoke("approve",result.stdout).status,0); assert.equal(invoke("reject",result.stdout).status,0);
  const wrong = invoke("fill","url=https://github.com/foreign/repository.git\n\n"); assert.notEqual(wrong.status,0); assert.equal(wrong.stdout,""); assert.equal(wrong.stderr.includes(token),false);
  assert.deepEqual(await readdir(directory),[]);
});
