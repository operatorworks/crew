import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";

const release = {
  arm64: { name:"arm64",sha256:"5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67",size:13734973 },
  x64: { name:"amd64",sha256:"a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033",size:15101741 },
};

/** An owned HTTPS receiver for the fixed production endpoint. It never forwards
 * a request or uses operator authentication. The actual pinned CLI is unmodified. */
export async function githubReadWitness() {
  const directory=await mkdtemp(join(tmpdir(),"crew-github-read-witness-")),selected=release[z.enum(["arm64","x64"]).parse(process.arch)];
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
    const key=join(directory,"key.pem"),certificate=join(directory,"certificate.pem");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,"-out",certificate,"-subj","/CN=api.github.com",
      "-addext","subjectAltName=DNS:api.github.com","-addext","basicConstraints=critical,CA:TRUE","-addext","keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign","-addext","extendedKeyUsage=serverAuth"],{env:{PATH:"/usr/bin:/bin"},stdio:"ignore",timeout:10000});
    const pem=await readFile(certificate),token="fixture_"+randomUUID().replaceAll("-",""),seen:string[]=[],refused:string[]=[],tlsFailures:string[]=[];
    const now=new Date().toISOString(),principal={id:1,login:"fixture"};
    const body="Untrusted local issue é 🪶\n"+"\u0001".repeat(60000)+"tail";
    const issue={id:3,number:1,state:"open",title:"Owned TLS issue witness",body,user:principal,html_url:"https://github.com/fixture/repository/issues/1",created_at:now,updated_at:now};
    const responses:Record<string,unknown>={"/user":principal,"/repos/fixture/repository":{id:2,full_name:"fixture/repository",html_url:"https://github.com/fixture/repository",default_branch:"main"},"/repos/fixture/repository/issues/1":issue};
    let missingHead:string|null=null;const publicationReads:string[]=[];
    const server=createServer({key:await readFile(key),cert:pem},(request,reply)=>{
      const path=request.url ?? "";
      if(request.method!=="GET" || request.headers.host!=="api.github.com" || request.headers.authorization!==`Bearer ${token}` ||
          request.headers["x-github-api-version"]!=="2026-03-10" || !(path in responses)) {
        refused.push(`${request.method} ${path}`);request.resume();reply.writeHead(403);reply.end();return;
      }
      seen.push(path);reply.writeHead(path === missingHead ? 404 : 200,{"Content-Type":"application/json"});reply.end(JSON.stringify(responses[path]));
    });
    server.on("tlsClientError",error=>{tlsFailures.push("code" in error ? String(error.code) : error.name);});
    server.listen(0,"127.0.0.1");await once(server,"listening");const address=server.address();assert.ok(address && typeof address!=="string");
    return {gh,certificate:pem,token,body,mapping:{"api.github.com:443":`127.0.0.1:${address.port}`},
      publicationRead(jobId:string,commit:string) {
        z.uuid().parse(jobId);z.string().regex(/^[a-f0-9]{40}$/).parse(commit);assert.equal(missingHead,null);
        const head=`codex/crew-${jobId}`,basePath="/repos/fixture/repository/git/ref/heads/main";
        missingHead=`/repos/fixture/repository/git/ref/heads/${head}`;
        const query=new URLSearchParams({state:"all",head:`fixture:${head}`,base:"main",sort:"created",direction:"asc",per_page:"100",page:"1"}),scan=`/repos/fixture/repository/pulls?${query}`;
        responses[missingHead]={message:"Owned job branch is absent"};responses[basePath]={ref:"refs/heads/main",object:{type:"commit",sha:commit}};responses[scan]=[];
        publicationReads.push("/user","/repos/fixture/repository",missingHead,basePath,scan);
      },
      evidence:{version:"2.106.0",archiveSha256:selected.sha256,binarySha256:createHash("sha256").update(gh).digest("hex")},
      verify(){assert.deepEqual(tlsFailures,[]);assert.deepEqual(refused,[]);assert.equal(publicationReads.length,5);assert.deepEqual(seen,["/user","/repos/fixture/repository","/repos/fixture/repository/issues/1",...publicationReads]);return {actualPinnedCli:true,ownedHttpsOnly:true,reads:seen.length,writes:0,publicationObservationRead:true};},
      async close(){process.stderr.write(JSON.stringify({event:"owned_github_witness_summary",seen,refused,tlsFailures})+"\n");server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(directory,{recursive:true,force:true});}};
  } catch(error) {await rm(directory,{recursive:true,force:true});throw error;}
}
