import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { z } from "zod";
import { brokerPrepared, brokerRetirement, brokerRegistryIdentity, brokerTarget } from "../../src/service/job-broker-contract.ts";
import { brokerColdReceipt, brokerNeverLaunchedAbsence } from "../../src/service/job-broker-history-contract.ts";
import { brokerOriginalRemovalPlan } from "../../src/service/job-broker-original-removal-contract.ts";
import { pushReadPermissionTarget } from "../../src/service/job-push-readback-contract.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";

const signed = <T extends object>(value: T) => ({ ...value, evidenceDigest: canonicalDigest(value) });
/** Controlled certificate metadata; no physical absence or committed SQL grant. */
export function syntheticColdReceipt(input: { attempt: z.infer<typeof brokerRetirement>; identity: z.infer<typeof brokerRegistryIdentity>;
  resources: Pick<z.infer<typeof brokerOriginalRemovalPlan>, "lease" | "pins">; authority: z.infer<typeof brokerOriginalRemovalPlan>["authority"];
  neverLaunched?: z.infer<typeof brokerNeverLaunchedAbsence>[] }) {
  const { attempt, identity, resources, authority } = input, target = brokerTarget.strip().parse(attempt);
  const { evidenceDigest: _deathDigest, ...oldDeath } = attempt.phase.death;
  const death = signed({ ...oldDeath, observedAt: new Date(Date.parse(oldDeath.observedAt) + 1000).toISOString() });
  const plan = signed({ version: 1, target, terminalDigest: canonicalDigest(attempt), authority,
    ...resources, handle: attempt.phase.handle, death });
  const certificate = signed({ version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } });
  return brokerColdReceipt.parse(signed({ version: 1, identity, attempt, certificate, neverLaunched: input.neverLaunched ?? [] }));
}
export function syntheticBrokerHistory() {
  // Controlled metadata for decoding/binding. No filesystem absence, SQL ACK,
  // archive publication or source-retention behavior is qualified here.
  const f = syntheticPushReadback({ leaseRoot: "/var/lib/crew/fixture/broker" }), lease = f.lease;
  const prepared = brokerPrepared.parse({ version: 1, backend: "broker", kind: "fetch_repository", descriptorDigest: "1".repeat(64),
    bindingRevision: 1, authorizationDigest: "2".repeat(64), workspaceLeaseDigest: canonicalDigest(lease),
    recipe: { kind: "fetch", plan: { jobId: f.original.target.jobId, operationId: f.original.target.operationId,
      repository: { host: "github.com", owner: "fixture", name: "repository" }, branch: "main", transport: "ssh" } } });
  const target = brokerTarget.parse({ ...f.original.target, preparedDigest: canonicalDigest(prepared) });
  const attempt = brokerRetirement.parse({ ...target, prepared, phase: { kind: "retired", handle: f.original.handle,
    start: { ...f.original.start, ...target }, death: f.original.death, resultDigest: "3".repeat(64), evidenceDigest: "4".repeat(64) } });
  const identity = { installationId: attempt.phase.start.installationId, instanceId: attempt.phase.start.instanceId, policyDigest: "5".repeat(64) };
  const completionDigest = "6".repeat(64), acknowledgment = { version: 2, target, resultDigest: attempt.phase.resultDigest, completionDigest,
    retired: { backend: "broker", receipt: attempt } };
  const handle = attempt.phase.handle, pins = { root: { device: lease.device, inode: lease.rootInode },
    work: { device: lease.device, inode: handle.views.workInode },
    parents: { home: { device: lease.device, inode: "101" }, tmp: { device: lease.device, inode: "102" }, output: { device: lease.device, inode: "103" } },
    children: { home: { device: lease.device, inode: handle.views.homeInode }, tmp: { device: lease.device, inode: handle.views.tmpInode }, output: { device: lease.device, inode: handle.views.outputInode } },
    cgroupRoot: { device: "1", inode: "104" } };
  const receipt = syntheticColdReceipt({ attempt, identity, resources: { lease, pins },
    authority: { kind: "acknowledged", completionDigest, acknowledgmentDigest: canonicalDigest(acknowledgment) } });
  const { children: _children, ...negativePins } = pins;
  const negative = brokerNeverLaunchedAbsence.parse(signed({ version: 1, target: pushReadPermissionTarget(f.permission), terminalDigest: "7".repeat(64),
    lease, bootId: f.read.handle.supervisor.bootId, observedAt: new Date().toISOString(), pins: negativePins, absent: receipt.certificate.absent }));
  return { receipt, negative };
}
