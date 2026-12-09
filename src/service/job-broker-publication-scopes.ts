import { brokerPublicationControlInspection } from "./job-publication-grant-contract.ts";
import { brokerPublicationGrantRequest } from "./job-publication-grant-contract.ts";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerTarget, brokerAdoption, brokerPublicationOwnerMarker,brokerPublicationAncestor, type BrokerAttempt } from "./job-broker-contract.ts";
import { publicationChainRemovalAuthority,brokerOriginalRemovalCertificate } from "./job-broker-original-removal-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-process-contract.ts";
import { brokerCoverage, brokerCoverageSettledFor } from "./job-broker-api-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { pushOriginalEvidence, pushReadPermissionTarget } from "./job-publication-readback-contract.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";
import { brokerPublicationClosedScope } from "./job-publication-renewal-contract.ts";
import { BrokerStateRefused, type BrokerState } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import type { BrokerSources } from "./job-broker-sources.ts";
import type { JobPhysicalStarts } from "./job-physical-start.ts";

type Options = { state: BrokerState; starts: JobPhysicalStarts; processes: BrokerProcesses; sources: BrokerSources;
  coverage(): Promise<z.infer<typeof brokerCoverage>>; verifyOriginal(target:z.infer<typeof brokerTarget>):Promise<BrokerAttempt>;
  verifyPublicationOriginal(target:z.infer<typeof brokerTarget>):Promise<BrokerAttempt> };
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** Compares committed closure with complete retained and actual physical facts.
 * No grant, operation reservation, coding slot or remote read is created here. */
