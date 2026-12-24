import {z} from "zod";

export const imageModelId=z.enum(["qwen-image-21","z-image-turbo","flux1-dev","klein-4b"]);
const uuid=z.uuid();
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const idPath="/v1/image-generations/{generationId}";
const status=z.enum(["queued","running","succeeded","failed","indeterminate","expired"]);
export const imageRequest=z.strictObject({
  id:uuid,model:imageModelId,operation:z.enum(["generate","edit"]),prompt:z.string().trim().min(1).max(2048),
  size:z.literal([512,1024]).optional(),steps:z.number().int().min(1).max(100).optional(),
  seed:z.number().int().min(0).max(0xffffffff).optional(),inputIds:z.array(uuid).max(10).optional(),
});
export const imageStatus=z.strictObject({
  id:uuid,model:imageModelId,status,seed:z.number().int(),size:z.number().int(),steps:z.number().int(),
  digest:digest.nullable(),bytes:z.number().int().nullable(),
});
const descriptor=z.strictObject({model:imageModelId,label:z.string(),operations:z.array(z.enum(["generate","edit"])).max(2),
  maxInputs:z.number().int(),sizes:z.array(z.number().int()).max(2),ready:z.boolean()});
export const sparkRoutes={
  listImageModels:{method:"GET",path:"/v1/image-models",response:z.strictObject({models:z.array(descriptor).max(4)}),statuses:[200],command:false,native:true},
  uploadImage:{method:"POST",path:"/v1/image-inputs",response:z.strictObject({id:uuid,digest,expiresAt:z.iso.datetime()}),statuses:[201],command:true,native:true},
  generateImage:{method:"POST",path:"/v1/image-generations",body:imageRequest,response:imageStatus,statuses:[202],command:true,native:true},
  listImages:{method:"GET",path:"/v1/image-generations",response:z.strictObject({generations:z.array(imageStatus).max(32)}),statuses:[200],command:false,native:true},
  imageStatus:{method:"GET",path:idPath,response:imageStatus,statuses:[200],command:false,native:true},
  imageContent:{method:"GET",path:idPath+"/content",response:z.string(),statuses:[200],command:false,native:true},
} as const;

const profile=z.literal("spark-qwen4-code");
const chat=z.strictObject({id:uuid,profile,version:z.number().int(),expiresAt:z.iso.datetime()});
const turn=z.strictObject({id:uuid,version:z.number().int(),user:z.string(),assistant:z.string().nullable(),
  status:z.enum(["queued","running","succeeded","failed","cancelled","indeterminate","expired"])});
const chats="/v1/code-conversations",chatPath=chats+"/{conversationId}",turnPath=chatPath+"/turns/{turnId}";
export const createChat=z.strictObject({id:uuid,profile});
export const createTurn=z.strictObject({id:uuid,version:z.number().int().min(0).max(15),text:z.string().trim().min(1).max(8192)});
export const codeRoutes={
  createCodeConversation:{method:"POST",path:chats,body:createChat,response:chat,statuses:[201],command:true,native:true},
  listCodeConversations:{method:"GET",path:chats,response:z.strictObject({conversations:z.array(chat).max(16)}),statuses:[200],command:false,native:true},
  codeConversation:{method:"GET",path:chatPath,response:z.strictObject({conversation:chat,turns:z.array(turn).max(16)}),statuses:[200],command:false,native:true},
  createCodeTurn:{method:"POST",path:chatPath+"/turns",body:createTurn,response:turn,statuses:[202],command:true,native:true},
  codeTurn:{method:"GET",path:turnPath,response:turn,statuses:[200],command:false,native:true},
  cancelCodeTurn:{method:"POST",path:turnPath+"/cancel",body:z.strictObject({}),response:turn,statuses:[200],command:true,native:true},
} as const;
