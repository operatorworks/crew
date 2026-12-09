/** Failure-only diagnostic under the real execution UID and native lock. */
import { readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { pathToFileURL } from 'node:url';
const deployment = JSON.parse(await readFile('/var/lib/crew/deployment.json', 'utf8'));
const load = path => import(pathToFileURL(deployment.release + '/' + path).href);
const { readJobRuntimeConfiguration, openJobRuntime } = await load('src/service/job-runtime-service.ts');
let bytes = '';
function note(value) { bytes += JSON.stringify(value).slice(0, 16384) + '\n'; }
let opened;
try {
  const config = await readJobRuntimeConfiguration(process.argv[3]);
  const metadata = await lstat(config.docker.socket);
  note({ uid: process.getuid(), euid: process.geteuid(), groups: process.getgroups(),
    socket: { uid: metadata.uid, gid: metadata.gid, mode: metadata.mode & 0o7777,
      isSocket: metadata.isSocket(), realpath: await realpath(config.docker.socket) } });
  for (const path of ['/info', `/images/${config.docker.imageId}/json`]) {
    const result = await new Promise((resolve, reject) => {
      const operation = request({ socketPath: config.docker.socket, path: '/v1.53' + path }, response => {
        let body = '';
        response.on('data', chunk => { body += chunk; if (body.length > 65536) operation.destroy(new Error('Diagnostic bound')); });
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
      });
      operation.setTimeout(5000, () => operation.destroy(new Error('Diagnostic timeout')));
      operation.once('error', reject); operation.end();
    });
    note({ path, result });
  }
  opened = await openJobRuntime(config);
  note({ directProductionOpen: 'passed' });
} catch (error) { note({ error: String(error.stack), cause: String(error.cause?.stack ?? '') }); }
finally { opened?.runtime.close(); }
await writeFile('/var/lib/crew/runtime-state/runtime-startup.private.log', bytes.slice(-65536), { mode: 0o600 });
