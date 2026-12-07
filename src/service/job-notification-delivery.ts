import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pushRegistrationSchema, notificationKindSchema } from "@birbcrew/client/contract";
import { apnsHintSchema, type ApnsClient, type ApnsResult } from "./apns.ts";
import type { MemberStore } from "./store.ts";

const target=z.strictObject({notificationId:z.uuid(),deviceId:z.uuid()});
const attempt=target.extend({attemptId:z.uuid(),ordinal:z.int().min(1).max(5),generation:z.string().regex(/^[1-9][0-9]*$/),
  registration:pushRegistrationSchema,hint:apnsHintSchema,kind:notificationKindSchema});
export type NotificationAttempt=z.infer<typeof attempt>;

/** APNs retries affect only the outbox. They never alter job state or commands. */
export class JobNotificationDelivery {
  private readonly store:MemberStore;
  private readonly apns:Pick<ApnsClient,"send">;
  constructor(store:MemberStore,apns:Pick<ApnsClient,"send">){this.store=store;this.apns=apns;}
  private async active(db:PoolClient){
    return Boolean((await db.query("SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active' FOR SHARE")).rowCount);
  }
  async fanout(){
    return this.store.transaction(async db=>{
      if(!await this.active(db))return 0;
      const inserted=await db.query(`INSERT INTO birbcrew_ts.job_notification_deliveries(notification_id,device_id)
        SELECT n.notification_id,d.device_id FROM birbcrew_ts.job_notifications n
        JOIN birbcrew_ts.devices d ON d.owner_id=n.owner_id AND d.revoked_at IS NULL AND d.last_seen_at>clock_timestamp()-interval '180 days'
        JOIN birbcrew_ts.device_push_registrations r ON r.device_id=d.device_id AND r.active
        WHERE n.created_at>=d.created_at AND n.created_at>clock_timestamp()-interval '24 hours'
          AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_notification_deliveries prior WHERE prior.notification_id=n.notification_id AND prior.device_id=d.device_id)
        ORDER BY n.sequence,d.device_id LIMIT 500 ON CONFLICT DO NOTHING`);
      return inserted.rowCount??0;
    });
  }
  async claim():Promise<NotificationAttempt|null>{
    // No locks in candidate discovery. Every mutating path locks device first,
    // then delivery; neither job rows nor command admission are involved.
    const {rows}=await this.store.pool.query(`SELECT notification_id AS "notificationId",device_id AS "deviceId"
      FROM birbcrew_ts.job_notification_deliveries WHERE (status='pending' AND due_at<=clock_timestamp())
        OR (status='sending' AND lease_until<=clock_timestamp()) ORDER BY due_at LIMIT 32`);
    for(const raw of rows){
      const key=target.parse(raw);
      const claimed=await this.store.transaction(async db=>{
        if(!await this.active(db))return null;
        const {rows:[device]}=await db.query<{valid:boolean}>(`SELECT revoked_at IS NULL AND last_seen_at>clock_timestamp()-interval '180 days' AS valid
          FROM birbcrew_ts.devices WHERE device_id=$1 FOR UPDATE`,[key.deviceId]);
        const {rows:[row]}=await db.query<{attempts:number;lease_id:string|null}>(`SELECT attempts,lease_id FROM birbcrew_ts.job_notification_deliveries
          WHERE notification_id=$1 AND device_id=$2 AND ((status='pending' AND due_at<=clock_timestamp()) OR (status='sending' AND lease_until<=clock_timestamp()))
          FOR UPDATE SKIP LOCKED`,[key.notificationId,key.deviceId]);
        if(!row)return null;
        if(row.lease_id)await db.query("UPDATE birbcrew_ts.job_notification_attempts SET outcome='retry' WHERE attempt_id=$1 AND outcome IS NULL",[row.lease_id]);
        const {rows:[registration]}=await db.query<{generation:string;token:string;topic:unknown;environment:unknown;registered_at:Date}>(
          "SELECT generation,token,topic,environment,registered_at FROM birbcrew_ts.device_push_registrations WHERE device_id=$1 AND active FOR SHARE",[key.deviceId]);
        if(!device?.valid || !registration || row.attempts>=5){
          await db.query(`UPDATE birbcrew_ts.job_notification_deliveries SET status=$3,token=NULL,lease_id=NULL,lease_until=NULL
            WHERE notification_id=$1 AND device_id=$2`,[key.notificationId,key.deviceId,row.attempts>=5?"failed":"cancelled"]);return null;
        }
        const {rows:[source]}=await db.query(`SELECT n.job_id AS "jobId",n.kind,c.installation_id AS "serverId"
          FROM birbcrew_ts.job_notifications n CROSS JOIN birbcrew_ts.recovery_control c WHERE n.notification_id=$1 AND c.singleton`,[key.notificationId]);
        const value=attempt.parse({...key,attemptId:randomUUID(),ordinal:row.attempts+1,generation:registration.generation,kind:source.kind,
          registration:{token:registration.token,topic:registration.topic,environment:registration.environment},
          hint:{version:1,serverId:source.serverId,deviceId:key.deviceId,jobId:source.jobId,notificationId:key.notificationId}});
        await db.query(`UPDATE birbcrew_ts.job_notification_deliveries SET status='sending',attempts=$3,lease_id=$4,lease_until=clock_timestamp()+interval '1 minute',
          registration_generation=$5,token=$6,topic=$7,environment=$8 WHERE notification_id=$1 AND device_id=$2`,
          [key.notificationId,key.deviceId,value.ordinal,value.attemptId,value.generation,value.registration.token,value.registration.topic,value.registration.environment]);
        await db.query(`INSERT INTO birbcrew_ts.job_notification_attempts(attempt_id,notification_id,device_id,ordinal,registration_generation,token_digest,topic,environment,registered_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[value.attemptId,key.notificationId,key.deviceId,value.ordinal,value.generation,
          createHash("sha256").update(value.registration.token).digest("hex"),value.registration.topic,value.registration.environment,registration.registered_at]);
        return value;
      });
      if(claimed)return claimed;
    }
    return null;
  }
  async dispatch(input:NotificationAttempt){
    const value=attempt.parse(input);
    // Claim is the in-flight boundary. Recheck immediately before transport;
    // a subsequent revocation can still race an already in-flight Apple hint.
    const eligible=await this.store.transaction(async db=>{
      if(!await this.active(db))return "skip";
      const {rows:[saved]}=await db.query<{dispatched_at:Date|null;outcome:string|null}>("SELECT dispatched_at,outcome FROM birbcrew_ts.job_notification_attempts WHERE attempt_id=$1 FOR UPDATE",[value.attemptId]);
      if(!saved || saved.dispatched_at!==null || saved.outcome!==null)return "skip";
      const {rows}=await db.query(`SELECT 1 FROM birbcrew_ts.job_notification_deliveries x
        JOIN birbcrew_ts.devices d ON d.device_id=x.device_id JOIN birbcrew_ts.device_push_registrations r ON r.device_id=d.device_id
        WHERE x.notification_id=$1 AND x.device_id=$2 AND x.lease_id=$3 AND x.status='sending' AND x.lease_until>clock_timestamp()
        AND d.revoked_at IS NULL AND d.last_seen_at>clock_timestamp()-interval '180 days' AND r.active AND r.generation=$4 AND r.token=$5`,
        [value.notificationId,value.deviceId,value.attemptId,value.generation,value.registration.token]);
      if(rows.length!==1)return "cancel";
      await db.query("UPDATE birbcrew_ts.job_notification_attempts SET dispatched_at=clock_timestamp() WHERE attempt_id=$1",[value.attemptId]);
      return "send";
    });
    if(eligible==="skip")return;
    if(eligible==="cancel"){await this.settle(value,null);return;}
    let result:ApnsResult;
    try{result=await this.apns.send(value.registration,value.hint,value.kind);}
    catch{result={kind:"retry",failure:"transport",afterMs:30_000};}
    await this.settle(value,result);
  }
  private async settle(value:NotificationAttempt,result:ApnsResult|null){
    await this.store.transaction(async db=>{
      if(!await this.active(db))return;
      await db.query("SELECT 1 FROM birbcrew_ts.devices WHERE device_id=$1 FOR UPDATE",[value.deviceId]);
      const {rowCount}=await db.query(`SELECT 1 FROM birbcrew_ts.job_notification_deliveries WHERE notification_id=$1 AND device_id=$2 AND lease_id=$3 AND status='sending' FOR UPDATE`,
        [value.notificationId,value.deviceId,value.attemptId]);if(!rowCount)return;
      if(result?.kind==="failed" && result.failure==="invalid_registration"){
        await db.query(`UPDATE birbcrew_ts.device_push_registrations SET active=false,token=NULL,disabled_at=clock_timestamp()
          WHERE device_id=$1 AND generation=$2 AND token=$3 AND active AND ($4::timestamptz IS NULL OR registered_at<=$4)`,
          [value.deviceId,value.generation,value.registration.token,result.invalidatedAt===undefined?null:new Date(result.invalidatedAt)]);
      }
      const retry=result?.kind==="retry" && value.ordinal<5;
      const status=result===null?"cancelled":result.kind==="delivered"?"delivered":retry?"pending":"failed";
      const delay=result?.kind==="retry"?Math.min(60*60_000,Math.max(result.afterMs,30_000*2**(value.ordinal-1))):0;
      await db.query(`UPDATE birbcrew_ts.job_notification_deliveries SET status=$4,token=NULL,lease_id=NULL,lease_until=NULL,
        due_at=clock_timestamp()+$5*interval '1 millisecond',last_failure=$6 WHERE notification_id=$1 AND device_id=$2 AND lease_id=$3`,
        [value.notificationId,value.deviceId,value.attemptId,status,delay,result && result.kind!=="delivered"?result.failure:null]);
      await db.query("UPDATE birbcrew_ts.job_notification_attempts SET outcome=$2 WHERE attempt_id=$1 AND outcome IS NULL",[value.attemptId,result?.kind??"cancelled"]);
    });
  }
  async tick(){await this.fanout();const value=await this.claim();if(!value)return false;await this.dispatch(value);return true;}
}