export class BrokerPublicationScopes {
  private readonly options: Options;
  constructor(options: Options) { this.options=options; }
  verifyAdoption(input:unknown) {return VerifiedPublicationAdoption.inspect(this.options,this,input);}
  verifyControl(input:unknown,stopPrior:(scope:z.infer<typeof effectScope>)=>Promise<unknown>) {
    return VerifiedPublicationControl.inspect(this.options,input,stopPrior);
  }
  verifyDischarge(input:unknown) {return VerifiedPublicationDischarge.inspect(this.options,this,input);}
  verifyDischargeResume(input:unknown) {return VerifiedPublicationDischargeResume.inspect(this.options,this,input);}
  async verifyClosed(input:unknown) {
    const target=brokerTarget.parse(input),{starts,state}=this.options;
    const committed=await starts.inspectPublicationChain(target);
    const coverage=brokerCoverage.parse(await this.options.coverage());
    if(canonicalDigest(committed.identity)!==canonicalDigest(brokerRegistryIdentity.strip().parse(coverage.registry)))throw hold();
    for(const [index,ancestor] of committed.ancestors.entries()) {
      const retained=await state.publicationOriginal(ancestor.target),grant=retained.publicationGrant;
      const next=committed.ancestors[index+1]?.target??committed.leaf;
      if(!grant || grant.grantDigest!==ancestor.grantDigest || grant.child.operationId!==next.operationId ||
        grant.child.attemptId!==next.attemptId || grant.preparedDigest!==next.preparedDigest ||
        grant.closedScopeDigest!==canonicalDigest(await this.inspect(ancestor.target)))throw hold();
    }
    const leaf=await this.verifyClosedLeaf(committed);
    if(canonicalDigest(await starts.inspectPublicationChain(target))!==canonicalDigest(committed) ||
      canonicalDigest(await state.status(committed.leaf))!==canonicalDigest(leaf))throw hold();
    return committed;
  }
  async verifyClosedLeaf(committed:Awaited<ReturnType<JobPhysicalStarts["inspectPublicationChain"]>>) {
    const {starts,processes}=this.options,acknowledgment=await starts.inspectOriginalRetirement(committed.leaf);
    if(acknowledgment.kind!=="acknowledged" || acknowledgment.acknowledgment.retired.backend!=="broker" ||
      canonicalDigest(acknowledgment.completion)!==committed.completionDigest ||
      canonicalDigest(acknowledgment.acknowledgment)!==committed.acknowledgmentDigest)throw hold();
    const leaf=await this.options.verifyOriginal(committed.leaf),phase=leaf.phase;
    if(phase.kind!=="retired" || acknowledgment.completion.result.isError || (acknowledgment.acknowledgment.version===2 ?
      canonicalDigest(acknowledgment.acknowledgment.retired.receipt)!==canonicalDigest(leaf) :
      !phase.reconciliation || canonicalDigest(phase.reconciliation)!==canonicalDigest(acknowledgment.acknowledgment)))throw hold();
    for(const reader of leaf.reads??[]) {
      if(reader.phase.kind==="never_launched")continue;
      if(reader.physical?.kind!=="removed")throw hold();
      await processes.proveReadRemoval(reader);
    }
    return leaf;
  }
  async grant(input:unknown) {
    const request=brokerPublicationGrantRequest.parse(input);
    const committed=await this.options.starts.inspectPublicationGrant(request);
    const actual=await this.inspect(request.original);
    if(canonicalDigest(actual)!==canonicalDigest(committed.reviewedScope) ||
      canonicalDigest(await this.options.starts.inspectPublicationGrant(request))!==canonicalDigest(committed))throw hold();
    return this.options.state.savePublicationGrant(committed.grant);
  }
  async inspect(input: unknown) {
    const target = brokerTarget.parse(input), scope = effectScope.strip().parse(target);
    const { state, starts, processes, sources } = this.options;
    const logical = await starts.inspectPublicationClosedReads(target);
    const first = brokerCoverage.parse(await this.options.coverage());
    const identity = brokerRegistryIdentity.strip().parse(first.registry);
    const authority = first.registry.jobs.find(job => job.jobId === scope.jobId);
    if (!authority || authority.generation<scope.generation) throw hold();
    const currentScope={jobId:scope.jobId,generation:authority.generation};
    if (!brokerCoverageSettledFor(first,currentScope,true)) throw hold();
    const seal = await starts.readSeal({ scope, identity });
    if (seal.sealedThrough < logical.readEpoch) throw hold();
    if(authority.generation===scope.generation)await state.syncReadSeal({ seal, revision: authority.readAdmission?.revision ?? 0 });
    // A higher retained authority permanently refuses old-generation launches.
    // Historical access here additionally requires this original's saved grant;
    // ordinary status/adoption keep their existing generation checks.
    const retainedOriginal=()=>authority.generation===scope.generation ? state.status(target) : state.publicationOriginal(target);
    const retained = await retainedOriginal(), phase = retained.phase;
    if (phase.kind !== "uncertain" || phase.launch.kind !== "spent" || !phase.death) throw hold();
    const original = pushOriginalEvidence.parse({ target, handle: phase.launch.handle, start: phase.launch.start,
      exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death });
    if (canonicalDigest(original) !== logical.originalEvidenceDigest) throw hold();
    if(authority.generation===scope.generation)await processes.proveDeath(original.handle);
    else if(canonicalDigest(await this.options.verifyPublicationOriginal(target))!==canonicalDigest(retained))throw hold();
    const readers = [];
    for (const expected of logical.readers) {
      const probe = retained.reads?.find(probe => probe.permission.probeId === expected.target.probeId);
      if (!probe) {
        if (expected.kind !== "revoked") throw hold();
        readers.push({ target: expected.target, kind: "revoked_absent" }); continue;
      }
      if (canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(expected.target)) throw hold();
      const terminal = brokerPushReadTerminal(probe); if (!terminal) throw hold();
      if (expected.kind === "terminal" && canonicalDigest(terminal) !== expected.terminalDigest) throw hold();
      if (probe.phase.kind === "never_launched") {
        // A later retained no-start observation strengthens revoked absence;
        // it does not change the semantic closure reviewed by the owner.
        readers.push(expected.kind === "revoked" ? { target: expected.target, kind: "revoked_absent" } :
          { target: expected.target, kind: "never_launched", terminalDigest: canonicalDigest(terminal) });
      } else {
        if (expected.kind === "revoked" || probe.physical?.kind !== "removed") throw hold();
        await processes.proveReadRemoval(probe);
        readers.push({ target: expected.target, kind: "removed", terminalDigest: canonicalDigest(terminal),
          certificateDigest: canonicalDigest(probe.physical.certificate) });
      }
    }
    if (retained.reads?.some(probe => !logical.readers.some(reader => reader.target.probeId === probe.permission.probeId))) throw hold();
    const before = sources.snapshot();
    if (before.entries.some(entry => entry.scope.jobId === scope.jobId ||
        entry.originals.some(original => canonicalDigest(original) === canonicalDigest(target)))) throw hold();
    const last = brokerCoverage.parse(await this.options.coverage());
    if (!brokerCoverageSettledFor(last,currentScope,true) || canonicalDigest(last.registry.jobs.find(job => job.jobId === scope.jobId)) !==
        canonicalDigest((await state.snapshot()).jobs.find(job => job.jobId === scope.jobId)) ||
        canonicalDigest(await retainedOriginal()) !== canonicalDigest(retained) || sources.snapshot().revision !== before.revision ||
        canonicalDigest(await starts.inspectPublicationClosedReads(target)) !== canonicalDigest(logical)) throw hold();
    const closureDigest = canonicalDigest(logical), readerClosureDigest = canonicalDigest(readers);
    return brokerPublicationClosedScope.parse({ version: 1, identity, original: target, originalEvidenceDigest: logical.originalEvidenceDigest,
      closureDigest, readerClosureDigest, workspaceLeaseDigest: retained.prepared.workspaceLeaseDigest,
      noWritersDigest: canonicalDigest({ originalDeathDigest: canonicalDigest(original.death), closureDigest, readerClosureDigest,
        sealedReadEpoch: logical.readEpoch }) });
  }
}

