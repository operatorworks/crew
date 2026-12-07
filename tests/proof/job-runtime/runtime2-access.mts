import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { canonicalDigest } from "../../../src/service/canonical-json.ts";
import { brokerRegistryIdentity } from "../../../src/service/job-broker-contract.ts";
import { JobBrokerClient } from "../../../src/service/job-broker-client.ts";
import { JobWorkspaces } from "../../../src/service/job-workspace-client.ts";

// Runs as the trusted execution account inside the owned CI VM, using the
// staged runtime dependency tree rather than the application's node_modules.
registerHooks({resolve(specifier,context,next){if(specifier==="pg")throw new Error("Fixture denies SQL driver imports");return next(specifier,context);}});
await assert.rejects(import("pg"),/Fixture denies SQL driver imports/);
const {readJobRuntimeConfiguration}=await import("../../../src/service/job-runtime-service.ts");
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
assert.equal("databaseUrl" in config.checkout,false);
const candidates=await new JobWorkspaces(config.workspaces).provisionCandidates();
if(!("version" in candidates) || candidates.version!==2)throw new Error("Allocator start authority is unavailable");
assert.equal(candidates.capture,"sql_nonce_v1");
process.stdout.write(JSON.stringify({ checkoutConfigurationVersion: 3, protectedConfigurationReadable: true,
  actualBrokerInventoryReadable: true, runtimeConfigurationContainsNoDatabaseUrl: true,runtimeLoadsWithSqlImportsDenied:true,
  allocatorStartAuthorityAvailable:true,credentialGroupAbsent: true }));
