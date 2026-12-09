import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { jobNotificationSchema, notificationInboxQuerySchema, notificationInboxSchema,
  markNotificationsReadSchema, notificationKindSchema, type JobEvent } from "@birbcrew/client/contract";
import { NativeApiError, type DeviceActor } from "./device-auth.ts";

export type NotificationKind=z.infer<typeof notificationKindSchema>;
export const notificationText:Record<NotificationKind,string>={question:"A job has a question for you.",approval:"A job needs your approval.",
  blocked:"A job needs your attention.",recovery_required:"A job needs a recovery decision.",repair_budget:"PR repair is waiting for its budget to reset.",
  github_unavailable:"A job cannot currently check its pull request.",pr_opened:"A job opened a draft pull request.",terminal:"A job has finished."};

/** Same transaction as the authoritative event; never takes a device lock. */
export async function enqueueJobNotification(db:PoolClient,ownerId:string,event:JobEvent,kind:NotificationKind){
  await db.query(`INSERT INTO birbcrew_ts.job_notifications(notification_id,owner_id,job_id,event_sequence,kind) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(job_id,event_sequence,kind) DO NOTHING`,[randomUUID(),ownerId,event.jobId,event.sequence,kind]);
}

export class JobNotifications {
  async inbox(db:PoolClient,actor:DeviceActor,input:unknown){
    const query=notificationInboxQuerySchema.parse(input);
    const {rows:[identity]}=await db.query<{serverId:string}>("SELECT installation_id AS \"serverId\" FROM birbcrew_ts.recovery_control WHERE singleton");
    const {rows}=await db.query(`SELECT n.notification_id AS "notificationId",n.job_id AS "jobId",n.event_sequence::float8 AS "eventSequence",
      n.sequence::float8 AS sequence,n.kind,to_char(n.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      n.event_sequence<=coalesce(r.through,0) AS read FROM birbcrew_ts.job_notifications n
      LEFT JOIN birbcrew_ts.job_notification_reads r ON r.device_id=$2 AND r.job_id=n.job_id
      WHERE n.owner_id=$1 AND ($3::bigint IS NULL OR n.sequence<$3) ORDER BY n.sequence DESC LIMIT $4`,
      [actor.ownerId,actor.deviceId,query.before??null,query.limit+1]);
    const {rows:[count]}=await db.query<{count:number}>(`SELECT count(*)::float8 AS count FROM birbcrew_ts.job_notifications n
      LEFT JOIN birbcrew_ts.job_notification_reads r ON r.device_id=$2 AND r.job_id=n.job_id
      WHERE n.owner_id=$1 AND n.event_sequence>coalesce(r.through,0)`,[actor.ownerId,actor.deviceId]);
    const items=rows.slice(0,query.limit).map(row=>jobNotificationSchema.parse(row));
    return notificationInboxSchema.parse({serverId:identity.serverId,items,unreadCount:count.count,next:rows.length>query.limit?items.at(-1)?.sequence??null:null});
  }
  async markRead(db:PoolClient,actor:DeviceActor,input:unknown){
    const value=markNotificationsReadSchema.parse(input);
    const {rows:[row]}=await db.query<{maximum:string}>(`SELECT max(event_sequence) AS maximum FROM birbcrew_ts.job_notifications WHERE owner_id=$1 AND job_id=$2`,[actor.ownerId,value.jobId]);
    if(row.maximum===null || value.through>Number(row.maximum))throw new NativeApiError(404,"not_found");
    const {rows:[saved]}=await db.query<{through:number}>(`INSERT INTO birbcrew_ts.job_notification_reads(owner_id,device_id,job_id,through) VALUES($1,$2,$3,$4)
      ON CONFLICT(device_id,job_id) DO UPDATE SET through=greatest(job_notification_reads.through,excluded.through)
      RETURNING through::float8 AS through`,[actor.ownerId,actor.deviceId,value.jobId,value.through]);
    return markNotificationsReadSchema.parse({jobId:value.jobId,through:saved.through});
  }
}
