import { createPrivateKey } from "node:crypto";
import { constants } from "node:fs";
import { open,readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { ApnsClient,apnsSettingsSchema } from "./apns.ts";
import { JobNotificationDelivery } from "./job-notification-delivery.ts";
import { MemberStore } from "./store.ts";

export async function loadApnsClient(settingsPath:string){
  const contents=await readFile(settingsPath);
  if(contents.length>65536)throw new Error("Invalid APNs settings");
  const settings=apnsSettingsSchema.parse(JSON.parse(contents.toString("utf8")));
  if(!isAbsolute(settings.keyFile))throw new Error("APNs signing key path must be absolute");
  const file=await open(settings.keyFile,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const stat=await file.stat();
    if(!stat.isFile() || stat.size>16384 || (stat.mode&0o077)!==0 || (stat.uid!==process.getuid?.() && stat.uid!==0))throw new Error("APNs signing key must be an operator-owned private file");
    return new ApnsClient(settings,createPrivateKey(await file.readFile()));
  }finally{await file.close();}
}

async function main(){
  const [settingsPath,...extra]=process.argv.slice(2);
  if(!settingsPath || extra.length || !process.env.BIRBCREW_DATABASE_URL)throw new Error("Use notification-worker.ts APNS_SETTINGS with BIRBCREW_DATABASE_URL");
  const apns=await loadApnsClient(settingsPath),pool=new Pool({connectionString:process.env.BIRBCREW_DATABASE_URL,max:4,connectionTimeoutMillis:5000,statement_timeout:15000});
  pool.on("error",()=>{});
  const stop=new AbortController(),shutdown=()=>stop.abort();process.on("SIGINT",shutdown);process.on("SIGTERM",shutdown);
  try{
    const store=new MemberStore(pool);await store.migrate();const delivery=new JobNotificationDelivery(store,apns);
    while(!stop.signal.aborted){
      let sleepMs=1000;
      try{if(await delivery.tick())sleepMs=0;}
      catch{process.stderr.write("Notification delivery paused; retrying local service access.\n");sleepMs=5000;}
      if(sleepMs)await delay(sleepMs,undefined,{signal:stop.signal}).catch(()=>{});
    }
  }finally{process.removeListener("SIGINT",shutdown);process.removeListener("SIGTERM",shutdown);await pool.end();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(()=>{process.stderr.write("Notification worker failed; check local database access and APNs settings/key permissions.\n");process.exitCode=1;});
}
