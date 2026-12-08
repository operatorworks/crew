import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { restoredAuthorityFloor, restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { restoredHistorySelector } from "./job-restored-history-contract.ts";
import { fenceEpochLimit } from "./recovery-fence.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const acceptedRestoreFloors = z.array(restoredAuthorityFloor).max(1024)
  .refine(floors => new Set(floors.map(floor => floor.jobId)).size === floors.length)
  .transform(floors => floors.toSorted((left, right) => left.jobId.localeCompare(right.jobId)));
export const acceptedRestoreTransfer = z.strictObject({ version: z.literal(1), installationId: uuid, generation: uuid,
  manifestSha256: digest, artifactSourceInstance: uuid, transferredFromInstance: uuid, targetInstance: uuid,
  epoch: z.int().positive().max(fenceEpochLimit - 1), inventoryDigest: digest, sqlFloors: acceptedRestoreFloors })
  .refine(value => value.artifactSourceInstance !== value.targetInstance && value.transferredFromInstance !== value.targetInstance);
export const acceptedRestoreHistory = z.strictObject({ selector: restoredHistorySelector, imported: restoredAuthorityImport, importDigest: digest })
  .refine(value => canonicalDigest(value.imported) === value.importDigest);
export const acceptedRestore = z.strictObject({ transfer: acceptedRestoreTransfer, history: z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unbound") }),
  z.strictObject({ kind: z.literal("bound"), binding: acceptedRestoreHistory }),
]) }).refine(value => value.history.kind === "unbound" ||
  value.history.binding.imported.installationId === value.transfer.installationId &&
  value.history.binding.imported.generation === value.transfer.generation &&
  value.history.binding.imported.manifestSha256 === value.transfer.manifestSha256 &&
  value.history.binding.imported.epoch === value.transfer.epoch &&
  value.history.binding.imported.sourceBroker.instanceId === value.transfer.artifactSourceInstance &&
  value.history.binding.imported.targetBroker.instanceId === value.transfer.targetInstance &&
  canonicalDigest(value.history.binding.imported.floors) === canonicalDigest(value.transfer.sqlFloors));
export const acceptedRestoreMap = z.record(z.string(), acceptedRestore).refine(records => Object.entries(records).every(([key, record]) =>
  key === acceptedRestoreKey(record.transfer)));
export function acceptedRestoreKey(transfer: z.infer<typeof acceptedRestoreTransfer>) { return `${transfer.targetInstance}:${transfer.epoch}`; }