/** Physical resource retirement only. This proof never changes an ancestor's
 * unknown outcome or substitutes for a subsequent SQL admission decision. */
export class VerifiedPublicationDischarge {
  private readonly record:{target:z.infer<typeof brokerTarget>;terminalDigest:string;
    authority:z.infer<typeof publicationChainRemovalAuthority>;registryDigest:string};
  private constructor(record:VerifiedPublicationDischarge["record"]) {this.record=structuredClone(record);}
  get proof(){return structuredClone(this.record);}
  matchesRegistry(digest:string){return digest===this.record.registryDigest;}
  static async inspect(options:Options,scopes:BrokerPublicationScopes,input:unknown) {
    const target=brokerTarget.parse(input),chain=await scopes.verifyClosed(target);
    const observed=await options.state.lookupPublicationOriginal(target);
    if(observed.kind!=="retained")throw hold();
    const attempt=brokerPublicationAncestor.parse(observed.attempt),first=brokerCoverage.parse(await options.coverage()),
      authority=first.registry.jobs.find(job=>job.jobId===target.jobId);
    if(!authority || authority.generation<chain.leaf.generation ||
      !brokerCoverageSettledFor(first,{jobId:target.jobId,generation:authority.generation},true))throw hold();
    const sources=options.sources.snapshot();
    if(sources.entries.some(entry=>entry.scope.jobId===target.jobId || entry.originals.some(original=>original.jobId===target.jobId)) ||
      canonicalDigest(await options.verifyPublicationOriginal(target))!==canonicalDigest(attempt))throw hold();
    const last=brokerCoverage.parse(await options.coverage());
    if(canonicalDigest(last.registry)!==canonicalDigest(first.registry) ||
      !brokerCoverageSettledFor(last,{jobId:target.jobId,generation:authority.generation},true) ||
      options.sources.snapshot().revision!==sources.revision ||
      canonicalDigest(await options.state.lookupPublicationOriginal(target))!==canonicalDigest(observed) ||
      canonicalDigest(await options.starts.inspectPublicationChain(target))!==canonicalDigest(chain))throw hold();
    return new VerifiedPublicationDischarge({target,terminalDigest:canonicalDigest(attempt),registryDigest:canonicalDigest(last.registry),
      authority:publicationChainRemovalAuthority.parse({kind:"closed_publication_chain",leaf:chain.leaf,chainDigest:canonicalDigest(chain),
        completionDigest:chain.completionDigest,acknowledgmentDigest:chain.acknowledgmentDigest})});
  }
}

/** A saved reduction intent can resume after all in-memory pins are lost.
 * Its original admission is durable; its logical ACK and actual death/absence
 * are independently rechecked before another removal session may use it. */
