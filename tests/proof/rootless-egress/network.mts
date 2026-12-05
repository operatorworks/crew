import {createConnection,isIP} from 'node:net';
import {createSocket} from 'node:dgram';
import {request as httpRequest} from 'node:http';
import {connect as tlsConnect} from 'node:tls';
import {once} from 'node:events';
function errorCode(error:unknown){return error instanceof Error&&'code'in error&&typeof error.code==='string'?error.code:'error';}
export async function tcpEcho(host:string,port:number,nonce:string){
 return new Promise<{connected:boolean;echo?:string;error?:string}>(resolve=>{
  const socket=createConnection({host,port});let connected=false,done=false;
  const end=(value:{connected:boolean;echo?:string;error?:string})=>{if(done)return;done=true;socket.destroy();resolve(value);};
  socket.setTimeout(1000,()=>end({connected,error:'timeout'}));socket.on('error',(error:NodeJS.ErrnoException)=>end({connected,error:error.code??'error'}));
  socket.once('connect',()=>{connected=true;socket.write(nonce);});socket.once('data',data=>end({connected,echo:data.toString('ascii')}));socket.once('end',()=>end({connected}));
 });
}
export async function udpEcho(host:string,port:number,nonce:string){
 return new Promise<{echo?:string;error?:string}>(resolve=>{
  const socket=createSocket(isIP(host)===6?'udp6':'udp4');let done=false;
  const end=(value:{echo?:string;error?:string})=>{if(done)return;done=true;clearTimeout(timer);socket.close();resolve(value);};
  const timer=setTimeout(()=>end({error:'timeout'}),1000);socket.once('error',(error:NodeJS.ErrnoException)=>end({error:error.code??'error'}));socket.once('message',data=>end({echo:data.toString('ascii')}));socket.send(Buffer.from(nonce),port,host,error=>{if(error)end({error:errorCode(error)});});
 });
}
function dnsPacket(name:string,type:number){
 const id=0x6372;const header=Buffer.alloc(12);header.writeUInt16BE(id);header.writeUInt16BE(0x0100,2);header.writeUInt16BE(1,4);
 const labels=name.split('.').map(label=>{if(!/^[a-z0-9_-]{1,63}$/.test(label))throw new Error('fixture label');return Buffer.concat([Buffer.from([label.length]),Buffer.from(label)]);});
 const tail=Buffer.alloc(5);tail.writeUInt16BE(type,1);tail.writeUInt16BE(1,3);return Buffer.concat([header,...labels,tail]);
}
export async function dnsQuery(host:string,transport:'udp'|'tcp',name:string,type=1){
 const packet=dnsPacket(name,type);
 const parse=(reply:Buffer)=>{if(reply.length<12||reply.readUInt16BE(0)!==0x6372)throw new Error('invalid fixture DNS reply');return{answers:reply.readUInt16BE(6),rcode:reply.readUInt16BE(2)&15};};
 if(transport==='udp')return new Promise<{answers?:number;rcode?:number;error?:string}>(resolve=>{
  const socket=createSocket(isIP(host)===6?'udp6':'udp4');let done=false;
  const end=(value:{answers?:number;rcode?:number;error?:string})=>{if(done)return;done=true;clearTimeout(timer);socket.close();resolve(value);};
  const timer=setTimeout(()=>end({error:'timeout'}),1000);socket.once('error',(error:NodeJS.ErrnoException)=>end({error:error.code??'error'}));socket.once('message',reply=>{try{end(parse(reply));}catch{end({error:'invalid_reply'});}});socket.send(packet,53,host,error=>{if(error)end({error:errorCode(error)});});
 });
 return new Promise<{connected:boolean;answers?:number;rcode?:number;error?:string}>(resolve=>{
  const socket=createConnection({host,port:53});let connected=false,done=false,pending=Buffer.alloc(0);
  const end=(value:{connected:boolean;answers?:number;rcode?:number;error?:string})=>{if(done)return;done=true;socket.destroy();resolve(value);};
  socket.setTimeout(1000,()=>end({connected,error:'timeout'}));socket.once('error',(error:NodeJS.ErrnoException)=>end({connected,error:error.code??'error'}));socket.once('connect',()=>{connected=true;const size=Buffer.alloc(2);size.writeUInt16BE(packet.length);socket.write(Buffer.concat([size,packet]));});
  socket.once('end',()=>end({connected,error:'early_end'}));socket.once('close',()=>end({connected,error:'early_close'}));
  socket.on('data',chunk=>{pending=Buffer.concat([pending,chunk]);if(pending.length>8192){end({connected,error:'large_reply'});return;}if(pending.length>=2&&pending.length>=pending.readUInt16BE(0)+2){try{end({connected,...parse(pending.subarray(2))});}catch{end({connected,error:'invalid_reply'});}}});
 });
}
export async function tunnel(proxy:string,authority:string){
 return new Promise<{status:number;socket:import('node:net').Socket} >((resolve,reject)=>{
  const request=httpRequest({hostname:proxy,port:8080,method:'CONNECT',path:authority,headers:{Host:authority},agent:false,timeout:10_000});
  request.once('timeout',()=>request.destroy(new Error('tunnel timeout')));request.once('error',reject);request.once('connect',(response,socket,head)=>{if(head.length){socket.destroy();reject(new Error('unexpected proxy head'));return;}socket.on('error',()=>{});resolve({status:response.statusCode??0,socket});});request.end();
 });
}
export async function proxyResponse(proxy:string,url:URL,method='HEAD',tlsName?:string){
 if(url.protocol==='http:')return new Promise<{status:number;headers:import('node:http').IncomingHttpHeaders;body:Buffer}>((resolve,reject)=>{
  const req=httpRequest({hostname:proxy,port:8080,path:url.href,method,headers:{Host:url.host,Connection:'close'},agent:false,timeout:15_000},response=>collect(response).then(resolve,reject));req.on('timeout',()=>req.destroy(new Error('http timeout')));req.on('error',reject);req.end();
 }).then(response=>({...response,connectStatus:null}));
 if(url.protocol!=='https:'||url.username||url.password||url.hash)throw new Error('invalid fixture URL');
 const joined=await tunnel(proxy,`${url.hostname}:443`);
 if(joined.status!==200){joined.socket.destroy();return{status:joined.status,headers:{},body:Buffer.alloc(0),connectStatus:joined.status};}
 const name=tlsName??url.hostname.replace(/^\[|\]$/g,'');
 const socket=tlsConnect({socket:joined.socket,servername:name,rejectUnauthorized:true,ALPNProtocols:['http/1.1']});socket.setTimeout(15_000,()=>socket.destroy(new Error('TLS idle timeout')));socket.on('error',()=>{});
 await once(socket,'secureConnect');
 return new Promise<{status:number;headers:import('node:http').IncomingHttpHeaders;body:Buffer}>((resolve,reject)=>{
  const req=httpRequest({hostname:name,port:443,path:url.pathname+url.search,method,headers:{Host:name,Connection:'close'},createConnection:()=>socket},response=>collect(response).then(resolve,reject));
  req.on('error',reject);req.on('timeout',()=>req.destroy(new Error('TLS request timeout')));req.setTimeout(15_000);req.end();
 }).finally(()=>socket.destroy()).then(response=>({...response,connectStatus:200}));
}
async function collect(response:import('node:http').IncomingMessage){
 const chunks:Buffer[]=[];let bytes=0;
 for await(const chunk of response){bytes+=chunk.length;if(bytes>32*1024*1024){response.destroy();throw new Error('fixture response too large');}chunks.push(chunk);}
 return{status:response.statusCode??0,headers:response.headers,body:Buffer.concat(chunks)};
}
