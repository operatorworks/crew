import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

const release = {
  arm64: { name:"arm64",sha256:"5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67",size:13734973 },
  x64: { name:"amd64",sha256:"a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033",size:15101741 },
};


/** Verified release bytes only; no account configuration or login. */
export async function pinnedGitHubCli() {
  const directory=await mkdtemp(join(tmpdir(),"crew-pinned-gh-")),selected=release[z.enum(["arm64","x64"]).parse(process.arch)];
  try {
    const name=`gh_2.106.0_linux_${selected.name}`,archive=join(directory,"gh.tar.gz");
    const cache=new URL("../../.proof/pinned-gh/",import.meta.url);await mkdir(cache,{recursive:true,mode:0o700});
    const cached=new URL(`${name}.tar.gz`,cache);
    let bytes:Buffer;
    try {bytes=await readFile(cached);} catch(error) {
      if(!(error instanceof Error && "code" in error && error.code==="ENOENT"))throw error;
      const response=await fetch(`https://github.com/cli/cli/releases/download/v2.106.0/${name}.tar.gz`,{signal:AbortSignal.timeout(60000)});
      assert.equal(response.status,200);bytes=Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length,selected.size);assert.equal(createHash("sha256").update(bytes).digest("hex"),selected.sha256);
      await writeFile(cached,bytes,{mode:0o600,flag:"wx"}).catch(error=>{if(!(error instanceof Error && "code" in error && error.code==="EEXIST"))throw error;});
    }
    assert.equal(bytes.length,selected.size);assert.equal(createHash("sha256").update(bytes).digest("hex"),selected.sha256);
    await writeFile(archive,bytes,{mode:0o600});
    execFileSync("tar",["-xzf",archive,"-C",directory,"--no-same-owner","--no-same-permissions",`${name}/bin/gh`],{env:{PATH:"/usr/bin:/bin"},timeout:10000});
    const gh=await readFile(join(directory,name,"bin/gh"));
    return { binary: gh, evidence: { version: "2.106.0", archiveSha256: selected.sha256,
      binarySha256: createHash("sha256").update(gh).digest("hex") } };
  } finally { await rm(directory,{recursive:true,force:true}); }
}
