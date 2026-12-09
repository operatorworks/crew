import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { pinnedGitHubCli } from "./broker-gh-cli.mts";
import { githubWatchBinding } from "../../src/service/job-github-watch-contract.ts";


/** An owned HTTPS receiver for the fixed production endpoint. It never forwards
 * a request or uses operator authentication. The actual pinned CLI is unmodified. */
export async function githubReadWitness() {
  const directory=await mkdtemp(join(tmpdir(),"crew-github-read-witness-"));
  try {
    const cli=await pinnedGitHubCli(),gh=cli.binary;
    const key=join(directory,"key.pem"),certificate=join(directory,"certificate.pem");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-keyout",key,"-out",certificate,"-subj","/CN=api.github.com",
      "-addext","subjectAltName=DNS:api.github.com","-addext","basicConstraints=critical,CA:TRUE","-addext","keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign","-addext","extendedKeyUsage=serverAuth"],{env:{PATH:"/usr/bin:/bin"},stdio:"ignore",timeout:10000});
    const pem=await readFile(certificate),token="fixture_"+randomUUID().replaceAll("-",""),seen:string[]=[],refused:string[]=[],tlsFailures:string[]=[];
    const now=new Date().toISOString(),principal={id:1,login:"fixture"};
    const body="Untrusted local issue é 🪶\n"+"\u0001".repeat(60000)+"tail";
    const issue={id:3,number:1,state:"open",title:"Owned TLS issue witness",body,user:principal,html_url:"https://github.com/fixture/repository/issues/1",created_at:now,updated_at:now};
    const responses:Record<string,unknown>={"/user":principal,"/repos/fixture/repository":{id:2,full_name:"fixture/repository",html_url:"https://github.com/fixture/repository",default_branch:"main"},"/repos/fixture/repository/issues/1":issue};
    let missingHead:string|null=null;const publicationReads:string[]=[];
    const watches=new Map<string,{binding:z.infer<typeof githubWatchBinding>;pull:unknown}>(),watchFeeds=new Set<string>();
    let barrier:{expected:number;replies:Map<string,()=>void>;observed:ReturnType<typeof Promise.withResolvers<void>>}|null=null;
    const server=createServer({key:await readFile(key),cert:pem},(request,reply)=>{
      const path=request.url ?? "";
      const selected=new URL(path,"https://api.github.com"),watch=[...watches.values()].find(value=>{
        const base=`/repos/${value.binding.repository.owner}/${value.binding.repository.name}`,pull=`${base}/pulls/${value.binding.registration.number}`;
        return selected.pathname===pull || selected.pathname.startsWith(pull+"/") || selected.pathname===`${base}/issues/${value.binding.registration.number}/comments` || selected.pathname.startsWith(base+"/commits/");
      });
      let watchResponse:unknown,watchFeed:string|null=null;
      if(watch){
        const base=`/repos/${watch.binding.repository.owner}/${watch.binding.repository.name}`,pull=`${base}/pulls/${watch.binding.registration.number}`;
        const routes:Record<string,{feed:string;body:unknown}>={
          [pull]:{feed:"pull",body:watch.pull},[pull+"/reviews"]:{feed:"reviews",body:[]},[pull+"/comments"]:{feed:"inline",body:[]},
          [`${base}/issues/${watch.binding.registration.number}/comments`]:{feed:"conversation",body:[]},
          [`${base}/commits/${"a".repeat(40)}/check-runs`]:{feed:"checks",body:{total_count:0,check_runs:[]}},
          [`${base}/commits/${"a".repeat(40)}/statuses`]:{feed:"statuses",body:[]}};
        const route=routes[selected.pathname];if(route && (!selected.searchParams.has("page") || selected.searchParams.get("page")==="1")){watchResponse=route.body;watchFeed=route.feed;watchFeeds.add(route.feed);}
      }
      if(request.method!=="GET" || request.headers.host!=="api.github.com" || request.headers.authorization!==`Bearer ${token}` ||
          request.headers["x-github-api-version"]!=="2026-03-10" || (!(path in responses) && watchResponse===undefined)) {
        refused.push(`${request.method} ${path}`);request.resume();reply.writeHead(403);reply.end();return;
      }
      seen.push(path);
      const respond=()=>{reply.writeHead(path === missingHead ? 404 : 200,{"Content-Type":"application/json"});reply.end(JSON.stringify(watchResponse??responses[path]));};
      if(barrier && watch && watchFeed==="pull"){
        assert.equal(barrier.replies.has(watch.binding.jobId),false);barrier.replies.set(watch.binding.jobId,respond);
        if(barrier.replies.size===barrier.expected)barrier.observed.resolve();return;
      }
      respond();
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
      evidence:cli.evidence,
      holdWatchReads(expected:number){
        assert.equal(barrier,null);const held={expected:z.int().positive().max(4).parse(expected),replies:new Map<string,()=>void>(),observed:Promise.withResolvers<void>()};barrier=held;
        return {async observed(){let timer:ReturnType<typeof setTimeout>|undefined;
          try{await Promise.race([held.observed.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${held.expected} actual watch requests did not reach the owned receiver`)),15000);})]);}
          finally{clearTimeout(timer);}},
          release(){if(barrier!==held)return;barrier=null;for(const respond of held.replies.values())respond();}};
      },
      watch(binding:unknown){
        const value=githubWatchBinding.parse(binding),repository={id:value.registration.repositoryId,full_name:`${value.repository.owner}/${value.repository.name}`};
        watches.set(value.jobId,{binding:value,pull:{id:value.registration.id,number:value.registration.number,node_id:value.registration.nodeId,state:"open",draft:true,
          title:"Owned Root watch",body:"Untrusted controlled remote content",user:{id:123,login:"fixture-principal"},
          head:{ref:value.head,sha:"a".repeat(40),repo:repository},base:{ref:value.base,sha:"b".repeat(40),repo:repository},
          html_url:`https://github.com/${repository.full_name}/pull/${value.registration.number}`,created_at:now,updated_at:now,merged_at:null}});
      },
      verify(){assert.deepEqual(tlsFailures,[]);assert.deepEqual(refused,[]);
        if(watches.size){assert.deepEqual([...watchFeeds].sort(),["checks","conversation","inline","pull","reviews","statuses"]);return {actualPinnedCli:true,ownedHttpsOnly:true,reads:seen.length,writes:0,watchFeeds:6};}
        assert.equal(publicationReads.length,5);assert.deepEqual(seen,["/user","/repos/fixture/repository","/repos/fixture/repository/issues/1",...publicationReads]);return {actualPinnedCli:true,ownedHttpsOnly:true,reads:seen.length,writes:0,publicationObservationRead:true};},
      async close(){process.stderr.write(JSON.stringify({event:"owned_github_witness_summary",seen,refused,tlsFailures})+"\n");server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));await rm(directory,{recursive:true,force:true});}};
  } catch(error) {await rm(directory,{recursive:true,force:true});throw error;}
}