export class VerifiedPublicationDischargeResume {
  private readonly record:{target:z.infer<typeof brokerTarget>;planDigest:string;snapshotDigest:string};
  private constructor(record:VerifiedPublicationDischargeResume["record"]) {this.record=structuredClone(record);}
  get proof(){return structuredClone(this.record);}
  matchesSnapshot(digest:string){return digest===this.record.snapshotDigest;}
  static async inspect(options:Options,scopes:BrokerPublicationScopes,input:unknown) {
    const target=brokerTarget.parse(input),before=await options.state.privateSnapshot(),
      slot=before.retiring.find(slot=>canonicalDigest(slot.target)===canonicalDigest(target));
    if(!slot || slot.phase.kind!=="removing")throw hold();
    const plan=slot.phase.plan;if(plan.authority.kind!=="closed_publication_chain")throw hold();
    const attempt=brokerPublicationAncestor.parse(before.attempts.find(attempt=>attempt.attemptId===target.attemptId));
    if(canonicalDigest(attempt)!==plan.terminalDigest || canonicalDigest(plan.handle)!==canonicalDigest(attempt.phase.launch.handle))throw hold();
    const chain=await options.starts.inspectPublicationChain(target),authority=publicationChainRemovalAuthority.parse({
      kind:"closed_publication_chain",leaf:chain.leaf,chainDigest:canonicalDigest(chain),
      completionDigest:chain.completionDigest,acknowledgmentDigest:chain.acknowledgmentDigest});
    const job=before.jobs.find(job=>job.jobId===target.jobId),sources=options.sources.snapshot();
    if(canonicalDigest(chain.identity)!==canonicalDigest(brokerRegistryIdentity.strip().parse(before)) ||
      canonicalDigest(plan.authority)!==canonicalDigest(authority) || !job || job.phase!=="quiesced" || job.generation<chain.leaf.generation ||
      sources.entries.some(entry=>entry.scope.jobId===target.jobId || entry.originals.some(original=>original.jobId===target.jobId)))throw hold();
    await scopes.verifyClosedLeaf(chain);
    try {await options.processes.proveDeath(plan.handle);}
    catch {
      const body={version:1,plan,absent:{scope:true,home:true,tmp:true,output:true}};
      const proposed=brokerOriginalRemovalCertificate.parse({...body,evidenceDigest:canonicalDigest(body)});
      await options.processes.proveOriginalRemoval(proposed);
    }
    if(canonicalDigest(await options.starts.inspectPublicationChain(target))!==canonicalDigest(chain) ||
      canonicalDigest(await options.state.privateSnapshot())!==canonicalDigest(before) || options.sources.snapshot().revision!==sources.revision)throw hold();
    return new VerifiedPublicationDischargeResume({target,planDigest:canonicalDigest(plan),snapshotDigest:canonicalDigest(before)});
  }
}

type Adoption=z.infer<typeof brokerAdoption>;
type VerifiedUnknown={target:z.infer<typeof brokerTarget>;grantDigest:string};
type AdoptionProof={kind:"replay";adoption:Adoption;registryDigest:string} |
  {kind:"advance";adoption:Adoption;registryDigest:string;unknowns:VerifiedUnknown[]};

/** Constructed only after committed SQL and actual Root closure agree. It is
 * ephemeral call-local evidence, never a wire request or settlement record. */
