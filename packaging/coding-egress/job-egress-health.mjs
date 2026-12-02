import { readFileSync } from 'node:fs';
import { createConnection, isIP } from 'node:net';

const config = JSON.parse(readFileSync('/config/proxy.json', 'utf8'));
if (!Array.isArray(config.bind) || config.bind.length !== 2 || config.bind.some(value => typeof value !== 'string' || !isIP(value))) process.exit(1);
await Promise.all(config.bind.map(host => new Promise((resolve, reject) => {
  const peer = createConnection({ host, port: 8080 });
  const timer = setTimeout(() => { peer.destroy(); reject(new Error('proxy listener unavailable')); }, 1000);
  peer.once('error', error => { clearTimeout(timer); reject(error); });
  peer.once('connect', () => { clearTimeout(timer); peer.destroy(); resolve(); });
})));
