import { brokerPublicationGrantRequest, brokerPublicationGrantInspection, brokerPublicationOwnerAdoption, brokerPublicationOwnerInspection, brokerPublicationChainInspection, brokerPublicationControlInspection } from "./job-publication-grant-contract.ts";
import { physicalStartCatalogDigest } from "./job-tool-catalog.ts";
import type { Pool } from "pg";
import { canonicalDigest } from "./canonical-json.ts";
import { physicalStartTarget, physicalStartRequest, physicalStartDecision, physicalStartInspection } from "./job-physical-start-contract.ts";
import { candidatePhysicalStartRequest } from "./job-candidate-contract.ts";
import { z } from "zod";
import { brokerReadSeal, brokerReadSealQuery } from "./job-broker-read-contract.ts";
import { pushReadTarget, pushReadPermissionTarget, publicationReadJournalProbe, pushReadStartRequest, pushReadStartDecision, publicationReconciledCompletion } from "./job-publication-readback-contract.ts";
import { pushReadRetirementInspection } from "./job-push-read-retirement-contract.ts";
import { publicationRenewalClosedReads } from "./job-publication-renewal-contract.ts";
import { brokerRetirementInspection } from "./job-broker-retirement-inspection.ts";
import { codingJson } from "./coding-json.ts";
import { brokerWatchClaim } from "./job-watch-broker-contract.ts";
import { brokerWatchInspectionRequest,brokerWatchInspection,brokerWatchStartDecision,brokerWatchRetirementRequest } from "./job-watch-start-contract.ts";
import { brokerWatchFrontier } from "./job-watch-journal-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { jobWatchControls } from "./job-watch-budget-contract.ts";

export class PhysicalStartRefused extends Error {
  constructor() { super("physical_start_unproven"); this.name = "PhysicalStartRefused"; }
}

/** Physical services use their own connection, after retaining a real handle.
 * Only a returned `claimed` decision permits opening that handle's gate.
 * Inspection and every repeated claim are facts, never launch permission. */
