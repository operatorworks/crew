import { z } from "zod";
import { jobIdSchema, sequenceSchema } from "./jobs.ts";

export const notificationKindSchema=z.enum(["question","approval","blocked","recovery_required","repair_budget","github_unavailable","pr_opened","terminal"]);
export const jobNotificationSchema=z.strictObject({notificationId:z.uuid(),jobId:jobIdSchema,eventSequence:sequenceSchema,
  sequence:sequenceSchema,kind:notificationKindSchema,createdAt:z.iso.datetime(),read:z.boolean()});
export const notificationInboxQuerySchema=z.strictObject({before:z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  limit:z.coerce.number().int().min(1).max(100).default(50)});
export const notificationInboxSchema=z.strictObject({serverId:z.uuid(),items:z.array(jobNotificationSchema).max(100),
  unreadCount:sequenceSchema,next:sequenceSchema.nullable()});
export const markNotificationsReadSchema=z.strictObject({jobId:jobIdSchema,through:sequenceSchema});
export const notificationRoutes={
  notificationInbox:{method:"GET",path:"/v1/notifications",query:notificationInboxQuerySchema,response:notificationInboxSchema,statuses:[200],command:false,native:true},
  markNotificationsRead:{method:"PUT",path:"/v1/notifications/read",body:markNotificationsReadSchema,
    response:markNotificationsReadSchema,statuses:[200],command:false,native:true},
} as const;
