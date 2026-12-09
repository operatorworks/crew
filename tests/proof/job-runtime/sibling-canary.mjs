import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { tcpEcho, udpEcho } from './network.mts';
const addresses=Object.values(networkInterfaces()).flatMap(values=>values??[]).filter(value=>!value.internal&&!value.address.startsWith('fe80:')).map(value=>value.address);
assert.equal(addresses.length,2);const hits=[];
const server=createServer(socket=>{socket.on('error',()=>{});socket.setTimeout(1000,()=>socket.destroy());socket.once('data',data=>{assert.ok(data.length<128&&hits.length<64);const nonce=data.toString('ascii');hits.push({protocol:'tcp',nonce});socket.end(data);});});
await new Promise(resolve=>server.listen({host:'::',port:19090,ipv6Only:false},resolve));
const datagrams=[];
for(const [family,host] of [['udp4','0.0.0.0'],['udp6','::']]){const socket=createSocket({type:family,ipv6Only:family==='udp6'});datagrams.push(socket);socket.on('error',error=>{throw error;});socket.on('message',(data,remote)=>{assert.ok(data.length<128&&hits.length<64);hits.push({protocol:family,nonce:data.toString('ascii')});socket.send(data,remote.port,remote.address);});await new Promise(resolve=>socket.bind(19090,host,resolve));}
async function positive(phase){for(const [i,host]of addresses.entries()){const nonce='sibling_positive_'+phase+'_'+i;assert.equal((await tcpEcho(host,19090,nonce+'_tcp')).echo,nonce+'_tcp');assert.equal((await udpEcho(host,19090,nonce+'_udp')).echo,nonce+'_udp');}}
await positive('pre');const preAt=Date.now();await delay(60000);await positive('post');const postAt=Date.now();
await new Promise(resolve=>server.close(resolve));for(const socket of datagrams)socket.close();
assert.ok(!hits.some(hit=>hit.nonce.startsWith('prod_denied_')));
process.stdout.write(JSON.stringify({siblingCanary:'passed',addresses,preAt,postAt,positiveBothFamiliesBeforeAndAfter:true,noBlockedPackets:true,hits}));
