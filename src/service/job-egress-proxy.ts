/** Credential-free public egress proxy. Runs only inside its dedicated container. */
import {createServer,request as httpRequest} from 'node:http';
import {connect,isIP} from 'node:net';
import {Resolver} from 'node:dns/promises';
import {constants,openSync,closeSync,fstatSync,readFileSync,writeFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
import {once} from 'node:events';
import {choose,connectTarget,httpTarget,sameAddress,Denied} from './job-egress-policy.ts';
import {TargetRefusedError,type ResolvedAddress} from './webhook-target.ts';
import {egressProxyConfig} from './job-egress-contract.ts';
if(process.getuid?.()!==65534||process.env.CREW_EGRESS_PROXY!=='1')throw new Error('dedicated proxy container required');
const descriptor=openSync('/config/proxy.json',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
let input:unknown;
try{
 const metadata=fstatSync(descriptor);if(!metadata.isFile()||metadata.size>16384)throw new Error('invalid proxy configuration file');
 input=JSON.parse(readFileSync(descriptor,'utf8'));
}finally{closeSync(descriptor);}
const config=egressProxyConfig.parse(input);
for(const path of ['/proc/sys/net/ipv4/ip_forward','/proc/sys/net/ipv6/conf/all/forwarding'])if(readFileSync(path,'utf8').trim()!=='0')throw new Error('proxy kernel forwarding must be disabled');
const own=Object.values(networkInterfaces()).flatMap(addresses=>addresses?.map(address=>address.address)??[]);
if(config.bind.some((ip:string)=>!own.some(candidate=>sameAddress(ip,candidate))))throw new Error('listener is not a job-facing interface');
const sockets=new Set<import('node:net').Socket>();
const limit=32*1024*1024;
const lookup=async(host:string,signal:AbortSignal):Promise<ResolvedAddress[]>=>{
 const resolver=new Resolver({timeout:1500,tries:1});resolver.setServers([config.dns]);
 signal.addEventListener('abort',()=>resolver.cancel(),{once:true});
 const [a,aaaa]=await Promise.allSettled([resolver.resolve4(host),resolver.resolve6(host)]);
 // A timeout/SERVFAIL in either family is uncertainty, not an empty answer set.
 for(const answer of [a,aaaa])if(answer.status==='rejected'){const error:unknown=answer.reason;if(!(error instanceof Error&&'code'in error&&error.code==='ENODATA'))throw new Error('incomplete resolution');}
 if(a.status==='rejected'&&aaaa.status==='rejected')throw new Error('resolution failed');
 return [...(a.status==='fulfilled'?a.value.map(address=>({address,family:4 as const})):[]),...(aaaa.status==='fulfilled'?aaaa.value.map(address=>({address,family:6 as const})):[])];
};
function code(error:unknown){return error instanceof Denied||error instanceof TargetRefusedError&&error.reason!=='resolution'?403:502;}
function safeLog(kind:string){process.stderr.write(JSON.stringify({event:kind})+'\n');}
function makeServer(bind:string){
 const server=createServer({maxHeaderSize:16*1024,requestTimeout:5000,headersTimeout:5000},async(req,res)=>{
  let upstream:ReturnType<typeof httpRequest>|undefined;
  const deadline=setTimeout(()=>{upstream?.destroy();res.destroy();},120_000);
  res.once('close',()=>{clearTimeout(deadline);upstream?.destroy();});
  try{
   if(!['GET','HEAD'].includes(req.method??'')||req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0')throw new Denied();
   const target=httpTarget(req.url??'');const pin=await choose(target,lookup,config.controls);
   if(res.destroyed)return;
   const headers:Record<string,string>={host:target.host,connection:'close'};
   for(const name of ['accept','user-agent','range','if-none-match','if-modified-since'])if(typeof req.headers[name]==='string')headers[name]=req.headers[name];
   upstream=httpRequest({hostname:pin.address,family:pin.family,port:80,path:target.pathname+target.search,method:req.method,headers,agent:false});
   const pending=upstream;
   const connectTimer=setTimeout(()=>pending.destroy(),5000);
   pending.on('socket',socket=>socket.once('connect',()=>{
    clearTimeout(connectTimer);if(!socket.remoteAddress||!sameAddress(socket.remoteAddress,pin.address))pending.destroy();
   }));
   pending.on('error',()=>{clearTimeout(connectTimer);if(!res.headersSent)res.writeHead(502,{'Connection':'close'}).end('egress_unavailable');else res.destroy();});
   pending.on('response',response=>{
    const declared=Number(response.headers['content-length']??0);
    if(!Number.isFinite(declared)||declared>limit){response.destroy();res.writeHead(502,{'Connection':'close'}).end('egress_too_large');return;}
    const forwarded:Record<string,string>={connection:'close'};
    for(const name of ['content-length','content-type','location','etag','last-modified'])if(typeof response.headers[name]==='string')forwarded[name]=response.headers[name];
    res.writeHead(response.statusCode??502,forwarded);
    let bytes=0;response.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>limit){response.destroy();res.destroy();}});
    response.on('error',()=>res.destroy());response.pipe(res);
   });pending.end();
  }catch(error){safeLog('http_refused');if(!res.headersSent)res.writeHead(code(error),{'Connection':'close'}).end('egress_denied');else res.destroy();}
 });
 server.maxRequestsPerSocket=1;server.keepAliveTimeout=1000;
 server.on('connection',socket=>{
  if(sockets.size>=32){socket.destroy();return;}sockets.add(socket);socket.on('error',()=>{});socket.setTimeout(15_000,()=>socket.destroy());socket.once('close',()=>sockets.delete(socket));
 });
 server.on('connect',async(req,client,head)=>{
  let outbound:ReturnType<typeof connect>|undefined;
  const deadline=setTimeout(()=>{client.destroy();outbound?.destroy();},120_000);
  client.once('close',()=>{clearTimeout(deadline);outbound?.destroy();});
  try{
   if(head.length>64*1024)throw new Denied();
   const target=connectTarget(req.url??'');const pin=await choose(target,lookup,config.controls);
   if(client.destroyed)return;
   outbound=connect({host:pin.address,family:pin.family,port:443,autoSelectFamily:false});
   const peer=outbound;peer.on('error',()=>client.destroy());peer.setTimeout(15_000,()=>peer.destroy());
   const timer=setTimeout(()=>peer.destroy(new Error('upstream connect timeout')),5000);
   try{await once(peer,'connect');}finally{clearTimeout(timer);}
   if(!peer.remoteAddress||!sameAddress(peer.remoteAddress,pin.address))throw new Denied();
   if(client.destroyed){peer.destroy();return;}
   client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
   let bytes=head.length;
   const count=(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>limit){client.destroy();peer.destroy();}};
   client.on('data',count);peer.on('data',count);
   if(head.length)peer.write(head);
   peer.once('close',()=>client.destroy());client.pipe(peer);peer.pipe(client);
  }catch(error){safeLog('connect_refused');outbound?.destroy();if(!client.destroyed)client.end(`HTTP/1.1 ${code(error)} Egress Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);}
 });
 server.on('clientError',(_error,socket)=>socket.destroy());
 return new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen({host:bind,port:8080,ipv6Only:isIP(bind)===6},()=>resolve());});
}
await Promise.all(config.bind.map(makeServer));
writeFileSync('/state/ready.json',JSON.stringify({listeners:config.bind,port:8080,forwarding4:0,forwarding6:0}));
