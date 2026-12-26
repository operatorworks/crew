import {readFile} from "node:fs/promises";
import {request} from "node:https";
import {z} from "zod";
import {imageActions} from "@birbcrew/client/contract";
import {canonicalDigest} from "./canonical-json.ts";
import type {MemberStore} from "./store.ts";

export const sourceId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const config=z.array(z.strictObject({
  id:sourceId,backend:sourceId,origin:z.url(),ca:z.string(),certificate:z.string(),key:z.string(),
  scope:z.union([z.literal("shared"),z.array(z.string().min(1).max(256)).max(256)]),
})).max(64);
const catalog=z.strictObject({
  version:z.literal(1),complete:z.boolean(),models:z.array(z.strictObject({
    id:sourceId,label:z.string().min(1).max(256).regex(/^[^\p{C}]+$/u),state:z.enum(["ready","preparing","unavailable"]),
    reason:z.enum(["unqualified","verifying","verification_failed","backend_unavailable"]).optional(),
    actions:z.object({generate:imageActions.shape.generate,edit:imageActions.shape.edit}).optional(),
  })).max(64),
});
export type ImageSource = Awaited<ReturnType<typeof sources>>[number];
export async function sources(path:string) {
  const values=config.parse(JSON.parse(await readFile(path,"utf8")));
  if(new Set(values.map(v=>v.id)).size!==values.length)throw Error("duplicate image source");
  return Promise.all(values.map(async v=>{
    const url=new URL(v.origin);
    if(url.protocol!=="https:" || url.origin!==v.origin)throw Error("invalid source origin");
    const [ca,cert,key]=await Promise.all([v.ca,v.certificate,v.key].map(p=>readFile(p)));
    return {...v,tls:{ca,cert,key,minVersion:"TLSv1.3" as const,rejectUnauthorized:true}};
  }));
}

export async function exchange(source:ImageSource,method:string,path:string,headers:Record<string,string>={},
  body?:Buffer,limit=262144):Promise<Buffer> {
  return new Promise((resolve,reject)=>{
    const req=request(new URL(path,source.origin),{...source.tls,method,headers:{...headers,"content-length":body?.length??0},
      signal:AbortSignal.timeout(5000)},res=>{
      let length=0;
      const chunks:Buffer[]=[];
      res.on("error",reject);
      res.on("data",(chunk:Buffer)=>{
        length+=chunk.length;
        if(length>limit){req.destroy(Error("oversized reply"));return;}
        chunks.push(chunk);
      });
      res.on("end",()=>res.statusCode===200 && res.complete ? resolve(Buffer.concat(chunks)) : reject(Error("source refused")));
    });
    req.on("error",reject);
    req.end(body);
  });
}

export async function configureSources(store:MemberStore,configured:ImageSource[]) {
  await store.transaction(async db=>{
    await db.query("UPDATE birbcrew_ts.image_sources SET configured=false");
    await db.query("UPDATE birbcrew_ts.image_models SET seen_at=NULL");
    for(const s of configured)await db.query(`INSERT INTO birbcrew_ts.image_sources VALUES($1,$2,$3,true)
      ON CONFLICT(source_id) DO UPDATE SET shared=excluded.shared,owner_ids=excluded.owner_ids,configured=true`,
      [s.id,s.scope==="shared",s.scope==="shared"?[]:s.scope]);
  });
}

export async function poll(store:MemberStore,source:ImageSource) {
  await store.transaction(async db=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["image-poll:"+source.id]);
    const snap=catalog.parse(JSON.parse((await exchange(source,"GET","/v1/catalog")).toString()));
    const seen=new Set<string>();
    for(const model of snap.models) {
      if(seen.has(model.id) || Buffer.byteLength(model.label)>256)throw Error("invalid model identity");
      seen.add(model.id);
      const actions=model.actions??{};
      if(model.state==="ready" && !Object.keys(actions).length)throw Error("no ready actions");
      for(const [name,a] of Object.entries(actions)){
        const sizes=new Set(a.dimensions.map(d=>d.width+"x"+d.height));
        if(sizes.size!==a.dimensions.length || a.dimensions.some(d=>d.width*d.height>4194304)
          || !sizes.has(a.defaults.width+"x"+a.defaults.height) || (name==="edit")!==!!a.inputs
          || (a.inputs && a.inputs.min>a.inputs.max))throw Error("invalid action");
        for(const key of ["steps","seed"] as const){
          const range=a[key],value=a.defaults[key];
          if(range ? value===undefined || value<range.min || value>range.max || range.max>(key==="steps"?1000:0xffffffff)
            || range.min<(key==="steps"?1:0) : value!==undefined)throw Error("invalid defaults");
        }
      }
      await db.query(`INSERT INTO birbcrew_ts.image_models(source_id,backend_id,model_id,label,state,reason,actions,revision,seen_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()) ON CONFLICT(source_id,backend_id,model_id)
        DO UPDATE SET label=excluded.label,state=excluded.state,reason=excluded.reason,actions=excluded.actions,
        revision=excluded.revision,seen_at=excluded.seen_at`,[source.id,source.backend,model.id,model.label,model.state,
        model.reason??null,actions,canonicalDigest(actions)]);
    }
    if(snap.complete)await db.query(`UPDATE birbcrew_ts.image_models SET state='offline',seen_at=NULL
      WHERE source_id=$1 AND (backend_id<>$2 OR NOT model_id=ANY($3))`,[source.id,source.backend,[...seen]]);
  });
}
