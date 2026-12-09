import { sign, type KeyObject } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";
import { z } from "zod";
import { pushRegistrationSchema } from "@birbcrew/client/contract";
import { notificationText,type NotificationKind } from "./job-notifications.ts";

export const apnsDestinationSchema=pushRegistrationSchema.pick({topic:true,environment:true});
export const apnsSettingsSchema=z.strictObject({teamId:z.string().regex(/^[A-Z0-9]{10}$/),keyId:z.string().regex(/^[A-Z0-9]{10}$/),
  keyFile:z.string().min(1),destinations:z.array(apnsDestinationSchema).min(1).max(4)})
  .refine(value=>new Set(value.destinations.map(d=>d.topic+":"+d.environment)).size===value.destinations.length);
export const apnsHintSchema=z.strictObject({version:z.literal(1),serverId:z.uuid(),deviceId:z.uuid(),jobId:z.uuid(),notificationId:z.uuid()});
export type ApnsHint=z.infer<typeof apnsHintSchema>;
export type ApnsFailure="transport"|"throttled"|"server_error"|"invalid_registration"|"provider_rejected"|"malformed_response";
export type ApnsResult={kind:"delivered"}|{kind:"retry";failure:ApnsFailure;afterMs:number}|
  {kind:"failed";failure:ApnsFailure;invalidatedAt?:number};
const rejection=z.object({reason:z.string().max(128),timestamp:z.number().int().nonnegative().max(8640000000000000).optional()});

/** Each request owns its bounded TLS session. Only the two Apple origins are
 * reachable in production; tests inject an owned HTTP/2 session factory. */
export class ApnsClient {
  private readonly settings:z.infer<typeof apnsSettingsSchema>;
  private readonly key:KeyObject;
  private jwt:{value:string;created:number}|undefined;
  private readonly session:(origin:string)=>ClientHttp2Session;
  constructor(settings:unknown,key:KeyObject,session:(origin:string)=>ClientHttp2Session=origin=>connect(origin)){
    this.settings=apnsSettingsSchema.parse(settings);this.key=key;this.session=session;
    if(key.type!=="private" || key.asymmetricKeyType!=="ec" || key.asymmetricKeyDetails?.namedCurve!=="prime256v1")throw new Error("APNs requires a P-256 signing key");
  }
  private authorization(now:number){
    if(!this.jwt || now<this.jwt.created || now-this.jwt.created>=50*60){
      const header=Buffer.from(JSON.stringify({alg:"ES256",kid:this.settings.keyId})).toString("base64url");
      const claims=Buffer.from(JSON.stringify({iss:this.settings.teamId,iat:now})).toString("base64url");
      const input=header+"."+claims;
      this.jwt={created:now,value:input+"."+sign("sha256",Buffer.from(input),{key:this.key,dsaEncoding:"ieee-p1363"}).toString("base64url")};
    }
    return this.jwt.value;
  }
  async send(input:z.infer<typeof pushRegistrationSchema>,hint:ApnsHint,kind:NotificationKind):Promise<ApnsResult>{
    const registration=pushRegistrationSchema.parse(input),value=apnsHintSchema.parse(hint);
    if(!this.settings.destinations.some(d=>d.topic===registration.topic && d.environment===registration.environment))return {kind:"failed",failure:"provider_rejected"};
    const payload=JSON.stringify({aps:{alert:{title:"Crew",body:notificationText[kind]},sound:"default"},crew:value});
    const now=Math.floor(Date.now()/1000),authorization=this.authorization(now);
    const origin=registration.environment==="production"?"https://api.push.apple.com":"https://api.sandbox.push.apple.com";
    return new Promise(resolve=>{
      let settled=false,session:ClientHttp2Session|undefined,request:ReturnType<ClientHttp2Session["request"]>|undefined;
      const finish=(result:ApnsResult)=>{
        if(settled)return;settled=true;clearTimeout(timeout);request?.close();session?.destroy();resolve(result);
      };
      const timeout=setTimeout(()=>finish({kind:"retry",failure:"transport",afterMs:30_000}),10_000);
      try{
        session=this.session(origin);session.on("error",()=>finish({kind:"retry",failure:"transport",afterMs:30_000}));
        session.on("goaway",()=>finish({kind:"retry",failure:"transport",afterMs:30_000}));
        request=session.request({":method":"POST",":path":"/3/device/"+registration.token,
          authorization:"bearer "+authorization,"apns-topic":registration.topic,"apns-push-type":"alert","apns-priority":"10",
          "apns-id":value.notificationId,"apns-collapse-id":value.jobId,"apns-expiration":String(now+86400),"content-type":"application/json"});
        let status=0,size=0;const chunks:Buffer[]=[];
        request.on("response",headers=>{status=Number(headers[":status"]);});
        request.on("error",()=>finish({kind:"retry",failure:"transport",afterMs:30_000}));
        request.on("aborted",()=>finish({kind:"retry",failure:"transport",afterMs:30_000}));
        request.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>8192)finish({kind:"failed",failure:"malformed_response"});else chunks.push(chunk);});
        request.on("end",()=>{
          if(status===200)return finish({kind:"delivered"});
          if(status>=500 && status<=599)return finish({kind:"retry",failure:"server_error",afterMs:15*60_000});
          if(status===429)return finish({kind:"retry",failure:"throttled",afterMs:60_000});
          let parsed:z.infer<typeof rejection>;
          try{parsed=rejection.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));}
          catch{return finish({kind:"failed",failure:"malformed_response"});}
          if(status===403 && parsed.reason==="ExpiredProviderToken"){
            this.jwt=undefined;return finish({kind:"retry",failure:"provider_rejected",afterMs:60_000});
          }
          if(status===410 && parsed.reason==="Unregistered" && parsed.timestamp!==undefined)return finish({kind:"failed",failure:"invalid_registration",invalidatedAt:parsed.timestamp});
          if(status===400 && (parsed.reason==="BadDeviceToken" || parsed.reason==="DeviceTokenNotForTopic"))return finish({kind:"failed",failure:"invalid_registration"});
          finish({kind:"failed",failure:"provider_rejected"});
        });
        request.end(payload);
      }catch{finish({kind:"retry",failure:"transport",afterMs:30_000});}
    });
  }
}
