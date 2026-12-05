import assert from "node:assert/strict";
import { Pool } from "pg";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { brokerRegistryIdentity } from "../../../src/service/job-broker-contract.ts";
import { JobBrokerClient } from "../../../src/service/job-broker-client.ts";
import { readJobRuntimeConfiguration } from "../../../src/service/job-runtime-service.ts";

// Runs as the trusted execution account inside the owned CI VM, using the
// staged runtime dependency tree rather than the application's node_modules.
const config = await readJobRuntimeConfiguration(process.argv[2]);
assert.equal(config.version, 3);
if (config.version !== 3) throw new Error("qualification_configuration_required");
assert.equal(process.getuid?.(), config.api.executionUid);
assert.equal(process.getgid?.(), config.api.executionGid);
assert.ok(process.getgroups?.().includes(config.checkout.broker.clientGid));
assert.equal(process.getgroups?.().includes(2000), false);
assert.notEqual(config.checkout.broker.clientGid, config.api.executionGid);
assert.notEqual(config.checkout.broker.clientGid, config.api.clientGid);
const inventory = await new JobBrokerClient(config.checkout.broker).inventory();
assert.equal(canonicalDigest(brokerRegistryIdentity.strip().parse(inventory.registry)), canonicalDigest(config.checkout.broker.identity));
const pool = new Pool({ connectionString: config.checkout.databaseUrl, max: 1, connectionTimeoutMillis: 10000, query_timeout: 10000 });
try {
  const { rows } = await pool.query("SELECT 1::int AS value");
  assert.deepEqual(rows, [{ value: 1 }]);
} finally { await pool.end(); }
process.stdout.write(JSON.stringify({ checkoutConfigurationVersion: 3, protectedConfigurationReadable: true,
  actualBrokerInventoryReadable: true, stagedSqlDriverConnected: true, credentialGroupAbsent: true }));
