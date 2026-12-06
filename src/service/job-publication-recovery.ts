import { randomUUID } from "node:crypto";
import type { MemberStore } from "./store.ts";
import type { JobEffects } from "./job-effects.ts";
import { JobOperations, OperationRefused, type JobOperation } from "./job-operations.ts";
import { JobRecoveryResults } from "./job-recovery-results.ts";
import { JobRecoveryScopes } from "./job-recovery-scopes.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget } from "./job-broker-contract.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { publicationRenewalClosedReads } from "./job-publication-renewal-contract.ts";
import { publicationRenewalOriginal, preparePublicationRenewalOffer } from "./job-publication-renewal.ts";
import { publicationRenewalEligible } from "./job-publication-renewal-authority.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";
import { pushReadPermissionTarget } from "./job-publication-readback-contract.ts";

type Dependencies={store:Pick<MemberStore,"transaction">;effects:Pick<JobEffects,"quiesce"|"readRetire"|"inspectPublicationScope">};

/** Prepares immutable review data in the existing recovery lane. No operation,
 * inference request, execution slot or remote publication is created here. */
export class JobPublicationRecovery {
  private readonly operations=new JobOperations();
  private readonly scopes=new JobRecoveryScopes();
  private readonly dependencies:Dependencies;
  constructor(dependencies:Dependencies){this.dependencies=dependencies;}
  async prepare(operation:JobOperation):Promise<"scope_ready"|void> {
    if(!publicationRenewalEligible(operation) || operation.generation===null || operation.state.kind!=="uncertain" || operation.delivered)return;
    const {store,effects}=this.dependencies,key={ownerId:operation.ownerId,jobId:operation.jobId,operationId:operation.operationId};
    if(await store.transaction(db=>new JobRecoveryResults().get(db,operation)))return;
    if(await store.transaction(db=>this.scopes.current(db,operation)))return "scope_ready";
    const window=await store.transaction(db=>this.operations.pushReadback(db,key));
    if(!window?.closure || window.verified)return;
    await store.transaction(db=>db.query("SELECT birbcrew_ts.seal_job_publication_renewal_reads($1)",[key]));
    const scope={jobId:operation.jobId,generation:operation.generation};
    const cleanup=await effects.quiesce(scope),retained=cleanup.coverage.broker.registry.attempts.find(attempt=>attempt.operationId===operation.operationId);
    const target=brokerTarget.strip().parse(operation);
    if(!retained || canonicalDigest(physicalStartTarget.strip().parse(retained))!==canonicalDigest(target))throw new OperationRefused("recovery_required");
    const sealed=await store.transaction(db=>this.operations.pushReadback(db,key));
    if(!sealed?.closure || sealed.verified) return;
    for(const probe of sealed.probes) {
      const read=retained.reads?.find(read=>read.permission.probeId===probe.permission.probeId);
      if(!read) {
        if(probe.kind!=="revoked")throw new OperationRefused("recovery_required");
        continue;
      }
      if(canonicalDigest(read.permission)!==canonicalDigest(probe.permission))throw new OperationRefused("operation_conflict");
      const terminal=brokerPushReadTerminal(read);if(!terminal)throw new OperationRefused("recovery_required");
      if(probe.kind==="settled" && canonicalDigest(probe.terminal)!==canonicalDigest(terminal))throw new OperationRefused("operation_conflict");
      if(probe.kind!=="settled")await store.transaction(db=>this.operations.recordPushReadback(db,{...key,terminal}));
      const result=await effects.readRetire(pushReadPermissionTarget(probe.permission));
      if(result.kind==="held")return;
    }
    const closed=await store.transaction(async db=>publicationRenewalClosedReads.parse((await db.query(
      "SELECT birbcrew_ts.inspect_job_publication_closed_reads($1) AS value",[target])).rows[0].value));
    const root=await effects.inspectPublicationScope(target);
    await store.transaction(async db=>{
      const original=await this.operations.get(db,{ownerId:operation.ownerId,operationId:operation.operationId});
      const offer=preparePublicationRenewalOffer({original:publicationRenewalOriginal.parse(original.prepared),
        child:{operationId:randomUUID(),attemptId:randomUUID()},closed,root});
      await this.scopes.recordPublication(db,offer);
    });
    return "scope_ready";
  }
}
