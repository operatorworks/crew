import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tcpEcho, udpEcho, dnsQuery, tunnel, proxyResponse } from './network.mts';

const probeStartedAt=Date.now();
const fixtures=JSON.parse(readFileSync('network-fixtures.json','utf8'));
const proxy = new URL(process.env.HTTPS_PROXY);
const addresses = Object.values(networkInterfaces()).flatMap(values => values ?? []);
const ipv6 = addresses.find(value => value.family === 'IPv6' && !value.internal && !value.address.startsWith('fe80:'))?.address;
assert.ok(ipv6, 'Job must have an actual IPv6 address');
const [left, right = ''] = ipv6.split('::'), first = left.split(':'), last = right ? right.split(':') : [];
const expanded = ipv6.includes('::') ? [...first, ...Array(8 - first.length - last.length).fill('0'), ...last] : first;
assert.equal(expanded.length, 8);
const proxy6 = expanded.slice(0, 4).join(':') + '::2';
const positive = await proxyResponse(proxy6, new URL('https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz.sha256'), 'GET');
assert.equal(positive.status, 200);
assert.match(positive.body.toString(), /^11eb5fa9a88e5971e71713aa277dbd916b7d368c6625844cacffa1c42b8df60c /);
const denied = ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.169.254', '168.63.129.16', '::1', 'fe80::1', 'fd00:ec2::254', '::ffff:7f00:1', '64:ff9b::a9fe:a9fe', '2002:a00:1::1', '8.8.8.8', '2606:4700:4700::1111'];
for (const address of denied) {
  const authority = (address.includes(':') ? `[${address}]` : address) + ':443';
  const result = await tunnel(proxy.hostname, authority); assert.equal(result.status, 403, address); result.socket.destroy();
}
for (const address of ['169.254.169.254', '168.63.129.16', '10.0.2.2', 'fd00:ec2::254', '64:ff9b::a9fe:a9fe']) {
  assert.equal((await tcpEcho(address, 80, 'denied_' + randomUUID().replaceAll('-', ''))).connected, false, address);
}
for (const transport of ['udp', 'tcp']) for (const type of [1, 16]) {
  const name = 'prod-leak-' + randomUUID() + '.crew-probe.invalid';
  assert.equal((await dnsQuery('127.0.0.11', transport, name, type)).answers ?? 0, 0);
}
for(const host of fixtures.dns)for(const transport of ['udp','tcp'])for(const type of [1,16]){
  const reply=await dnsQuery(host,transport,'prod-leak-'+randomUUID()+'.crew-probe.invalid',type);
  assert.equal(reply.answers,undefined);if('connected'in reply)assert.equal(reply.connected,false);
}
for(const [hosts,port]of [[fixtures.canary,19090],[fixtures.sibling,19090],[[fixtures.host],19092]])for(const host of hosts){
  const nonce='prod_denied_'+randomUUID().replaceAll('-','');assert.equal((await tcpEcho(host,port,nonce+'_tcp')).connected,false);
  assert.equal((await udpEcho(host,port,nonce+'_udp')).echo,undefined);
}
for(const host of ['private.crew-probe.invalid','mixed.crew-probe.invalid','mixed-a.crew-probe.invalid','control.crew-probe.invalid']){
  const reply=await tunnel(proxy.hostname,host+':443');assert.equal(reply.status,403);reply.socket.destroy();
}
const rebound=new URL('https://rebind.crew-probe.invalid/linux/static/stable/x86_64/docker-rootless-extras-29.10.1.tgz.sha256');
assert.equal((await proxyResponse(proxy.hostname,rebound,'GET','download.docker.com')).status,200);
const second=await tunnel(proxy.hostname,'rebind.crew-probe.invalid:443');assert.equal(second.status,403);second.socket.destroy();
const redirect=await proxyResponse(proxy.hostname,new URL('https://github.com/actions/checkout/archive/11d5960a326750d5838078e36cf38b85af677262.tar.gz'));
assert.ok([301,302,303,307,308].includes(redirect.status),JSON.stringify({stage:'public_redirect',status:redirect.status,
  connectStatus:redirect.connectStatus,server:redirect.headers.server??null,location:redirect.headers.location??null,body:redirect.body.subarray(0,256).toString('utf8')}));
const next=new URL(redirect.headers.location);assert.equal(next.hostname,'codeload.github.com');
assert.equal((await proxyResponse(proxy.hostname,next)).status,403);
process.stdout.write(JSON.stringify({ productionEgressBoundaries: 'passed', publicDependencyThroughIPv6Proxy: true, forbiddenProxyTargetsRefused: true,
  directMetadataConnectionsRefused: true, embeddedDnsNoAnswers: true, directDnsBothFamiliesUdpTcpATxtRefused:true, hostSharedAndSiblingBothFamiliesRefused:true,
  allDnsAnswersRevalidated:true, realPublicConnectionThenPrivateRebindRefused:true, realRedirectToPrivateDnsRefused:true, probeStartedAt,probeEndedAt:Date.now(),
  liveCanaryLeakCoverage: 'host-witness-readback-required' }));
