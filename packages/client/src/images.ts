import {z} from "zod";

const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const dimension = z.number().int().min(1).max(4096);
const dimensions = z.strictObject({width: dimension, height: dimension});
const bounds = z.strictObject({min: z.number().int().nonnegative(), max: z.number().int().nonnegative()});
export const effectiveImageSettings = dimensions.extend({
  steps: z.number().int().positive().optional(),
  seed: z.number().int().min(0).max(0xffffffff).optional(),
});
export const imageAction = z.strictObject({
  dimensions: z.array(dimensions).min(1).max(64),
  defaults: effectiveImageSettings,
  steps: bounds.optional(), seed: bounds.optional(), backendRandomness: z.boolean().optional(),
  maxPromptBytes: z.number().int().min(1).max(65536),
  inputs: z.strictObject({
    min: z.number().int().positive(), max: z.number().int().max(10),
    types: z.array(z.enum(["image/png","image/jpeg"])).min(1).max(2), maxBytes: z.number().int().min(1).max(8388608),
  }).optional(),
}).refine(action => {
  const sizes = new Set(action.dimensions.map(d => d.width + "x" + d.height));
  if (sizes.size !== action.dimensions.length || !sizes.has(action.defaults.width + "x" + action.defaults.height)
      || action.dimensions.some(d => d.width * d.height > 4194304)) return false;
  if (action.inputs && (action.inputs.min > action.inputs.max || new Set(action.inputs.types).size !== action.inputs.types.length)) return false;
  return (["steps", "seed"] as const).every(key => {
    const range = action[key], value = action.defaults[key];
    if (!range) return value === undefined;
    return value !== undefined && range.min <= value && value <= range.max
      && range.min >= (key === "steps" ? 1 : 0) && range.max <= (key === "steps" ? 1000 : 0xffffffff);
  });
});
export const imageActions = z.strictObject({generate: imageAction.optional(), edit: imageAction.optional()})
  .refine(actions => !actions.generate?.inputs && (!actions.edit || !!actions.edit.inputs));
export const imageModel = z.strictObject({
  profile: z.string().regex(/^image-[a-f0-9]{64}$/), label: z.string().min(1).max(256),
  state: z.enum(["ready","preparing","unavailable","offline"]), reason: z.string().nullable(), actions: imageActions,
});
export const imageRequest = z.strictObject({
  id: uuid, parentBatch: uuid.optional(), selectedCandidate: uuid.optional(), operation: z.enum(["generate","edit","repeat","iterate"]), prompt: z.string().trim().max(65536),
  settings: effectiveImageSettings.partial(), inputIds: z.array(uuid).max(10),
}).refine(body=>{
  if(body.operation==="repeat")return !!body.parentBatch && !body.selectedCandidate && !body.prompt && !body.inputIds.length && !Object.keys(body.settings).length;
  if(!body.prompt)return false;
  if(body.operation==="iterate")return !!body.parentBatch && !!body.selectedCandidate && !body.inputIds.length;
  return !body.parentBatch && !body.selectedCandidate;
});
export const imageStatus = z.strictObject({
  id: uuid, memberId: uuid, batchId: uuid, candidateIds: z.array(uuid).length(4), slot: z.number().int().min(0).max(3), repeatAction: z.enum(["generate","edit"]).nullable(), thumbnail: z.string().nullable(), summary: z.string().max(120).nullable(), status: z.enum(["waiting","running","cancel_requested","cancelled","succeeded","failed","indeterminate"]),
  settings: effectiveImageSettings, evidence: z.string().nullable(), digest: digest.nullable(), bytes: z.number().int().nullable(),
});
const history = "/v1/members/{memberId}/images";
const operation = history + "/{generationId}";
export const imageRoutes = {
  listImageModels: {method:"GET",path:"/v1/image-models",response:z.strictObject({models:z.array(imageModel)}),statuses:[200],command:false,native:true},
  uploadImage: {method:"POST",path:"/v1/image-inputs",response:z.strictObject({id:uuid,digest,expiresAt:z.iso.datetime()}),statuses:[201],command:true,native:true},
  generateImage: {method:"POST",path:history,body:imageRequest,response:imageStatus,statuses:[202],command:true,native:true},
  listImages: {method:"GET",path:history,query:z.strictObject({before:uuid.optional()}),response:z.strictObject({generations:z.array(imageStatus)}),statuses:[200],command:false,native:true},
  imageStatus: {method:"GET",path:operation,response:imageStatus,statuses:[200],command:false,native:true},
  imageContent: {method:"GET",path:operation+"/content",response:z.string(),statuses:[200],command:false,native:true},
  cancelImage: {method:"POST",path:operation+"/cancel-batch",body:z.strictObject({}),response:imageStatus,statuses:[200],command:true,native:true},
  deleteImage: {method:"DELETE",path:operation+"/content",response:imageStatus,statuses:[200],command:true,native:true},
} as const;
