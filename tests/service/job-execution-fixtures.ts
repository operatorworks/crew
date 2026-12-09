import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { JobExecutions } from "../../src/service/job-executions.ts";
import { workerTermination } from "../../src/service/job-operation-contract.ts";
import { controlledCleanup } from "./job-effects-fixture.ts";

/** SQL-only controlled receipts. These do not qualify physical backend death. */
export async function releaseInputFixture(db: PoolClient, executions: JobExecutions, input: unknown) {
  const value = z.object({ ownerId: z.string(), jobId: z.uuid(), generation: z.int(), workerId: z.uuid(), termination: workerTermination }).parse(input);
  const execution = await executions.get(db, { ownerId: value.ownerId, jobId: value.jobId });
  if (!execution) throw new Error("Missing controlled execution");
  const installationId = "effects" in execution.state ? execution.state.effects.coverage.identity.installationId :
    "cleanup" in execution.state ? execution.state.cleanup.installationId : randomUUID();
  return { ...value, installationId, effects: controlledCleanup({ installationId, jobId: value.jobId, generation: value.generation, adoptionId: execution.adoptionId }) };
}
export async function releaseSqlFixture(db: PoolClient, executions: JobExecutions, input: unknown) {
  await executions.prepareRelease(db, input);
  return executions.release(db, await releaseInputFixture(db, executions, input));
}
