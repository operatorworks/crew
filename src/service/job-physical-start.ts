import { physicalStartCatalogDigest } from "./job-tool-catalog.ts";
import type { Pool } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget, physicalStartRequest, physicalStartDecision, physicalStartInspection } from "./job-physical-start-contract.ts";
import { candidatePhysicalStartRequest } from "./job-candidate-contract.ts";
import { z } from "zod";
import { brokerReadSeal, brokerReadSealQuery } from "./job-broker-read-contract.ts";

export class PhysicalStartRefused extends Error {
  constructor() { super("physical_start_unproven"); this.name = "PhysicalStartRefused"; }
}

/** Physical services use their own connection, after retaining a real handle.
 * Only a returned `claimed` decision permits opening that handle's gate.
 * Inspection and every repeated claim are facts, never launch permission. */
export class JobPhysicalStarts {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }
  async readSeal(input: unknown) {
    const request = brokerReadSealQuery.parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_remote_read_seal($1::jsonb,$2::jsonb) AS seal",
        [JSON.stringify(request.scope), JSON.stringify(request.identity)]);
      const seal = brokerReadSeal.parse(row?.seal);
      if (canonicalDigest(brokerReadSealQuery.strip().parse(seal)) !== canonicalDigest(request)) throw new PhysicalStartRefused();
      return seal;
    } catch { throw new PhysicalStartRefused(); }
  }
  async inspect(input: unknown) {
    const target = physicalStartTarget.parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_physical_start($1::jsonb) AS decision",[JSON.stringify(target)]);
      const decision = physicalStartInspection.parse(row?.decision);
      if (decision.kind === "spent" && canonicalDigest(physicalStartTarget.strip().parse(decision.receipt)) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return decision;
    } catch { throw new PhysicalStartRefused(); }
  }
  async claim(input: unknown) {
    const request = physicalStartRequest.parse(input);
    return this.claimRequest(request, "SELECT birbcrew_ts.claim_job_physical_start($1::jsonb,$2::text) AS decision", [JSON.stringify(request), physicalStartCatalogDigest]);
  }
  async claimCandidate(input: unknown) {
    const value = candidatePhysicalStartRequest.parse(input), request = physicalStartRequest.strip().parse(value);
    return this.claimRequest(request, "SELECT birbcrew_ts.claim_job_candidate_start($1::jsonb,$2::text,$3::jsonb,$4::jsonb) AS decision",
      [JSON.stringify(request), physicalStartCatalogDigest, JSON.stringify(value.capture), JSON.stringify(value.workspace)]);
  }
  private async claimRequest(request: z.infer<typeof physicalStartRequest>, sql: string, parameters: string[]) {
    const client = await this.pool.connect().catch(() => { throw new PhysicalStartRefused(); });
    try {
      await client.query("BEGIN");
      const { rows: [row] } = await client.query(sql, parameters);
      const decision = physicalStartDecision.parse(row?.decision);
      if (canonicalDigest(physicalStartTarget.strip().parse(decision.receipt)) !== canonicalDigest(physicalStartTarget.strip().parse(request)) ||
          (decision.kind === "claimed" && (canonicalDigest(physicalStartRequest.strip().parse(decision.receipt)) !== canonicalDigest(request) || decision.receipt.catalogDigest !== physicalStartCatalogDigest))) throw new PhysicalStartRefused();
      await client.query("COMMIT"); return decision;
    } catch {
      await client.query("ROLLBACK").catch(() => {}); throw new PhysicalStartRefused();
    } finally { client.release(); }
  }
}
