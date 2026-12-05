import { constants } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { createInterface } from "node:readline";
import { z } from "zod";
import { BrokerArchive, BrokerArchiveRefused } from "../../src/service/job-broker-archive.ts";
import { brokerPrivateRegistry } from "../../src/service/job-broker-history-contract.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-contract.ts";

/** Standalone storage fixture. Receipt, authority and registry mutations are
 * controlled metadata; Archive's Root/flock/filesystem operations are real.
 * Production BrokerState is deliberately absent: it owns its own one Archive. */
const config = z.strictObject({ ...brokerRegistryIdentity.shape, directory: z.string(), create: z.literal(false), archive: z.literal(true) })
  .parse(JSON.parse(await readFile(process.argv[3], "utf8")));
const configuration = { directory: config.directory, installationId: config.installationId,
  instanceId: config.instanceId, policyDigest: config.policyDigest,
  lockDescriptor: Number(process.env.CREW_BROKER_STATE_FD) };
const archive = await BrokerArchive.open(configuration), root = `/proc/self/fd/${configuration.lockDescriptor}`;
let registry = brokerPrivateRegistry.parse(JSON.parse(await readFile(root + "/broker.json", "utf8")));
async function replace(input: z.infer<typeof brokerPrivateRegistry>) {
  const value = brokerPrivateRegistry.parse({ ...input, revision: registry.revision + 1 });
  const file = await open(root + "/.broker-next", constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
  await rename(root + "/.broker-next", root + "/broker.json");
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await directory.sync(); } finally { await directory.close(); }
  registry = value;
}
process.stdout.write('{"ready":true}\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { action, value, extra } = z.strictObject({ action: z.enum(["private-snapshot", "archive-publish", "archive-operation", "archive-physical", "archive-second", "archive-concurrent"]),
    value: z.unknown().optional(), extra: z.unknown().optional() }).parse(JSON.parse(line));
  try {
    let result: unknown;
    switch (action) {
      case "private-snapshot": result = registry; break;
      case "archive-publish": result = await archive.publish(value); break;
      case "archive-operation": result = await archive.lookupOperation(value); break;
      case "archive-physical": result = await archive.lookupPhysical(value); break;
      case "archive-second": result = await BrokerArchive.open(configuration); break;
      case "archive-concurrent": {
        const scope = z.strictObject({ jobId: z.uuid(), generation: z.int().positive() }).parse(extra);
        // An unrelated metadata entry exercises the same atomic replacement
        // protocol without granting any process or SQL authority.
        await replace({ ...registry, jobs: [...registry.jobs, { ...scope, adoptionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", phase: "quiesced" }] });
        let writes = 1, published = 0, done = false, publication: unknown;
        const writing = (async () => { while (!done && writes < 2048) { await replace(registry); writes++; } })();
        writing.catch(() => {});
        try {
          for (let index = 0; index < 64; index++) {
            const receipt = await archive.publish(value); published++;
            publication = { kind: "published", evidenceDigest: receipt.evidenceDigest };
          }
        } catch (error) { publication = { kind: "held", code: error instanceof BrokerArchiveRefused ? error.code : "invalid_input" }; }
        finally { done = true; await writing; }
        result = { publication, writes, published }; break;
      }
    }
    process.stdout.write(JSON.stringify({ result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ code: error instanceof BrokerArchiveRefused ? error.code : "invalid_input" }) + "\n");
  }
}
