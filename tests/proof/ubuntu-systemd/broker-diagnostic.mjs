/** Failure-only private diagnostic through the real Root broker launcher. */
import { readFile, writeFile, readdir, lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const deployment = JSON.parse(await readFile('/var/lib/crew/deployment.json', 'utf8'));
const load = path => import(pathToFileURL(deployment.release + '/' + path).href);
const { openJobBroker, readJobBrokerConfiguration } = await load('src/service/job-broker-service.ts');
const { jobBrokerPolicyDigest } = await load('src/service/job-broker-configuration.ts');
const { default: pg } = await load('node_modules/pg/lib/index.js');
const diagnostic = '/var/lib/crew/install-logs/broker-startup.private.log';
let bytes = '';
function note(value) { bytes += JSON.stringify(value).slice(0, 16384) + '\n'; }
try {
  const configuration = await readJobBrokerConfiguration(process.argv[3]);
  const entries = await readdir(configuration.directory), scope = await lstat(configuration.dispatch.cgroupRoot);
  note({ entries, currentNode: process.execPath, expectedNode: configuration.dispatch.node,
    cgroupOwner: scope.uid, cgroupMode: scope.mode & 0o7777 });
  const pool = new pg.Pool({ connectionString: configuration.databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const identity = { installationId: configuration.installationId, instanceId: configuration.instanceId,
      policyDigest: jobBrokerPolicyDigest(configuration) };
    for (const [label, query, values] of [
      ['control', 'SELECT installation_id,instance_id,phase FROM birbcrew_ts.recovery_control', []],
      ['watchControls', 'SELECT birbcrew_ts.inspect_job_watch_controls() AS controls', []],
      ['watchFrontier', 'SELECT birbcrew_ts.inspect_job_watch_frontier($1::jsonb) AS frontier', [JSON.stringify(identity)]],
    ]) {
      try { note({ label, rows: (await pool.query(query, values)).rows }); }
      catch (error) { note({ label, error: String(error.stack) }); }
    }
  } finally { await pool.end(); }
  const opened = await openJobBroker(configuration, entries.includes('broker-instance.json') ? 'open' : 'initialize');
  try { note({ directProductionOpen: 'passed', identity: opened.api.identity }); }
  finally { await opened.close(); }
} catch (error) { note({ error: String(error.stack), cause: String(error.cause?.stack ?? '') }); }
await writeFile(diagnostic, bytes.slice(-65536), { mode: 0o600 });
