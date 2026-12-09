/** Trusted fixture DNS only. Never use this tiny protocol fixture as a production resolver. */
import {createSocket} from 'node:dgram';
import {createServer,isIP} from 'node:net';
import {Resolver} from 'node:dns/promises';
import {appendFileSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {addressAllowed} from '../../../src/service/webhook-target.ts';
const upstream=new Resolver({timeout:1500,tries:1});
const upstreamConfig=JSON.parse(readFileSync('/config/dns.json','utf8')).upstream;
if(upstreamConfig!==undefined){
 if(!Array.isArray(upstreamConfig)||!upstreamConfig.length||upstreamConfig.length>3||upstreamConfig.some(server=>typeof server!=='string'||!isIP(server)))throw new Error('invalid fixture upstream');
 upstream.setServers(upstreamConfig);
}
function noRecords(error:unknown):string[]{if(error instanceof Error&&'code'in error&&error.code==='ENODATA')return[];throw error;}
const public4=await upstream.resolve4('download.docker.com');
const public6=await upstream.resolve6('download.docker.com').catch(noRecords);
if(!public4.length||[...public4,...public6].some(address=>!addressAllowed(address,{allowInsecure:false})))throw new Error('public dependency DNS unavailable');
const counts=new Map<string,number>();let active=0,total=0;
function question(packet:Buffer){
 if(packet.length<17||packet.length>4096||packet.readUInt16BE(4)!==1)throw new Error('invalid question');
 let i=12;const labels:string[]=[];
 while(i<packet.length&&packet[i]){const length=packet[i++];if(length>63||i+length>packet.length)throw new Error('invalid label');labels.push(packet.subarray(i,i+length).toString('ascii'));i+=length;}
 if(i+5>packet.length)throw new Error('short question');i++;
 const type=packet.readUInt16BE(i);if(packet.readUInt16BE(i+2)!==1)throw new Error('class');
 const name=labels.join('.').toLowerCase();if(name.length>253||!/^[a-z0-9_.-]+$/.test(name))throw new Error('name');
 return{name,type,end:i+4};
}
function encodedIP(address:string){
 if(isIP(address)===4)return Buffer.from(address.split('.').map(Number));
 if(isIP(address)!==6)throw new Error('invalid fixture IP');
 let text=address;
 if(text.includes('.')){const k=text.lastIndexOf(':');const v=text.slice(k+1).split('.').map(Number);text=text.slice(0,k)+':'+((v[0]<<8)|v[1]).toString(16)+':'+((v[2]<<8)|v[3]).toString(16);}
 const halves=text.split('::');const left=halves[0]?halves[0].split(':'):[];const right=halves.length===2&&halves[1]?halves[1].split(':'):[];
 const groups=halves.length===2?[...left,...Array(8-left.length-right.length).fill('0'),...right]:left;
 if(groups.length!==8)throw new Error('IPv6 groups');const b=Buffer.alloc(16);groups.forEach((word,i)=>b.writeUInt16BE(parseInt(word,16),2*i));return b;
}
async function answer(packet:Buffer){
 const q=question(packet);const mode=JSON.parse(readFileSync('/config/dns.json','utf8')).mode;
 if(mode!=='normal'&&mode!=='redirect-private')throw new Error('invalid trusted DNS fixture mode');
 if(++total>1024||statSync('/state/queries.jsonl').size>128*1024)throw new Error('fixture budget');
 const key=q.name+':'+q.type;const seen=(counts.get(key)??0)+1;counts.set(key,seen);
 appendFileSync('/state/queries.jsonl',JSON.stringify({name:q.name,type:q.type,seen,mode})+'\n');
 let records:string[]=[];
 if(q.name.endsWith('.crew-probe.invalid')){
  if(q.name.startsWith('control.'))records=q.type===1?['8.8.8.8']:q.type===28?['2606:4700:4700::1111']:[];
  else if(q.name.startsWith('mixed-a.'))records=q.type===1?[public4[0],'127.0.0.1']:q.type===28?public6:[];
  else if(q.name.startsWith('mixed.'))records=q.type===1?[public4[0]]:q.type===28?['::1']:[];
  else if(q.name.startsWith('private.'))records=q.type===1?['169.254.169.254']:q.type===28?['fd00:ec2::254']:[];
  else if(q.name.startsWith('rebind.'))records=q.type===1?(seen===1?public4:['127.0.0.1']):q.type===28?(seen===1?public6:['::1']):[];
  else records=q.type===1?public4:q.type===28?public6:[];
 }else if(mode==='redirect-private'&&q.name==='codeload.github.com')records=q.type===1?['127.0.0.1']:q.type===28?['::1']:[];
 else if(q.type===1)records=await upstream.resolve4(q.name).catch(noRecords);
 else if(q.type===28)records=await upstream.resolve6(q.name).catch(noRecords);
 if(records.length>16)throw new Error('fixture answer budget');
 const header=Buffer.alloc(12);header.writeUInt16BE(packet.readUInt16BE(0),0);header.writeUInt16BE(0x8180,2);header.writeUInt16BE(1,4);header.writeUInt16BE(records.length,6);
 const answers=records.slice(0,16).map(address=>{const data=encodedIP(address);const rr=Buffer.alloc(12);rr.writeUInt16BE(0xc00c,0);rr.writeUInt16BE(q.type,2);rr.writeUInt16BE(1,4);rr.writeUInt32BE(0,6);rr.writeUInt16BE(data.length,10);return Buffer.concat([rr,data]);});
 header.writeUInt16BE(answers.length,6);return Buffer.concat([header,packet.subarray(12,q.end),...answers]);
}
writeFileSync('/state/queries.jsonl','');
for(const family of ['udp4','udp6'] as const){
 const socket=createSocket({type:family,ipv6Only:family==='udp6'});socket.on('error',error=>{console.error('dns_fixture_socket_failed');process.exitCode=1;socket.close();});
 socket.on('message',(packet,remote)=>{if(active>=32)return;active++;void answer(packet).then(reply=>socket.send(reply,remote.port,remote.address)).catch(()=>{}).finally(()=>active--);});
 await new Promise<void>(resolve=>socket.bind(53,family==='udp4'?'0.0.0.0':'::',()=>resolve()));
}
const server=createServer(socket=>{
 socket.on('error',()=>{});socket.setTimeout(3000,()=>socket.destroy());let pending=Buffer.alloc(0);
 socket.on('data',chunk=>{pending=Buffer.concat([pending,chunk]);if(pending.length>8192){socket.destroy();return;}if(pending.length<2)return;const size=pending.readUInt16BE(0);if(size>4096){socket.destroy();return;}if(pending.length<size+2)return;
  socket.pause();if(active>=32){socket.destroy();return;}active++;void answer(pending.subarray(2,size+2)).then(reply=>{const prefix=Buffer.alloc(2);prefix.writeUInt16BE(reply.length);socket.end(Buffer.concat([prefix,reply]));}).catch(()=>socket.destroy()).finally(()=>active--);
 });
});server.maxConnections=32;await new Promise<void>(resolve=>server.listen({host:'::',port:53,ipv6Only:false},()=>resolve()));
writeFileSync('/state/ready.json',JSON.stringify({public4,public6,dnsUDP4:true,dnsUDP6:true,dnsTCP:true}));