export class JobPhysicalStarts {
  private readonly pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }
  async assertWatchControls() {
    try {
      const {rows:[row]} = await this.pool.query("SELECT birbcrew_ts.inspect_job_watch_controls() AS controls");
      jobWatchControls.parse(codingJson.read(row?.controls));
    } catch { throw new PhysicalStartRefused(); }
  }
  async inspectWatchFrontier(input:unknown) {
    const identity=brokerRegistryIdentity.parse(input),client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.inspect_job_watch_frontier($1::jsonb) AS frontier",[JSON.stringify(identity)]);
      const frontier=brokerWatchFrontier.parse(codingJson.read(row?.frontier));
      if(canonicalDigest(brokerRegistryIdentity.strip().parse(frontier))!==canonicalDigest(identity))throw new PhysicalStartRefused();
      await client.query("COMMIT");return frontier;
    } catch {await client.query("ROLLBACK").catch(()=>{});throw new PhysicalStartRefused();}finally{client.release();}
  }
  async inspectWatchRead(input:unknown) {
    const request=brokerWatchInspectionRequest.parse(input),client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.inspect_job_watch_read($1::jsonb,$2::jsonb) AS inspection",[JSON.stringify(request.target),JSON.stringify(request.identity)]);
      const inspection=brokerWatchInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(inspection.target)!==canonicalDigest(request.target) || canonicalDigest(inspection.identity)!==canonicalDigest(request.identity))throw new PhysicalStartRefused();
      await client.query("COMMIT");return inspection;
    } catch {await client.query("ROLLBACK").catch(()=>{});throw new PhysicalStartRefused();}finally{client.release();}
  }
  async claimWatchRead(input:unknown) {
    const request=brokerWatchClaim.parse(input),client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[before]}=await client.query("SELECT birbcrew_ts.inspect_job_watch_read($1::jsonb,$2::jsonb) AS inspection",[JSON.stringify(request.target),JSON.stringify(request.identity)]);
      const inspection=brokerWatchInspection.parse(codingJson.read(before?.inspection));
      if(canonicalDigest(inspection.target)!==canonicalDigest(request.target) || canonicalDigest(inspection.identity)!==canonicalDigest(request.identity))throw new PhysicalStartRefused();
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.claim_job_watch_read($1::jsonb) AS decision",[JSON.stringify(request)]);
      const decision=brokerWatchStartDecision.parse(codingJson.read(row?.decision));
      if(canonicalDigest(decision.claim.target)!==canonicalDigest(request.target) || decision.kind==="claimed" && canonicalDigest(decision.claim)!==canonicalDigest(request))throw new PhysicalStartRefused();
      await client.query("COMMIT");return decision;
    } catch {await client.query("ROLLBACK").catch(()=>{});throw new PhysicalStartRefused();}finally{client.release();}
  }
  async retireWatchRead(input:unknown) {
    const request=brokerWatchRetirementRequest.parse(input),client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.retire_job_watch_read($1::jsonb,$2,$3) AS inspection",[JSON.stringify(request.claim),request.certificateDigest,request.acknowledgmentDigest]);
      const inspection=brokerWatchInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(inspection.claim)!==canonicalDigest(request.claim) || inspection.retirement?.certificateDigest!==request.certificateDigest)throw new PhysicalStartRefused();
      await client.query("COMMIT");return inspection;
    } catch {await client.query("ROLLBACK").catch(()=>{});throw new PhysicalStartRefused();}finally{client.release();}
  }
  async inspectPublicationControl(input:unknown) {
    const scope=brokerPublicationControlInspection.shape.scope.parse(input);
    const client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.inspect_job_publication_control($1::jsonb) AS inspection",[JSON.stringify(scope)]);
      const inspection=brokerPublicationControlInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(inspection.scope)!==canonicalDigest(scope))throw new PhysicalStartRefused();
      await client.query("COMMIT");
      return inspection;
    } catch {
      await client.query("ROLLBACK").catch(()=>{});
      throw new PhysicalStartRefused();
    } finally {client.release();}
  }
  async inspectPublicationChain(input:unknown) {
    const target=physicalStartTarget.extend({backend:z.literal("broker")}).parse(input);
    try {
      const {rows:[row]}=await this.pool.query("SELECT birbcrew_ts.inspect_job_publication_chain($1::jsonb) AS inspection",[JSON.stringify(target)]);
      const inspection=brokerPublicationChainInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(inspection.selected)!==canonicalDigest(target))throw new PhysicalStartRefused();
      return inspection;
    } catch {throw new PhysicalStartRefused();}
  }
  async inspectPublicationOwner(input:unknown) {
    const request=brokerPublicationOwnerAdoption.parse(input);
    const client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.inspect_job_publication_owner($1::jsonb) AS inspection",[JSON.stringify(request)]);
      const inspection=brokerPublicationOwnerInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(inspection.adoption)!==canonicalDigest(request))throw new PhysicalStartRefused();
      await client.query("COMMIT");
      return inspection;
    } catch {
      await client.query("ROLLBACK").catch(()=>{});
      throw new PhysicalStartRefused();
    } finally {client.release();}
  }
  async inspectPublicationGrant(input:unknown) {
    const request=brokerPublicationGrantRequest.parse(input);
    const client=await this.pool.connect().catch(()=>{throw new PhysicalStartRefused();});
    try {
      await client.query("BEGIN");
      const {rows:[row]}=await client.query("SELECT birbcrew_ts.inspect_job_publication_grant($1::jsonb) AS inspection",[JSON.stringify(request)]);
      const inspection=brokerPublicationGrantInspection.parse(codingJson.read(row?.inspection));
      if(canonicalDigest(brokerPublicationGrantRequest.strip().parse(inspection.grant))!==canonicalDigest(request))throw new PhysicalStartRefused();
      await client.query("COMMIT");
      return inspection;
    } catch {
      await client.query("ROLLBACK").catch(()=>{});
      throw new PhysicalStartRefused();
    } finally {client.release();}
  }
  async inspectPublicationClosedReads(input: unknown) {
    const target = physicalStartTarget.extend({ backend: z.literal("broker") }).parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_publication_closed_reads($1::jsonb) AS inspection", [JSON.stringify(target)]);
      const inspection = publicationRenewalClosedReads.parse(codingJson.read(row?.inspection));
      if (canonicalDigest(inspection.original) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return inspection;
    } catch { throw new PhysicalStartRefused(); }
  }
  async inspectOriginalRetirement(input: unknown) {
    const target = physicalStartTarget.extend({ backend: z.literal("broker") }).parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_original_retirement($1::jsonb) AS inspection", [JSON.stringify(target)]);
      const inspection = brokerRetirementInspection.parse(codingJson.read(row?.inspection));
      if (canonicalDigest(inspection.target) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return inspection;
    } catch { throw new PhysicalStartRefused(); }
  }
  async inspectPushReadRetirement(input: unknown) {
    const target = pushReadTarget.parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_push_read_retirement($1::jsonb) AS inspection", [JSON.stringify(target)]);
      const inspection = pushReadRetirementInspection.parse(row?.inspection);
      if (canonicalDigest(inspection.target) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return inspection;
    } catch { throw new PhysicalStartRefused(); }
  }
  async inspectReconciledPush(input: unknown) {
    const target = physicalStartTarget.extend({ backend: z.literal("broker") }).parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_reconciled_push($1::jsonb) AS completion", [JSON.stringify(target)]);
      const completion = publicationReconciledCompletion.parse(row?.completion);
      if (canonicalDigest(completion.target) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return completion;
    } catch { throw new PhysicalStartRefused(); }
  }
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
  async inspectPushRead(input: unknown) {
    const target = pushReadTarget.parse(input);
    try {
      const { rows: [row] } = await this.pool.query("SELECT birbcrew_ts.inspect_job_push_read($1::jsonb) AS probe", [JSON.stringify(target)]);
      const probe = publicationReadJournalProbe.parse(row?.probe);
      if (canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      return probe;
    } catch { throw new PhysicalStartRefused(); }
  }
  async claimPushRead(input: unknown) {
    const request = pushReadStartRequest.parse(input);
    const client = await this.pool.connect().catch(() => { throw new PhysicalStartRefused(); });
    try {
      await client.query("BEGIN");
      const { rows: [row] } = await client.query("SELECT birbcrew_ts.claim_job_push_read($1::jsonb) AS decision", [JSON.stringify(request)]);
      const decision = pushReadStartDecision.parse(row?.decision);
      if (canonicalDigest(pushReadTarget.strip().parse(decision.receipt)) !== canonicalDigest(pushReadTarget.strip().parse(request)) ||
        decision.kind === "claimed" && canonicalDigest(pushReadStartRequest.strip().parse(decision.receipt)) !== canonicalDigest(request)) throw new PhysicalStartRefused();
      await client.query("COMMIT"); return decision;
    } catch {
      await client.query("ROLLBACK").catch(() => {}); throw new PhysicalStartRefused();
    } finally { client.release(); }
  }
  async withdrawPushRead(input: unknown) {
    const target = pushReadTarget.parse(input);
    const client = await this.pool.connect().catch(() => { throw new PhysicalStartRefused(); });
    try {
      await client.query("BEGIN");
      const { rows: [row] } = await client.query("SELECT birbcrew_ts.withdraw_job_push_read($1::jsonb) AS probe", [JSON.stringify(target)]);
      const probe = publicationReadJournalProbe.parse(row?.probe);
      if (canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(target)) throw new PhysicalStartRefused();
      await client.query("COMMIT"); return probe;
    } catch {
      await client.query("ROLLBACK").catch(() => {}); throw new PhysicalStartRefused();
    } finally { client.release(); }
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
