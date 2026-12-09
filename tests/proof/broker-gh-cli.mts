import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

import deploymentPins from "../../deploy/vm/pins.json" with { type: "json" };

/** Verified release bytes only; no account configuration or login. */
export async function pinnedGitHubCli() {
  const architecture=z.enum(["arm64","amd64"]).parse(process.arch === "x64" ? "amd64" : process.arch);
  const directory=await mkdtemp(join(tmpdir(),"crew-pinned-gh-")),pin=deploymentPins.tools.github,selected=pin.archives[architecture];
  try {
    const name=`gh_${pin.version}_linux_${architecture}`,archive=join(directory,"gh.tar.gz");
    const cache=new URL("../../.proof/pinned-gh/",import.meta.url);await mkdir(cache,{recursive:true,mode:0o700});
    const cached=new URL(`${name}.tar.gz`,cache);
    let bytes:Buffer;
    try {bytes=await readFile(cached);} catch(error) {
      if(!(error instanceof Error && "code" in error && error.code==="ENOENT"))throw error;
      const response=await fetch(selected.url,{signal:AbortSignal.timeout(60000)});
      assert.equal(response.status,200);bytes=Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length,selected.bytes);assert.equal(createHash("sha256").update(bytes).digest("hex"),selected.sha256);
      await writeFile(cached,bytes,{mode:0o600,flag:"wx"}).catch(error=>{if(!(error instanceof Error && "code" in error && error.code==="EEXIST"))throw error;});
    }
    assert.equal(bytes.length,selected.bytes);assert.equal(createHash("sha256").update(bytes).digest("hex"),selected.sha256);
    await writeFile(archive,bytes,{mode:0o600});
    execFileSync("tar",["-xzf",archive,"-C",directory,"--no-same-owner","--no-same-permissions",`${name}/bin/gh`],{env:{PATH:"/usr/bin:/bin"},timeout:10000});
    const gh=await readFile(join(directory,name,"bin/gh"));
    return { binary: gh, evidence: { version: pin.version, archiveSha256: selected.sha256,
      binarySha256: createHash("sha256").update(gh).digest("hex") } };
  } finally { await rm(directory,{recursive:true,force:true}); }
}
