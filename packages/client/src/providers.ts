import {z} from "zod";

export const providerName = z.enum(["openai","anthropic","opencode-go","cursor","opencode"]);
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/);
export const providerTemplate = z.strictObject({
  provider: providerName, id: identifier, model: identifier,
  validation:z.discriminatedUnion("kind",[
    z.strictObject({kind:z.literal("read_only")}),
    z.strictObject({kind:z.literal("paid_probe"),maxInputTokens:z.int().min(1).max(2048),
      maxOutputTokens:z.int().min(1).max(128),deadlineMs:z.int().min(1).max(30000)}),
  ]),
  secretFields: z.array(z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/)).min(1).max(8),
});
export const providerSave = z.strictObject({
  expectedRevision: z.int().nonnegative(), operationId: z.uuid(),
  templateIds: z.array(identifier).min(1).max(32),
  secrets: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/), z.string().regex(/^[!-~]{1,4096}$/)).refine(value => Object.keys(value).length <= 8),
});

const policyDigest = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.int().nonnegative();
const slot = z.strictObject({provider:providerName,revision,disconnected:z.boolean()});
const model = z.strictObject({provider:providerName,templateId:identifier,status:z.enum(["stored","checking","ready","invalid_credential","unsupported_runtime","unavailable"])});
const receipt = z.strictObject({operationId:z.uuid(),provider:providerName,revision,status:z.enum(["stored","disconnected","checking","revision_conflict"])});
export const providerTest = z.strictObject({expectedRevision:revision,operationId:z.uuid(),templateId:identifier,policyDigest});
const path = "/v1/provider-settings";
export const providerRoutes = {
  providerSettings:{method:"GET",path,response:z.strictObject({templates:z.array(providerTemplate.extend({policyDigest})),slots:z.array(slot),models:z.array(model)}),statuses:[200],command:false,native:true},
  providerOperation:{method:"GET",path:path+"/operations/{operationId}",response:receipt,statuses:[200],command:false,native:true},
  saveProvider:{method:"PUT",path:path+"/{provider}",body:providerSave,response:receipt,statuses:[202],command:true,native:true},
  testProvider:{method:"POST",path:path+"/{provider}/test",body:providerTest,response:receipt,statuses:[202],command:true,native:true},
  removeProvider:{method:"DELETE",path:path+"/{provider}",response:receipt,statuses:[202],command:true,native:true},
} as const;
