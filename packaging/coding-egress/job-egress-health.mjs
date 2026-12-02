import { createConnection } from 'node:net';
import { readEgressProxyConfig } from './job-egress-contract.ts';

const config = readEgressProxyConfig(process.env.CREW_EGRESS_CONFIG);
await Promise.all(config.bind.map(host => new Promise((resolve, reject) => {
  const peer = createConnection({ host, port: 8080 });
  const timer = setTimeout(() => { peer.destroy(); reject(new Error('proxy listener unavailable')); }, 1000);
  peer.once('error', error => { clearTimeout(timer); reject(error); });
  peer.once('connect', () => { clearTimeout(timer); peer.destroy(); resolve(); });
})));
