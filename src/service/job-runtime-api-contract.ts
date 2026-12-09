import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { runtimeAdoption, runtimeRegistry, runtimeAttemptSettled, type RuntimeAttempt } from "./job-runtime-state.ts";
import { egressCoverage } from "./job-egress-coverage.ts";

const containerId = z.string().regex(/^[a-f0-9]{64}$/);
export const maximumRuntimeReplyBytes = 64 * 1024 ** 2;
export function runtimeContainerId(attempt: RuntimeAttempt) {
  const phase = attempt.phase;
  if ("report" in phase && phase.report.kind === "run") return phase.report.execution.kind === "completed" ? phase.report.execution.exit.containerId : phase.report.execution.termination.containerId;
  return "containerId" in phase ? phase.containerId : "exit" in phase ? phase.exit.containerId : null;
}
export const runtimeContainerInventory = z.strictObject({ containerId, name: z.string().min(1).max(512),
  running: z.boolean(), pid: z.int().nonnegative(), verified: z.boolean() });
export const runtimeCoverage = z.strictObject({ registry: runtimeRegistry, network: egressCoverage, containers: z.array(runtimeContainerInventory).max(8192),
  orphanedContainerIds: z.array(containerId).max(8192), changedContainerIds: z.array(containerId).max(8192) }).refine(value => {
  const { registry } = value;
  if (new Set(registry.jobs.map(job => job.jobId)).size !== registry.jobs.length ||
      new Set(registry.attempts.map(attempt => attempt.attemptId)).size !== registry.attempts.length ||
      new Set(registry.attempts.map(attempt => attempt.operationId)).size !== registry.attempts.length ||
      registry.attempts.some(attempt => {
        const authority = registry.jobs.find(job => job.jobId === attempt.jobId);
        return !authority || attempt.generation > authority.generation || attempt.containerName !== `crew-attempt-${attempt.attemptId}`;
      })) return false;
  if (new Set(value.containers.map(container => container.containerId)).size !== value.containers.length) return false;
  const orphaned: string[] = [], changed: string[] = [];
  for (const container of value.containers) {
    const attempt = value.registry.attempts.find(attempt => runtimeContainerId(attempt) === container.containerId || `/${attempt.containerName}` === container.name);
    if (!attempt) orphaned.push(container.containerId);
    else if (!container.verified || `/${attempt.containerName}` !== container.name ||
      (runtimeContainerId(attempt) !== null && runtimeContainerId(attempt) !== container.containerId)) changed.push(container.containerId);
  }
  return canonicalDigest(orphaned) === canonicalDigest(value.orphanedContainerIds) && canonicalDigest(changed) === canonicalDigest(value.changedContainerIds);
});
export const runtimeAdoptionReply = z.strictObject({ generation: z.int().positive(), coverage: runtimeCoverage });
export const runtimeLifecycleReply = z.strictObject({ scope: effectScope, coverage: runtimeCoverage });
// The shared egress bridge can have external DNS/services. Attaching to that
// bridge does not put an external service in a job's process scope. Private job
// bridges and installation-labelled execution/proxy containers remain owned.
export function runtimeUnrecognizedJobEndpoints(value: z.infer<typeof runtimeCoverage>) {
  const known = new Set([...value.containers.map(container => container.containerId), ...value.network.proxies.map(proxy => proxy.id)]);
  return [...new Set(value.network.networks.filter(network => network.jobId !== null).flatMap(network => network.containerIds).filter(id => !known.has(id)))];
}
export function runtimeCoverageSettledFor(value: z.infer<typeof runtimeCoverage>, scope: z.infer<typeof effectScope>, quiesced: boolean) {
  const authority = value.registry.jobs.find(job => job.jobId === scope.jobId);
  if (!authority || authority.generation !== scope.generation || authority.phase === "active" || (quiesced && authority.phase !== "quiesced") ||
    value.orphanedContainerIds.length || value.changedContainerIds.length || value.network.unverifiedResources.length) return false;
  return runtimeCoverageHasNoJobWriters(value, scope);
}
export function runtimeCoverageHasNoJobWriters(value: z.infer<typeof runtimeCoverage>, scope: z.infer<typeof effectScope>) {
  const attempts = value.registry.attempts.filter(attempt => attempt.jobId === scope.jobId);
  return !value.orphanedContainerIds.length && !value.changedContainerIds.length && !value.network.unverifiedResources.length && !runtimeUnrecognizedJobEndpoints(value).length &&
    !value.network.proxies.some(proxy => proxy.jobId === scope.jobId) && !value.network.networks.some(network => network.jobId === scope.jobId) &&
    !value.registry.network?.leases.some(lease => lease.jobId === scope.jobId) && attempts.every(attempt =>
    runtimeAttemptSettled(attempt)) &&
    !value.containers.some(container => attempts.some(attempt => runtimeContainerId(attempt) === container.containerId || `/${attempt.containerName}` === container.name));
}
// A replay reports the saved adoption even after sealing; callers granting
// new dispatch must separately require active authority across every backend.
export function runtimeAdoptionMatches(request: z.infer<typeof runtimeAdoption>, reply: z.infer<typeof runtimeAdoptionReply>) {
  const authority = reply.coverage.registry.jobs.find(job => job.jobId === request.jobId);
  return reply.generation === request.previousGeneration + 1 && authority?.generation === reply.generation && authority.adoptionId === request.adoptionId &&
    !reply.coverage.orphanedContainerIds.length && !reply.coverage.changedContainerIds.length && !reply.coverage.network.unverifiedResources.length && !runtimeUnrecognizedJobEndpoints(reply.coverage).length;
}
