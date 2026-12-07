import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { z } from "zod";
import { JobController,codingJobActivities } from "./job-activities.ts";
import { runtimeClientConfiguration } from "./job-runtime-client.ts";
import { brokerClientConfiguration } from "./job-broker-api-contract.ts";
import { JobWatchController } from "./job-watch-controller.ts";
import { openCodingBackends } from "./coding-backends.ts";
import { codingGoProfiles } from "./job-profiles.ts";
import { GoCredentialFile,goModelIdSchema } from "./go-models.ts";
import { ModelCatalog } from "./model-catalog.ts";
import { MemberStore } from "./store.ts";
import { temporalSettings } from "./temporal-config.ts";
import { runCodingWorker } from "./worker.ts";

const absolute=z.string().startsWith("/");
export const codingServiceConfiguration=z.strictObject({version:z.literal(1),installationId:z.uuid(),directory:absolute,helper:absolute,
  runtime:runtimeClientConfiguration,broker:brokerClientConfiguration,
  go:z.strictObject({account:z.string().min(1).max(256),credentialFile:absolute.optional(),
    models:z.array(goModelIdSchema).max(2).refine(models=>new Set(models).size===models.length)}),heartbeat:absolute.optional()});

export async function readCodingServiceConfiguration(path:string){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>65536 || (stat.mode&0o022)!==0 || (stat.uid!==0 && stat.uid!==process.getuid?.()))throw new Error("Invalid protected coding configuration");
    const buffer=Buffer.alloc(65537),{bytesRead}=await file.read(buffer,0,buffer.length,0);
    if(bytesRead>65536)throw new Error("Coding configuration exceeds its limit");
    return codingServiceConfiguration.parse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buffer.subarray(0,bytesRead))));
  }finally{await file.close();}
}

async function main(){
  const [path,...extra]=process.argv.slice(2);
  if(!path || extra.length || !process.env.BIRBCREW_DATABASE_URL)throw new Error("Use coding-worker.ts CONFIG with BIRBCREW_DATABASE_URL");
  const configuration=await readCodingServiceConfiguration(path),backends=await openCodingBackends(configuration);
  const pool=new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL,max:12,connectionTimeoutMillis:5000,statement_timeout:15000});
  pool.on("error",()=>{});
  const store=new MemberStore(pool),source=new GoCredentialFile(configuration.go.credentialFile);
  // Missing or inaccessible credentials disable models while controls and
  // reconciliation remain available. No ambient credential source is used.
  const credentials={read:()=>source.read().catch(()=>undefined)};
  const catalog=new ModelCatalog(store,configuration.go.account,configuration.go.models,credentials);
  const stop=new AbortController(),shutdown=()=>stop.abort();process.on("SIGINT",shutdown);process.on("SIGTERM",shutdown);
  let timer:ReturnType<typeof setInterval>|undefined,refreshing=false,pendingRefresh:Promise<void>|undefined;
  const refresh=async()=>{
    if(refreshing || stop.signal.aborted)return;
    refreshing=true;
    try{await catalog.refresh();}catch{process.stderr.write("Coding model readiness refresh is unavailable.\n");}
    finally{refreshing=false;}
  };
  try{
    await store.migrate();await refresh();timer=setInterval(()=>{if(!refreshing)pendingRefresh=refresh();},5*60_000);
    const controller=new JobController({installationId:configuration.installationId,directory:configuration.directory,helper:configuration.helper},
      {store,runtime:backends.runtime,effects:backends.effects,profile:codingGoProfiles({store,account:configuration.go.account,credentials})});
    await runCodingWorker({store,temporal:temporalSettings(process.env),activities:codingJobActivities(controller),
      watch:new JobWatchController(store,backends.broker),heartbeat:configuration.heartbeat,signal:stop.signal});
  }finally{clearInterval(timer);process.removeListener("SIGINT",shutdown);process.removeListener("SIGTERM",shutdown);await pendingRefresh;await pool.end();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{process.stderr.write("Coding worker failed; check protected configuration, backend identity and local service access.\n");process.exitCode=1;});
}
