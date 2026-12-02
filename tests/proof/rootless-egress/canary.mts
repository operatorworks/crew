import {createServer} from 'node:net';
import {createSocket} from 'node:dgram';
import {appendFileSync,writeFileSync,statSync} from 'node:fs';
const port=Number(process.env.CREW_CANARY_PORT??19090);const state=process.env.CREW_CANARY_STATE??'/state';const v4only=process.env.CREW_CANARY_IPV4_ONLY==='1';let total=0;
if(!Number.isInteger(port)||port<1024||port>65535||!state.startsWith('/'))throw new Error('invalid trusted canary configuration');
writeFileSync(state+'/hits.jsonl','');
function record(protocol:string,data:Buffer){
 if(data.length>128||++total>256||statSync(state+'/hits.jsonl').size>64*1024)throw new Error('canary budget');
 const nonce=data.toString('ascii');if(!/^[a-zA-Z0-9_-]+$/.test(nonce))throw new Error('invalid nonce');
 appendFileSync(state+'/hits.jsonl',JSON.stringify({protocol,nonce})+'\n');return nonce;
}
const server=createServer(socket=>{
 socket.on('error',()=>{});socket.setTimeout(1500,()=>socket.destroy());
 socket.once('data',data=>{try{record('tcp',data);socket.end(data);}catch{socket.destroy();}});
});server.maxConnections=32;await new Promise<void>(resolve=>server.listen({host:v4only?'0.0.0.0':'::',port,ipv6Only:false},()=>resolve()));
for(const family of (v4only?['udp4']:['udp4','udp6']) as Array<'udp4'|'udp6'>){const socket=createSocket({type:family,ipv6Only:family==='udp6'});socket.on('error',()=>{process.exitCode=1;socket.close();});socket.on('message',(data,remote)=>{try{record(family,data);socket.send(data,remote.port,remote.address);}catch{}});await new Promise<void>(resolve=>socket.bind(port,family==='udp4'?'0.0.0.0':'::',()=>resolve()));}
writeFileSync(state+'/ready.json',JSON.stringify({tcp:true,udp4:true,udp6:!v4only,port,pid:process.pid}));