export class VerifiedPublicationAdoption {
  private readonly record:AdoptionProof;
  private constructor(proof:AdoptionProof) {this.record=structuredClone(proof);}
  get proof() {return structuredClone(this.record);}
  matchesRegistry(digest:string) {return digest===this.record.registryDigest;}
  static async inspect(options:Options,scopes:BrokerPublicationScopes,input:unknown) {
    const adoption=brokerAdoption.parse(input),first=brokerCoverage.parse(await options.coverage());
    if(first.orphanedScopes.length || first.changedScopes.length)throw hold();
    const identity=brokerRegistryIdentity.strip().parse(first.registry),prior=first.registry.jobs.find(job=>job.jobId===adoption.jobId);
    const named="version" in adoption ? await options.starts.inspectPublicationOwner(adoption) : null;
    if(named && canonicalDigest(named.identity)!==canonicalDigest(identity))throw hold();
    if(prior?.generation===adoption.previousGeneration+1 && prior.adoptionId===adoption.adoptionId) {
      if(prior.phase!=="active" || ("version" in adoption ?
        !prior.publicationOwner || canonicalDigest(prior.publicationOwner)!==canonicalDigest(brokerPublicationOwnerMarker.strip().parse(adoption)) : prior.publicationOwner!==undefined))throw hold();
      if(named) {
        const retained=await options.state.publicationOriginal(named.grant.original);
        if(!retained.publicationGrant || canonicalDigest(retained.publicationGrant)!==canonicalDigest(named.grant))throw hold();
      }
      if(canonicalDigest(await options.state.snapshot())!==canonicalDigest(first.registry))throw hold();
      return new VerifiedPublicationAdoption({kind:"replay",adoption,registryDigest:canonicalDigest(first.registry)});
    }
    const scope={jobId:adoption.jobId,generation:adoption.previousGeneration};
    if(!prior || !brokerCoverageSettledFor(first,scope,true))throw hold();
    const unknowns=new Map<string,VerifiedUnknown>();
    if(named)for(const [index,ancestor] of named.ancestors.entries()) {
      const retained=await options.state.publicationOriginal(ancestor.target),grant=retained.publicationGrant;
      const next=named.ancestors[index+1]?.target;
      if(!grant || grant.grantDigest!==ancestor.grantDigest || (next ? grant.child.operationId!==next.operationId ||
        grant.child.attemptId!==next.attemptId || grant.preparedDigest!==next.preparedDigest : canonicalDigest(grant)!==canonicalDigest(named.grant)) ||
        grant.closedScopeDigest!==canonicalDigest(await scopes.inspect(ancestor.target)))throw hold();
      unknowns.set(ancestor.target.operationId,ancestor);
    }
    for(const attempt of first.registry.attempts.filter(attempt=>attempt.jobId===scope.jobId)) {
      const target=brokerTarget.strip().parse(attempt);
      if(attempt.phase.kind==="uncertain") {
        if(unknowns.has(attempt.operationId))continue;
        const closed=await scopes.verifyClosed(target);
        for(const ancestor of closed.ancestors)unknowns.set(ancestor.target.operationId,ancestor);
      } else {
        if(attempt.phase.kind!=="retired")throw hold();
        await options.verifyOriginal(target);
        for(const reader of attempt.reads??[]) {
          if(reader.phase.kind==="never_launched")continue;
          if(reader.physical?.kind!=="removed")throw hold();
          await options.processes.proveReadRemoval(reader);
        }
      }
    }
    const last=brokerCoverage.parse(await options.coverage());
    if(!brokerCoverageSettledFor(last,scope,true) || canonicalDigest(await options.state.snapshot())!==canonicalDigest(last.registry) ||
      canonicalDigest(last.registry.jobs.find(job=>job.jobId===scope.jobId))!==canonicalDigest((await options.state.snapshot()).jobs.find(job=>job.jobId===scope.jobId)) ||
      named && canonicalDigest(await options.starts.inspectPublicationOwner(adoption))!==canonicalDigest(named))throw hold();
    return new VerifiedPublicationAdoption({kind:"advance",adoption,registryDigest:canonicalDigest(last.registry),unknowns:[...unknowns.values()]});
  }
}

export class VerifiedPublicationControl {
  private readonly record:{inspection:z.infer<typeof brokerPublicationControlInspection>;registryDigest:string};
  private constructor(record:VerifiedPublicationControl["record"]) {this.record=structuredClone(record);}
  get proof() {return structuredClone(this.record);}
  matchesRegistry(digest:string) {return digest===this.record.registryDigest;}
  static async inspect(options:Options,input:unknown,stopPrior:(scope:z.infer<typeof effectScope>)=>Promise<unknown>) {
    const scope=effectScope.parse(input),committed=await options.starts.inspectPublicationControl(scope);
    const first=brokerCoverage.parse(await options.coverage()),prior=first.registry.jobs.find(job=>job.jobId===scope.jobId);
    if(!prior || prior.generation!==scope.generation-1 || prior.phase!=="quiesced" ||
      canonicalDigest(brokerRegistryIdentity.strip().parse(first.registry))!==canonicalDigest(committed.identity))throw hold();
    const original=await options.state.publicationOriginal(committed.grant.original);
    if(!original.publicationGrant || canonicalDigest(original.publicationGrant)!==canonicalDigest(committed.grant))throw hold();
    const previous={jobId:scope.jobId,generation:prior.generation};
    await stopPrior(previous);
    const coverage=brokerCoverage.parse(await options.coverage());
    if(!brokerCoverageSettledFor(coverage,previous,true) || options.sources.snapshot().entries.some(entry=>entry.scope.jobId===scope.jobId || entry.originals.some(original=>original.jobId===scope.jobId)) ||
      canonicalDigest(await options.starts.inspectPublicationControl(scope))!==canonicalDigest(committed) ||
      canonicalDigest(await options.state.snapshot())!==canonicalDigest(coverage.registry))throw hold();
    return new VerifiedPublicationControl({inspection:committed,registryDigest:canonicalDigest(coverage.registry)});
  }
}
