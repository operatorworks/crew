import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { tcpEcho, dnsQuery, tunnel, proxyResponse } from './network.mts';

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
  const name = 'no-answer-' + randomUUID() + '.crew-probe.invalid';
  assert.equal((await dnsQuery('127.0.0.11', transport, name, type)).answers ?? 0, 0);
}
// An empty DNS answer alone cannot prove no query leaked. The separate live
// resolver/canary proof remains necessary for that stronger qualification.
process.stdout.write(JSON.stringify({ productionEgressBoundaries: 'passed', publicDependencyThroughIPv6Proxy: true, forbiddenProxyTargetsRefused: true,
  directMetadataConnectionsRefused: true, embeddedDnsNoAnswers: true, liveCanaryLeakCoverage: 'separate-gate' }));
