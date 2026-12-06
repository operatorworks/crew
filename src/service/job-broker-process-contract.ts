import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerLaunchReceipt, brokerResourcePolicy, brokerViewReceipt } from "./job-broker-launch-contract.ts";

const uuid = z.uuid().overwrite(value => value.toLowerCase()), digest = z.string().regex(/^[a-f0-9]{64}$/);
const maximumPid = 4194304;
export const brokerInventoryPolicy = Object.freeze({ scopes: 4096, directoryEntries: 8192, directoryBufferEntries: 32,
  scopePids: brokerResourcePolicy.pids, pidTextBytes: brokerResourcePolicy.pids * (String(maximumPid).length + 1), eventsBytes: 4096 });
export const brokerRegistryIdentity = z.strictObject({ installationId: uuid, instanceId: uuid, policyDigest: digest });
export const brokerActor = z.strictObject({ bootId: uuid, pid: z.int().positive().max(maximumPid), birth: z.string().regex(/^[0-9]{1,20}$/) });
export const brokerScope = z.strictObject({ attemptId: uuid, bootId: uuid, credentialUid: z.int().min(1000).max(60000),
  cgroupInode: z.string().regex(/^[1-9][0-9]{0,19}$/) });
export const brokerScopeInventoryEntry = brokerScope.pick({ attemptId: true, cgroupInode: true }).extend({ populated: z.boolean(),
  pids: z.array(brokerActor.shape.pid).max(brokerInventoryPolicy.scopePids).refine(value => new Set(value).size === value.length) });
export const brokerHandle = z.strictObject({ version: z.literal(1), attemptId: uuid, nonce: digest, resourcePolicyDigest: digest,
  workspaceLeaseDigest: digest, views: brokerViewReceipt,
  deadlineNs: brokerLaunchReceipt.shape.deadlineNs,
  supervisor: brokerActor, worker: brokerActor, credentialUid: z.int().min(1000).max(60000),
  cgroupInode: z.string().regex(/^[1-9][0-9]{0,19}$/) })
  .refine(value => value.supervisor.bootId === value.worker.bootId && value.supervisor.pid !== value.worker.pid && value.resourcePolicyDigest === canonicalDigest(brokerResourcePolicy));
export const brokerDeath = z.strictObject({ version: z.literal(1), attemptId: uuid, bootId: uuid,
  cgroupInode: brokerHandle.shape.cgroupInode, observedBy: brokerActor, observedAt: z.iso.datetime(),
  procsEmpty: z.literal(true), populated: z.literal(false), observedProcesses: z.array(brokerActor).max(65536), observedProcessesGone: z.literal(true), evidenceDigest: digest })
  .refine(({ evidenceDigest, ...value }) => value.bootId === value.observedBy.bootId && value.observedProcesses.every(actor => actor.bootId === value.bootId) &&
    new Set(value.observedProcesses.map(actor => actor.pid)).size === value.observedProcesses.length && evidenceDigest === canonicalDigest(value));
export const brokerExit = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("exit"), code: z.int().min(0).max(255) }),
  z.strictObject({ kind: z.literal("signal"), signal: z.int().min(1).max(64) }),
]);
