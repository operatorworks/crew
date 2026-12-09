import { z } from 'zod';

/** OpenAI-compatible HTTP frames through configureGo, never a replacement Pi
 * provider. The same SDK, relay, runtime, tools and verification run as live. */
export function syntheticGoTransport(model:string,mode:'pass'|'request_limit'='pass'){
 const calls={models:0,catalogs:0};
 const transport:typeof fetch=async(input,init)=>{
  const request=new Request(input,init);
  if(request.url.endsWith('/models')){calls.catalogs++;return Response.json({data:[{id:model}]});}
  calls.models++;
  const body=z.object({model:z.literal(model),messages:z.array(z.object({role:z.string(),tool_call_id:z.string().optional(),content:z.unknown().optional()}))})
   .parse(await request.json());
  const delivered=body.messages.filter(message=>message.role==='tool');
  const read=delivered.find(message=>message.tool_call_id==='owned-read');
  let delta:object,finish:string;
  const tool=(id:string,name:string,args:object)=>({tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  if(mode==='request_limit'){delta=tool('owned-continuation-'+calls.models,'read_file',{path:'sum.mjs'});finish='tool_calls';}
  else if(!read){delta=tool('owned-read','read_file',{path:'sum.mjs'});finish='tool_calls';}
  else if(!delivered.some(message=>message.tool_call_id==='owned-patch')){
   const result=z.object({digest:z.string().regex(/^[a-f0-9]{64}$/)}).parse(JSON.parse(z.string().parse(read.content)));
   delta=tool('owned-patch','patch_file',{path:'sum.mjs',oldText:'a - b',newText:'a + b',expectedDigest:result.digest});finish='tool_calls';
  }else if(!delivered.some(message=>message.tool_call_id==='owned-test')){
   delta=tool('owned-test','run_command',{command:'node --test sum.test.mjs',purpose:'test'});finish='tool_calls';
  }else if(!delivered.some(message=>message.tool_call_id==='owned-diff')){
   delta=tool('owned-diff','run_command',{command:'git diff -- sum.mjs',purpose:'test'});finish='tool_calls';
  }else{delta={content:'The local addition function is fixed; its tests and diff were checked.'};finish='stop';}
  const frame={id:'owned-go-'+calls.models,object:'chat.completion.chunk',created:1,model,
   choices:[{index:0,delta,finish_reason:finish}],usage:{prompt_tokens:32,completion_tokens:8,total_tokens:40}};
  return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
 };
 return {transport,calls};
}
