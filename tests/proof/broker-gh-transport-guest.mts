import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

/** Fixed real-CLI transport probe. Its socket never forwards a request. */
export async function githubCliTransport() {
  const directory=await mkdtemp("/run/crew-gh-transport-"),socket=join(directory,"api.sock"),token="fixture_transport_only_token_123456";
  let observed:{method:string|undefined;path:string|undefined;host:string|undefined;authorizationScheme:string;version:string|string[]|undefined}|undefined;
  const server=createServer((request,reply)=>{
    const authorization=request.headers.authorization;
    observed={method:request.method,path:request.url,host:request.headers.host,authorizationScheme:authorization===`token ${token}`?"token":authorization===`Bearer ${token}`?"Bearer":"unexpected",version:request.headers["x-github-api-version"]};
    request.resume();reply.writeHead(200,{"Content-Type":"application/json"});reply.end('{"id":1,"login":"fixture"}');
  });
  try {
    await writeFile(join(directory,"config.yml"),`http_unix_socket: ${JSON.stringify(socket)}\n`,{mode:0o600});
    server.listen(socket);await once(server,"listening");
    await promisify(execFile)("/usr/bin/gh",["api","--hostname","github.com","--method","GET","--silent","-H","Accept: application/vnd.github+json","-H","X-GitHub-Api-Version: 2026-03-10","user"],
      {env:{PATH:"/usr/bin:/bin",HOME:directory,XDG_CONFIG_HOME:directory,GH_CONFIG_DIR:directory,GH_TOKEN:token,GH_HOST:"github.com",GH_PROMPT_DISABLED:"1",GH_PAGER:"/bin/cat",GH_NO_UPDATE_NOTIFIER:"1",GH_NO_EXTENSION_UPDATE_NOTIFIER:"1",GH_TELEMETRY:"disabled",DO_NOT_TRACK:"1",GOTELEMETRY:"off",LANG:"C.UTF-8",TZ:"UTC"},timeout:10000,killSignal:"SIGKILL",maxBuffer:8192});
    assert.ok(observed);assert.equal(observed.method,"GET");assert.equal(observed.path,"/user");assert.equal(observed.host,"api.github.com");assert.notEqual(observed.authorizationScheme,"unexpected");assert.equal(observed.version,"2026-03-10");
    process.stderr.write(JSON.stringify({event:"owned_gh_transport",...observed})+"\n");return observed;
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(directory,{recursive:true,force:true});}
}
