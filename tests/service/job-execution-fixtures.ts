import type { PoolClient } from "pg";
import type { JobExecutions } from "../../src/service/job-executions.ts";

/** SQL-only fixture convenience. Physical runtime acknowledgments are exercised
 * separately by the scoped-worker and rootless integration proofs. */
export async function releaseSqlFixture(db: PoolClient, executions: JobExecutions, input: unknown) {
  await executions.prepareRelease(db, input);
  return executions.release(db, input);
}
