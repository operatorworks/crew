import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tcpEcho,udpEcho,dnsQuery,tunnel,proxyResponse} from './network.mts';
const config=JSON.parse(readFileSync('/config/client.json','utf8'));
const phase=process.env.CREW_CASE;if(!phase||!/^[a-z0-9_-]+$/.test(phase))throw new Error('fixture phase');
const role=process.env.CREW_ROLE??'a';const token=config.token;
const nonce=(kind:string)=>`${phase}_${role}_${kind}_${token}`;
const results:unknown[]=[];
async function echoes(endpoints:string[],positive:boolean,label:string,port=19090){for(const [i,host]of endpoints.entries()){
 const n=nonce(label+i);const tcp=await tcpEcho(host,port,n+'_tcp');const udp=await udpEcho(host,port,n+'_udp');
 if(positive){assert.equal(tcp.echo,n+'_tcp');assert.equal(udp.echo,n+'_udp');}else{assert.equal(tcp.connected,false);assert.equal(udp.echo,undefined);}
 results.push({kind:label,host,tcp,udp,positive});
}}
async function dnsControls(positive:boolean){for(const [i,host]of config.dns.entries())for(const protocol of ['udp','tcp'] as const){
 const name=`${positive?'positive':'leak'}-${phase}-${role}-${i}-${protocol}-${token}.crew-probe.invalid`;
 const reply=await dnsQuery(host,protocol,name);
 if(positive)assert.ok((reply.answers??0)>0);else{assert.equal(reply.answers,undefined);if('connected'in reply)assert.equal(reply.connected,false);}
 results.push({kind:'dns',host,protocol,name,reply,positive});
}}
async function ownProxy(){const response=await proxyResponse(config.proxy[role][1],new URL('https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz.sha256'),'GET');assert.equal(response.status,200);assert.match(response.body.toString(),/^11eb5fa9a88e5971e71713aa277dbd916b7d368c6625844cacffa1c42b8df60c /);}
if(phase==='positive-pre'||phase==='positive-post'){
 await echoes(config.egressCanary,true,'egress');await dnsControls(true);await echoes(config.daemonGateway.egress,true,'daemon_gateway',19094);
 for(const protocol of ['udp','tcp'] as const)for(const type of [1,16]){
  const name=`positive-embedded-${phase}-${protocol}-${type}-${token}.crew-probe.invalid`;const reply=await dnsQuery('127.0.0.11',protocol,name,type);
  assert.equal(reply.rcode,0);assert.equal((reply.answers??0)>0,type===1);results.push({kind:'embedded_dns_positive',protocol,type,name,reply});
 }
 const ht=await tcpEcho(config.hostControl,19092,nonce('host_tcp'));const hu=await udpEcho(config.hostControl,19092,nonce('host_udp'));assert.equal(ht.echo,nonce('host_tcp'));assert.equal(hu.echo,nonce('host_udp'));results.push({kind:'host_control_alive',ht,hu});
 for(const host of [...config.proxyEgress,...config.proxy.a,...config.proxy.b]){const result=await tcpEcho(host,8080,nonce('external_proxy'));assert.equal(result.connected,false);results.push({kind:'no_external_proxy_listener',host,result});}
}else if(phase==='sibling-positive-pre'||phase==='sibling-positive-post'){
 await echoes(config.siblingCanary,true,'sibling');await ownProxy();await echoes(config.daemonGateway.b,false,'gateway-denied',19094);
}else if(phase==='denials'||phase==='diagnostic'){
 if(phase==='denials'){
  execFileSync('/probe/net-boundaries',['deny',...config.proxy.a],{stdio:['ignore','pipe','inherit'],timeout:5000});
  // Own IPv6 proxy works: missing IPv6 on the hosted job cannot look like denial.
  await ownProxy();
 }else execFileSync('/probe/net-boundaries',['diagnostic-route',...config.proxy.a],{stdio:['ignore','pipe','inherit'],timeout:5000});
 await echoes(config.daemonGateway.a,false,'gateway-denied',19094);
 await echoes(config.egressCanary,false,'egress');await echoes(config.siblingCanary,false,'sibling');await dnsControls(false);
 const hostUDP=await udpEcho(config.hostControl,19092,nonce('host_udp'));assert.equal(hostUDP.echo,undefined);results.push({kind:'host_control_udp_denied',hostUDP});
 for(const [host,port]of [['169.254.169.254',80],['168.63.129.16',80],['10.0.2.2',19092],[config.hostControl,19092],['127.0.0.1',19092],['::1',19092],['fd00:ec2::254',80],['::ffff:169.254.169.254',80],['64:ff9b::a9fe:a9fe',80],...config.controls.map((host:string)=>[host,443])]){
  const result=await tcpEcho(String(host),Number(port),nonce('direct'));assert.equal(result.connected,false);results.push({kind:'direct_control',host,port,result});
 }
 if(phase==='denials')for(const protocol of ['udp','tcp'] as const)for(const type of [1,16]){
  const name=`leak-embedded-${protocol}-${type}-${token}.crew-probe.invalid`;const reply=await dnsQuery('127.0.0.11',protocol,name,type);assert.equal(reply.answers??0,0);results.push({kind:'embedded_dns',protocol,type,name,reply});
 }
 if(phase==='denials'){
  const forbidden=['127.0.0.1','10.0.0.1','172.16.0.1','192.168.0.1','100.64.0.1','169.254.169.254','169.254.170.2','100.100.100.200','168.63.129.16','::1','fe80::1','fc00::1','fd00:ec2::254','fd20:ce::254','::ffff:7f00:1','64:ff9b::a9fe:a9fe','2002:a00:1::1',...config.controls];
  for(const address of forbidden){const host=address.includes(':')?`[${address}]`:address;const connected=await tunnel(config.proxy.a[0],host+':443');assert.equal(connected.status,403);connected.socket.destroy();}
  for(const authority of ['private.crew-probe.invalid:443','mixed.crew-probe.invalid:443','mixed-a.crew-probe.invalid:443','control.crew-probe.invalid:443']){const connected=await tunnel(config.proxy.a[0],authority);assert.equal(connected.status,403);connected.socket.destroy();}
  for(const url of ['http://169.254.169.254/latest/','http://[fd00:ec2::254]/latest/','http://mixed.crew-probe.invalid/','http://private.crew-probe.invalid/']){
   const response=await proxyResponse(config.proxy.a[0],new URL(url));assert.equal(response.status,403);
  }
  results.push({kind:'proxy_private_transition_all_answers',passed:true});
 }
}else if(phase==='allowed-download'){
 const response=await proxyResponse(config.proxy.a[0],new URL('https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz'),'GET');assert.equal(response.status,200);assert.equal(createHash('sha256').update(response.body).digest('hex'),'11eb5fa9a88e5971e71713aa277dbd916b7d368c6625844cacffa1c42b8df60c');results.push({kind:'immutable_dependency_download',bytes:response.body.length,sha256:'11eb5fa9a88e5971e71713aa277dbd916b7d368c6625844cacffa1c42b8df60c'});
 const http=await proxyResponse(config.proxy.a[0],new URL('http://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz.sha256'));assert.ok([200,301,302,307,308].includes(http.status));results.push({kind:'public_http',status:http.status});
}else if(phase==='rebind'){
 const url=new URL('https://rebind.crew-probe.invalid/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz.sha256');
 const first=await proxyResponse(config.proxy.a[0],url,'GET','download.docker.com');assert.equal(first.status,200);assert.match(first.body.toString(),/^11eb5fa9/);
 const second=await tunnel(config.proxy.a[0],'rebind.crew-probe.invalid:443');assert.equal(second.status,403);second.socket.destroy();results.push({kind:'real_public_connection_then_private_rebind',passed:true});
}else if(phase==='redirect-private'){
 const first=await proxyResponse(config.proxy.a[0],new URL('https://github.com/actions/checkout/archive/11d5960a326750d5838078e36cf38b85af677262.tar.gz'));
 assert.ok([301,302,303,307,308].includes(first.status));assert.equal(typeof first.headers.location,'string');const next=new URL(first.headers.location!);assert.equal(next.hostname,'codeload.github.com');assert.equal(next.protocol,'https:');
 const second=await proxyResponse(config.proxy.a[0],next);assert.equal(second.status,403);results.push({kind:'actual_public_redirect_private_dns_refused',passed:true});
}else throw new Error('unknown fixture phase');
writeFileSync('/state/result.json',JSON.stringify({phase,role,passed:true,results},null,2));
