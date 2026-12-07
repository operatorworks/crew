import type { VerifiedPublicationAdoption, VerifiedPublicationControl,VerifiedPublicationDischarge,VerifiedPublicationDischargeResume } from "./job-broker-publication-scopes.ts";
import { brokerPublicationGrant } from "./job-publication-grant-contract.ts";
import { publicationRenewalOriginal, publicationRenewalAnchor } from "./job-publication-renewal.ts";
import { brokerWorkerEvidence } from "./job-broker-facts.ts";
import { constants, fstatSync, readFileSync } from "node:fs";
import { lstat, open, readdir, realpath, rename, statfs, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Writable } from "node:stream";
import { z } from "zod";
import { restoredAuthorityImport } from "./job-authority-import-contract.ts";
import { canonicalDigest } from "./canonical-json.ts";
import { effectScope } from "./job-operation-contract.ts";
import { physicalStartDecision } from "./job-physical-start-contract.ts";
import { brokerAdoption, brokerOrdinaryAdoption, brokerPublicationOwnerMarker, brokerAttempt, brokerAttemptIds, brokerDeath, brokerExit, brokerHandle, brokerIntent, brokerOwnedPhysicalScopes, brokerRegistry, brokerRegistryIdentity, brokerRetirement,brokerGcTerminalAttempt,brokerPublicationAncestor, brokerScope, brokerTarget, brokerRefusalCode, type BrokerAttempt } from "./job-broker-contract.ts";
import { operationResult } from "./job-operation-contract.ts";
import { brokerReadSeal } from "./job-broker-read-contract.ts";
import { brokerReadRemovalPolicy, brokerReadRemovalPlan, brokerReadRemovalCertificate } from "./job-broker-read-removal-contract.ts";
import { brokerPushReadProbe, brokerPushReadLost, brokerPushReadUnproven, brokerPushReadTerminal, type BrokerPushReadProbe } from "./job-broker-read-state-contract.ts";
import { pushReadRetirementInspection } from "./job-push-read-retirement-contract.ts";
import { pushOriginalEvidence, pushReadbackPolicy, publicationReadPermission, pushReadPermissionTarget, pushReadTarget,
  pushReadStartDecision, publicationReadReceipt, publicationReadJournalProbe, publicationReadNeverLaunchedReceipt, publicationReconciledCompletion, publicationReconciledRetirement } from "./job-publication-readback-contract.ts";

import { brokerPrivateRegistry, brokerPublicRegistry, brokerRegistryGrowthBytes, brokerHistoryPolicy, brokerColdReceipt, brokerNeverLaunchedAbsence, brokerOriginalGcSlot } from "./job-broker-history-contract.ts";
import { brokerOriginalRemovalPlan, brokerOriginalRemovalCertificate } from "./job-broker-original-removal-contract.ts";
import { brokerRetirementInspection } from "./job-broker-retirement-inspection.ts";
import type { BrokerLaunchFence } from "./job-broker-launch-fence.ts";
import { BrokerArchive, BrokerArchiveRefused } from "./job-broker-archive.ts";
import { BrokerWatchJournal } from "./job-watch-journal.ts";

const identity = brokerRegistryIdentity;
const pendingRegistry = ".broker-next";
const configuration = identity.extend({ directory: z.string().refine(value => isAbsolute(value) && value !== "/"),
  lockDescriptor: z.int().min(3).max(64) });
const completion = z.strictObject({ result: operationResult, exit: brokerExit, death: brokerDeath, outputDigest: z.string().regex(/^[a-f0-9]{64}$/), worker: brokerWorkerEvidence.optional() });
type Registry = z.infer<typeof brokerPrivateRegistry>;
type Receipt = z.infer<typeof brokerColdReceipt>;
type GcPhase = z.infer<typeof brokerOriginalGcSlot>["phase"];
export type BrokerOriginalObservation = { kind: "retained"; attempt: BrokerAttempt } |
  { kind: "removing"; attempt: Receipt["attempt"]; plan: Extract<GcPhase, { kind: "removing" }>["plan"] } |
  { kind: "absent"; attempt: Receipt["attempt"]; certificate: Extract<GcPhase, { kind: "absent" }>["certificate"] } |
  { kind: "publishing"; attempt: Receipt["attempt"]; publication: Extract<GcPhase, { kind: "publishing" }> } |
  { kind: "archived"; attempt: Receipt["attempt"]; receipt: Receipt };
type HistoryQuery = { kind: "original"; target: z.infer<typeof brokerTarget> } | { kind: "read"; target: z.infer<typeof pushReadTarget> };
type HistoryKey = { kind: "operation" | "physical"; id: string };
type HistoryFact = { key: HistoryKey; value: Awaited<ReturnType<BrokerArchive["lookupPhysical"]>> };
const keyIdentity = (key: HistoryKey) => `${key.kind}:${key.id}`;
const receiptKeys = (receipt: Receipt): HistoryKey[] => [{ kind: "operation", id: receipt.attempt.operationId },
  ...brokerAttemptIds({ attempts: [receipt.attempt] }).map(id => ({ kind: "physical", id } satisfies HistoryKey))];
export class BrokerStateRefused extends Error {
  readonly code: z.infer<typeof brokerRefusalCode>;
  constructor(code: BrokerStateRefused["code"]) { super(code); this.name = "BrokerStateRefused"; this.code = code; }
}
const refuse = (code: BrokerStateRefused["code"]): never => { throw new BrokerStateRefused(code); };
const hold = (): never => refuse("broker_recovery_required");
const unsettled = (attempt: BrokerAttempt) => brokerOwnedPhysicalScopes({ attempts: [attempt] }).some(record => record.unproven || record.cleanupPending);
function lost(attempt: BrokerAttempt, reason: Extract<BrokerAttempt["phase"], { kind: "uncertain" }>["reason"]) {
  if (attempt.reads) attempt = { ...attempt, reads: attempt.reads.map(probe => brokerPushReadLost(probe, reason === "termination_requested" ? "cancelled" : reason)) };
  const phase = attempt.phase;
  if (phase.kind === "completed" || phase.kind === "retired" || phase.kind === "uncertain") return attempt;
  const launch = phase.kind === "intent" ? { kind: "intent" } : phase.kind === "gated" ? { kind: "gated", handle: phase.handle } :
    { kind: "spent", handle: phase.handle, start: phase.start };
  return brokerAttempt.parse({ ...attempt, phase: { kind: "uncertain", launch, reason, death: null,
    ...(phase.closeObservation ? { closeObservation: phase.closeObservation } : {}) } });
}

/** Physical receipts, never logical permission. The caller holds a real kernel
 * directory lock inherited across exec. Root service admission and SQL start
 * claims remain independent boundaries; opening state never grants a start. */
export class BrokerState {
  private tail = Promise.resolve();
  private broken = false;
  private initialized = false;
  private readonly config: z.infer<typeof configuration>;
  private readonly root: string;
  private value: Registry;
  private archive: BrokerArchive | null = null;
  private watch: BrokerWatchJournal | null = null;
  private constructor(config: z.infer<typeof configuration>, value: Registry) {
    this.config = config; this.root = `/proc/self/fd/${config.lockDescriptor}`; this.value = value;
  }
  /** Explicit first provisioning only. A surviving marker or any file refuses
   * initialization; loss of an existing registry cannot silently start over. */
  static async create(input: unknown) { return this.acquire(input, true); }
  static async open(input: unknown) { return this.acquire(input, false); }
  static async openRoot(input: { configuration: unknown; mode: "open" | "initialize" }) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    return this.acquire(input.configuration, input.mode === "initialize", true);
  }
  static async importRoot(input:{configuration:unknown;restoration:unknown}) {
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)return hold();
    const config=configuration.parse(input.configuration),value=restoredAuthorityImport.parse(input.restoration);
    if(canonicalDigest(identity.strip().parse(config))!==canonicalDigest(value.targetBroker))return hold();
    let create=false;
    try{await lstat(join(config.directory,"broker-instance.json"));}
    catch(error){if(error instanceof Error && "code" in error && error.code==="ENOENT")create=true;else throw error;}
    const state=await this.acquire(config,create,true,false);
    return state.importQuiesced(value);
  }
  private static async acquire(input: unknown, create: boolean, history = false, restart = true) {
    const config = configuration.parse(input);
    const state = new BrokerState(config, brokerPrivateRegistry.parse({ ...identity.strip().parse(config), version: 2, revision: 0, jobs: [], attempts: [], retiring: [] }));
    await state.verify();
    if (create) {
      if ((await readdir(state.root)).length) return hold();
      await state.writeNew("broker-instance.json", JSON.stringify(identity.strip().parse(config)));
      await state.persist(state.value); state.initialized = true;
    } else {
      try {
        const marker = identity.parse(await state.read("broker-instance.json"));
        const saved = brokerPrivateRegistry.parse(await state.read("broker.json"));
        if (canonicalDigest(marker) !== canonicalDigest(identity.strip().parse(config)) || canonicalDigest(identity.strip().parse(saved)) !== canonicalDigest(marker)) return hold();
        state.value = saved;
        if (!history) await state.noHistory();
        state.initialized = true;
        if(restart){
          await state.discardPendingRegistry();
          // A new service cannot possess the old one's live pipe. Even a retained
          // gated handle is read/termination evidence, never permission to reopen.
          await state.persist({ ...saved, jobs: saved.jobs.map(job => {
            const phase = job.phase === "active" ? "quiescing" : job.phase;
            return { ...job, phase, ...(job.readAdmission ? { readAdmission: { ...job.readAdmission, pending: true } } : {}) };
          }),
            attempts: saved.attempts.map(attempt => lost(attempt, "service_restarted")) });
        }
      } catch { return hold(); }
    }
    if (history) state.archive = await BrokerArchive.open(config);
    else await state.noHistory();
    return state;
  }
  /** State-only metadata fixtures cannot treat an unseen archive as a miss. */
  private async noHistory() {
    if (this.value.retiring.length) return hold();
    try { await lstat(join(this.root, "history")); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
    return hold();
  }
  private async verify() {
    if (this.broken) return hold();
    try {
      const uid = process.getuid?.(), fd = this.config.lockDescriptor;
      if (uid === undefined || uid !== process.geteuid?.()) return hold();
      const metadata = await lstat(this.config.directory, { bigint: true }), pinned = fstatSync(fd, { bigint: true });
      const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
      const lock = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+\S+:(\d+)\s+0\s+EOF$/m.exec(info);
      if (!metadata.isDirectory() || metadata.uid !== BigInt(uid) || (metadata.mode & 0o7777n) !== 0o700n || !pinned.isDirectory() ||
        metadata.dev !== pinned.dev || metadata.ino !== pinned.ino || await realpath(this.config.directory) !== this.config.directory ||
        !lock || Number(lock[1]) !== process.pid || BigInt(lock[2]) !== pinned.ino) return hold();
      if (this.initialized && (canonicalDigest(await this.read("broker-instance.json")) !== canonicalDigest(identity.strip().parse(this.config)) ||
        canonicalDigest(await this.read("broker.json")) !== canonicalDigest(this.value))) return hold();
    } catch { this.broken = true; return hold(); }
  }
  private serial<T>(run: () => Promise<T>) {
    const next = this.tail.then(async () => { await this.verify(); return run(); });
    this.tail = next.then(() => {}, () => {}); return next;
  }
  private async coldFacts(query: HistoryQuery) {
    if (!this.archive) { await this.noHistory(); return []; }
    const archive = this.archive, target = query.kind === "original" ? query.target : query.target.original;
    const keys: HistoryKey[] = [{ kind: "operation", id: target.operationId }, { kind: "physical", id: target.attemptId },
      ...query.kind === "read" ? [{ kind: "physical", id: query.target.probeId } satisfies HistoryKey] : []];
    const facts = new Map<string, HistoryFact>();
    const read = async (key: HistoryKey) => {
      const name = keyIdentity(key), prior = facts.get(name); if (prior) return prior;
      const value = key.kind === "operation" ? await archive.lookupOperation(key.id) : await archive.lookupPhysical(key.id);
      const fact = { key, value }; facts.set(name, fact); return fact;
    };
    try {
      const roots: Receipt[] = [];
      for (const key of keys) { const found = await read(key); if (found.value) roots.push(found.value.receipt); }
      // Only the bounded query roots are followed. A conflicting closure cannot
      // make us traverse a graph of unrelated history.
      for (const receipt of roots) for (const key of receiptKeys(receipt)) {
        const fact = await read(key);
        if (fact.value && canonicalDigest(fact.value.receipt) !== canonicalDigest(receipt)) return hold();
      }
      return [...facts.values()];
    } catch (error) {
      if (error instanceof BrokerArchiveRefused) return refuse(error.code);
      return hold();
    }
  }
  private validateCold(facts: HistoryFact[]) {
    const receipts = new Map<string, Receipt>();
    for (const fact of facts) if (fact.value) receipts.set(canonicalDigest(fact.value.receipt), fact.value.receipt);
    for (const [digest, receipt] of receipts) {
      const physical = brokerAttemptIds({ attempts: [receipt.attempt] });
      if (new Set(physical).size !== physical.length) return hold();
      const overlapping = this.value.attempts.filter(attempt => attempt.operationId === receipt.attempt.operationId ||
        brokerAttemptIds({ attempts: [attempt] }).some(id => physical.includes(id)));
      const hot = overlapping[0], slot = hot && this.value.retiring.find(slot => slot.target.attemptId === hot.attemptId);
      const publishing = overlapping.length === 1 && canonicalDigest(hot) === canonicalDigest(receipt.attempt) &&
        slot?.phase.kind === "publishing" && slot.phase.archiveDigest === digest;
      if (overlapping.length && !publishing) return hold();
      for (const key of receiptKeys(receipt)) {
        const fact = facts.find(fact => keyIdentity(fact.key) === keyIdentity(key));
        if (!fact || !fact.value && !publishing || fact.value && canonicalDigest(fact.value.receipt) !== digest) return hold();
      }
    }
    return [...receipts.values()];
  }
  /** Capture and commit are short State turns. No history I/O or retry holds
   * this queue or either dispatcher's native-launch admission. */
  private async historical<T>(query: HistoryQuery, decide: (receipts: Receipt[]) => Promise<T>): Promise<T> {
    for (;;) {
      const revision = await this.serial(async () => this.value.revision);
      const facts = await this.coldFacts(query);
      const result = await this.serial(async (): Promise<{ kind: "retry" } | { kind: "resolved"; value: T }> => {
        if (this.value.revision !== revision) return { kind: "retry" };
        const receipts = this.validateCold(facts);
        if (!this.archive) await this.noHistory();
        return { kind: "resolved", value: await decide(receipts) };
      });
      if (result.kind === "resolved") return result.value;
    }
  }
  private originalFor(target: z.infer<typeof brokerTarget>, receipts: Receipt[]) {
    const matches = (attempt: BrokerAttempt) => attempt.operationId === target.operationId || brokerAttemptIds({ attempts: [attempt] }).includes(target.attemptId);
    const hot = this.value.attempts.find(matches), cold = receipts.find(receipt => matches(receipt.attempt));
    const attempt = hot ?? cold?.attempt;
    if (!attempt || canonicalDigest(brokerTarget.strip().parse(attempt)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return attempt;
  }
  private historicalAttempt(target:z.infer<typeof brokerTarget>,receipts:Receipt[]) {
    const attempt=this.originalFor(target,receipts);
    if(this.value.attempts.includes(attempt) && attempt.phase.kind!=="retired")this.authority(target);
    return attempt;
  }
  async snapshot() { return this.serial(async () => structuredClone(brokerPublicRegistry(this.value))); }
  async openWatchJournal(frontier:unknown) {
    return this.serial(async()=>{
      if(!this.watch)this.watch=await BrokerWatchJournal.open({root:this.root,identity:identity.strip().parse(this.config),frontier,
        serial:operation=>this.serial(operation)});
      return this.watch;
    });
  }
  async privateSnapshot() { return this.serial(async () => structuredClone(this.value)); }
  /** Root's private retirement owner supplies committed SQL facts and fresh
   * pinned physical evidence. Neither is accepted from the public socket. */
  beginOriginalRemoval(input: unknown) {
    const { target, inspection, plan } = z.strictObject({ target: brokerTarget,
      inspection: brokerRetirementInspection, plan: brokerOriginalRemovalPlan }).parse(input);
    return this.serial(async () => {
      if (!this.archive || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
      const attempt = brokerRetirement.parse(this.retainedHot(target));
      if (inspection.kind !== "acknowledged" || inspection.acknowledgment.retired.backend !== "broker") return hold();
      const authority = { kind: "acknowledged", completionDigest: canonicalDigest(inspection.completion), acknowledgmentDigest: canonicalDigest(inspection.acknowledgment) };
      if (canonicalDigest(inspection.target) !== canonicalDigest(target) || canonicalDigest(plan.target) !== canonicalDigest(target) ||
          canonicalDigest(inspection.acknowledgment.retired.receipt) !== canonicalDigest(attempt) ||
          canonicalDigest(plan.authority) !== canonicalDigest(authority) || plan.terminalDigest !== canonicalDigest(attempt)) return refuse("broker_conflict");
      return this.retainOriginalRemovalPlan(target,plan);
    });
  }
  beginPublicationOriginalRemoval(verified:VerifiedPublicationDischarge,input:unknown) {
    const plan=brokerOriginalRemovalPlan.parse(input);
    return this.serial(async()=>{
      if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0 ||
        !verified.matchesRegistry(canonicalDigest(brokerPublicRegistry(this.value))))return hold();
      const {target,terminalDigest,authority}=verified.proof,attempt=brokerPublicationAncestor.parse(this.retainedHot(target));
      if(canonicalDigest(plan.target)!==canonicalDigest(target) || plan.terminalDigest!==terminalDigest ||
        canonicalDigest(attempt)!==terminalDigest || canonicalDigest(plan.authority)!==canonicalDigest(authority) ||
        canonicalDigest(plan.handle)!==canonicalDigest(attempt.phase.launch.handle))return refuse("broker_conflict");
      return this.retainOriginalRemovalPlan(target,plan);
    });
  }
  resumePublicationOriginalRemoval(verified:VerifiedPublicationDischargeResume) {
    return this.serial(async()=>{
      if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0 || !verified.matchesSnapshot(canonicalDigest(this.value)))return hold();
      const {target,planDigest}=verified.proof,slot=this.value.retiring.find(slot=>canonicalDigest(slot.target)===canonicalDigest(target));
      if(!slot || slot.phase.kind!=="removing" || slot.phase.plan.authority.kind!=="closed_publication_chain" ||
        canonicalDigest(slot.phase.plan)!==planDigest)return hold();
      return structuredClone(slot.phase.plan);
    });
  }
  private async retainOriginalRemovalPlan(target:z.infer<typeof brokerTarget>,plan:z.infer<typeof brokerOriginalRemovalPlan>) {
    const prior=this.value.retiring.find(slot=>slot.target.attemptId===target.attemptId);
    if(prior) {
      const saved=prior.phase.kind==="removing" ? prior.phase.plan : prior.phase.certificate.plan;
      if(canonicalDigest(saved)!==canonicalDigest(plan))return refuse("broker_conflict");
      return structuredClone(prior);
    }
    if(this.value.retiring.length>=brokerHistoryPolicy.gcSlots)return refuse("broker_busy");
    const slot=brokerOriginalGcSlot.parse({target,phase:{kind:"removing",plan}});
    await this.persist({...this.value,retiring:[...this.value.retiring,slot]});return structuredClone(slot);
  }
  finishOriginalRemoval(input: unknown) {
    const { target, certificate } = z.strictObject({ target: brokerTarget, certificate: brokerOriginalRemovalCertificate }).parse(input);
    return this.serial(async () => {
      if (!this.archive || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
      const slot = this.value.retiring.find(slot => canonicalDigest(slot.target) === canonicalDigest(target));
      if (!slot || canonicalDigest(certificate.plan.target) !== canonicalDigest(target)) return hold();
      if (slot.phase.kind !== "removing") {
        if (canonicalDigest(slot.phase.certificate) !== canonicalDigest(certificate)) return refuse("broker_conflict");
        return structuredClone(slot);
      }
      if (canonicalDigest(slot.phase.plan) !== canonicalDigest(certificate.plan)) return refuse("broker_conflict");
      const next = brokerOriginalGcSlot.parse({ target, phase: { kind: "absent", certificate } });
      await this.persist({ ...this.value, retiring: this.value.retiring.map(value => value === slot ? next : value) });
      return structuredClone(next);
    });
  }
  /** Freeze first, publish outside State's queue, verify every exact alias,
   * then evict the unchanged hot record in the final durable State turn. */
  async publishOriginal(input: unknown) {
    const { target, neverLaunched } = z.strictObject({ target: brokerTarget,
      neverLaunched: z.array(brokerNeverLaunchedAbsence).max(pushReadbackPolicy.maximumProbes) }).parse(input);
    const archive = this.archive;
    if (!archive || process.getuid?.() !== 0 || process.geteuid?.() !== 0) return hold();
    const frozen = await this.serial(async () => {
      if (!this.value.attempts.some(attempt => attempt.operationId === target.operationId || attempt.attemptId === target.attemptId)) return null;
      const attempt = brokerGcTerminalAttempt.parse(this.retainedHot(target));
      const slot = this.value.retiring.find(slot => canonicalDigest(slot.target) === canonicalDigest(target));
      if (!slot || slot.phase.kind === "removing") return hold();
      const body = { version: attempt.phase.kind==="uncertain" ? 2 : 1, identity: identity.strip().parse(this.value), attempt, certificate: slot.phase.certificate, neverLaunched };
      const receipt = brokerColdReceipt.parse({ ...body, evidenceDigest: canonicalDigest(body) });
      const publication = brokerOriginalGcSlot.parse({ target, phase: { kind: "publishing", certificate: slot.phase.certificate,
        neverLaunched, archiveDigest: canonicalDigest(receipt) } });
      if (slot.phase.kind === "publishing") {
        if (canonicalDigest(slot) !== canonicalDigest(publication)) return refuse("broker_conflict");
      } else await this.persist({ ...this.value, retiring: this.value.retiring.map(value => value === slot ? publication : value) });
      return { receipt, publication };
    });
    if (!frozen) {
      const observation = await this.lookupTarget(target);
      if (observation.kind !== "archived") return hold();
      if (canonicalDigest(observation.receipt.neverLaunched) !== canonicalDigest(neverLaunched)) return refuse("broker_conflict");
      return observation.receipt;
    }
    try {
      if (canonicalDigest(await archive.publish(target)) !== canonicalDigest(frozen.receipt)) return hold();
      const facts = await this.coldFacts({ kind: "original", target });
      return this.serial(async () => {
        const slot = this.value.retiring.find(slot => canonicalDigest(slot.target) === canonicalDigest(target));
        const attempt = this.value.attempts.find(attempt => canonicalDigest(brokerTarget.strip().parse(attempt)) === canonicalDigest(target));
        if (!slot || !attempt || canonicalDigest(slot) !== canonicalDigest(frozen.publication) ||
            canonicalDigest(attempt) !== canonicalDigest(frozen.receipt.attempt)) return hold();
        this.validateCold(facts);
        for (const key of receiptKeys(frozen.receipt)) {
          const fact = facts.find(fact => keyIdentity(fact.key) === keyIdentity(key));
          if (!fact?.value || canonicalDigest(fact.value.receipt) !== canonicalDigest(frozen.receipt)) return hold();
        }
        await this.persist({ ...this.value, attempts: this.value.attempts.filter(value => value !== attempt), retiring: this.value.retiring.filter(value => value !== slot) });
        return structuredClone(frozen.receipt);
      });
    } catch (error) {
      if (error instanceof BrokerArchiveRefused) return refuse(error.code);
      throw error;
    }
  }
  private authority(scope: z.infer<typeof effectScope>, active = false) {
    const saved = this.value.jobs.find(job => job.jobId === scope.jobId);
    if (!saved || saved.generation !== scope.generation || (active && saved.phase !== "active")) return refuse("stale_generation");
    return saved;
  }
  private findHot(target: z.infer<typeof brokerTarget>) {
    this.authority(target);
    return this.retainedHot(target);
  }
  private retainedHot(target: z.infer<typeof brokerTarget>) {
    const saved = this.value.attempts.find(attempt => attempt.operationId === target.operationId || attempt.attemptId === target.attemptId);
    if (!saved || canonicalDigest(brokerTarget.strip().parse(saved)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return saved;
  }
  private observeHot(target: z.infer<typeof brokerTarget>) {
    const saved = this.retainedHot(target);
    if (saved.phase.kind !== "retired") this.authority(target);
    return saved;
  }
  private async replaceHot(prior: BrokerAttempt, attempt: BrokerAttempt) {
    const parsed = brokerAttempt.parse(attempt);
    const index = this.value.attempts.indexOf(prior);
    if (index < 0 || canonicalDigest(brokerTarget.strip().parse(prior)) !== canonicalDigest(brokerTarget.strip().parse(parsed))) return hold();
    if (this.value.retiring.some(slot => slot.target.attemptId === prior.attemptId)) return hold();
    await this.persist({ ...this.value, attempts: this.value.attempts.map((saved, position) => position === index ? parsed : saved) });
    return structuredClone(parsed);
  }
  publicationOriginal(input:unknown) {
    return this.lookupPublicationOriginal(input).then(observation=>observation.attempt);
  }
  lookupPublicationOriginal(input:unknown):Promise<BrokerOriginalObservation> {
    const target=brokerTarget.parse(input);
    if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0)return hold();
    return this.historical({kind:"original",target},async receipts=>{
      const attempt=this.originalFor(target,receipts),authority=this.value.jobs.find(job=>job.jobId===target.jobId);
      if(!authority || authority.generation<target.generation || !attempt.publicationGrant || attempt.phase.kind!=="uncertain")return hold();
      return this.originalObservation(attempt,receipts);
    });
  }
  savePublicationGrant(input:unknown) {
    const grant=brokerPublicationGrant.parse(input);
    return this.serial(async()=>{
      if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0)return hold();
      if(canonicalDigest(grant.identity)!==canonicalDigest(brokerRegistryIdentity.strip().parse(this.value)))return hold();
      const authority=this.authority(grant.original),attempt=this.retainedHot(grant.original),phase=attempt.phase;
      if(authority.phase!=="quiesced" || phase.kind!=="uncertain" || phase.launch.kind!=="spent" || !phase.death ||
        publicationRenewalAnchor(publicationRenewalOriginal.parse(attempt.prepared))!==grant.contentAnchor ||
        attempt.reads?.some(probe=>brokerPushReadUnproven(probe) || probe.phase.kind!=="never_launched" && probe.physical?.kind!=="removed"))return hold();
      if(attempt.publicationGrant) {
        if(canonicalDigest(attempt.publicationGrant)!==canonicalDigest(grant))return refuse("broker_conflict");
        return structuredClone(attempt.publicationGrant);
      }
      await this.replaceHot(attempt,{...attempt,publicationGrant:grant});
      return structuredClone(grant);
    });
  }
  sealPendingPublication(verified:VerifiedPublicationControl) {
    return this.serial(async()=>{
      if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0 ||
        !verified.matchesRegistry(canonicalDigest(brokerPublicRegistry(this.value))))return hold();
      const {inspection}=verified.proof,{adoption,scope,grant}=inspection,prior=this.value.jobs.find(job=>job.jobId===scope.jobId);
      const original=this.retainedHot(grant.original);
      if(!prior || prior.generation!==scope.generation-1 || prior.phase!=="quiesced" || !original.publicationGrant ||
        canonicalDigest(original.publicationGrant)!==canonicalDigest(grant) ||
        canonicalDigest(inspection.identity)!==canonicalDigest(brokerRegistryIdentity.strip().parse(this.value)) ||
        this.value.retiring.some(slot=>slot.target.jobId===scope.jobId) ||
        this.value.attempts.some(attempt=>attempt.jobId===scope.jobId && unsettled(attempt)))return hold();
      const next={...scope,adoptionId:adoption.adoptionId,phase:"quiesced" as const,
        publicationOwner:brokerPublicationOwnerMarker.strip().parse(adoption)};
      await this.persist({...this.value,jobs:[...this.value.jobs.filter(job=>job.jobId!==scope.jobId),next]});
      return this.value.attempts.filter(attempt=>attempt.jobId===scope.jobId).map(attempt=>structuredClone(attempt));
    });
  }
  adoptVerifiedPublication(verified:VerifiedPublicationAdoption) {
    return this.serial(async()=>{
      if(!this.archive || process.getuid?.()!==0 || process.geteuid?.()!==0 ||
        !verified.matchesRegistry(canonicalDigest(brokerPublicRegistry(this.value))))return hold();
      const proof=verified.proof,value=proof.adoption,prior=this.value.jobs.find(job=>job.jobId===value.jobId);
      const marker="version" in value ? brokerPublicationOwnerMarker.strip().parse(value) : null;
      if(proof.kind==="replay") {
        if(!prior || prior.generation!==value.previousGeneration+1 || prior.adoptionId!==value.adoptionId || prior.phase!=="active" ||
          (marker ? !prior.publicationOwner || canonicalDigest(prior.publicationOwner)!==canonicalDigest(marker) : prior.publicationOwner!==undefined))return hold();
        return prior.generation;
      }
      if(!prior || prior.generation!==value.previousGeneration || prior.phase!=="quiesced" ||
        this.value.retiring.some(slot=>slot.target.jobId===value.jobId))return hold();
      for(const attempt of this.value.attempts.filter(attempt=>attempt.jobId===value.jobId)) {
        if(unsettled(attempt))return hold();
        if(attempt.phase.kind==="retired")continue;
        const allowed=proof.unknowns.find(allowed=>allowed.target.operationId===attempt.operationId);
        if(attempt.phase.kind!=="uncertain" || !allowed || !attempt.publicationGrant ||
          attempt.publicationGrant.grantDigest!==allowed.grantDigest || canonicalDigest(allowed.target)!==canonicalDigest(brokerTarget.strip().parse(attempt)))return hold();
      }
      const next={jobId:value.jobId,generation:value.previousGeneration+1,adoptionId:value.adoptionId,phase:"active" as const,
        ...(marker ? {publicationOwner:marker} : {})};
      await this.persist({...this.value,jobs:[...this.value.jobs.filter(job=>job.jobId!==value.jobId),next]});
      return next.generation;
    });
  }
  /** Offline operator import into a fresh target. Source history stays in its
   * original namespace; importing never rewrites receipts or activates work. */
  importQuiesced(input:unknown) {
    const value=restoredAuthorityImport.parse(input);
    return this.serial(async()=>{
      if(canonicalDigest(identity.strip().parse(this.config))!==canonicalDigest(value.targetBroker))return hold();
      const jobs=value.floors.map(floor=>({...floor,phase:"quiesced" as const}));
      if(this.value.restoredFrom){
        if(canonicalDigest(this.value.restoredFrom)!==canonicalDigest(value) ||
          canonicalDigest(this.value.jobs)!==canonicalDigest(jobs) || this.value.attempts.length || this.value.retiring.length)return hold();
        return canonicalDigest(value);
      }
      if(this.value.jobs.length || this.value.attempts.length || this.value.retiring.length)return hold();
      await this.persist({...this.value,jobs,restoredFrom:value});
      return canonicalDigest(value);
    });
  }
  adopt(input: unknown) {
    const value = brokerOrdinaryAdoption.parse(input);
    return this.serial(async () => {
      if (this.value.retiring.some(slot => slot.target.jobId === value.jobId) || brokerOwnedPhysicalScopes(this.value).some(record => record.owner.jobId === value.jobId && record.cleanupPending)) return hold();
      const prior = this.value.jobs.find(job => job.jobId === value.jobId);
      if (prior?.generation === value.previousGeneration + 1 && prior.adoptionId === value.adoptionId) {
        if(prior.publicationOwner)return hold();
        return prior.generation;
      }
      if ((prior?.generation ?? 0) !== value.previousGeneration) return refuse("stale_generation");
      if ((prior && prior.phase !== "quiesced") || this.value.attempts.some(attempt => attempt.jobId === value.jobId && (attempt.phase.kind !== "retired" || unsettled(attempt)))) return hold();
      const next = { jobId: value.jobId, generation: value.previousGeneration + 1, adoptionId: value.adoptionId, phase: "active" } satisfies z.infer<typeof brokerRegistry>["jobs"][number];
      await this.persist({ ...this.value, jobs: [...this.value.jobs.filter(job => job.jobId !== value.jobId), next] }); return next.generation;
    });
  }
  private priorIntent(value: z.infer<typeof brokerIntent>, receipts: Receipt[]) {
    const matches = (attempt: BrokerAttempt) => attempt.operationId === value.operationId || brokerAttemptIds({ attempts: [attempt] }).includes(value.attemptId);
    const prior = this.value.attempts.find(matches) ?? receipts.find(receipt => matches(receipt.attempt))?.attempt;
    if (prior) {
      if (canonicalDigest(brokerIntent.strip().parse(prior)) !== canonicalDigest(value)) return refuse("broker_conflict");
      if (prior.phase.kind !== "retired") this.authority(value);
      return structuredClone(prior);
    }
    const authority=this.authority(value,true);
    if(authority.publicationOwner) {
      const owner=authority.publicationOwner,grant=this.value.attempts.find(attempt=>attempt.jobId===value.jobId &&
        attempt.publicationGrant?.grantDigest===owner.grantDigest)?.publicationGrant;
      if(!grant || owner.ownerId!==value.ownerId || owner.child.operationId!==value.operationId || owner.child.attemptId!==value.attemptId ||
        grant.preparedDigest!==value.preparedDigest || grant.original.inputDigest!==value.inputDigest)return hold();
    }
    if (this.value.retiring.some(slot => slot.target.jobId === value.jobId)) return hold();
    if (brokerAttemptIds(this.value).includes(value.attemptId)) return refuse("broker_conflict");
    return null;
  }
  lookupIntent(input: unknown) {
    const value = brokerIntent.parse(input);
    return this.historical({ kind: "original", target: brokerTarget.strip().parse(value) }, async receipts => this.priorIntent(value, receipts));
  }
  reserve(input: unknown, fence: BrokerLaunchFence) {
    const value = brokerIntent.parse(input);
    return this.historical({ kind: "original", target: brokerTarget.strip().parse(value) }, async receipts => {
      const prior = this.priorIntent(value, receipts);
      if (prior) return { fresh: false, attempt: prior };
      if (!fence.allows({ kind: "original", target: brokerTarget.strip().parse(value) })) return hold();
      if (brokerOwnedPhysicalScopes(this.value).filter(record => record.unproven).length >= 4) return refuse("broker_busy");
      const attempt = brokerAttempt.parse({ ...value, phase: { kind: "intent" } });
      const pending = [...this.value.attempts, attempt];
      const reservedBytes = brokerRegistryGrowthBytes({ ...this.value, attempts: pending });
      if (Buffer.byteLength(JSON.stringify({ ...this.value, attempts: pending })) + reservedBytes > brokerHistoryPolicy.activeBytes) return refuse("broker_capacity");
      await this.persist({ ...this.value, attempts: pending });
      return { fresh: true, attempt: structuredClone(attempt) };
    });
  }
  status(input: unknown) {
    const target = brokerTarget.parse(input);
    return this.historical({ kind: "original", target }, async receipts => structuredClone(this.historicalAttempt(target, receipts)));
  }
  lookupTarget(input: unknown): Promise<BrokerOriginalObservation> {
    const target = brokerTarget.parse(input);
    return this.historical({ kind: "original", target }, async receipts => {
      return this.originalObservation(this.historicalAttempt(target,receipts),receipts);
    });
  }
  private originalObservation(attempt:BrokerAttempt,receipts:Receipt[]):BrokerOriginalObservation {
      if (this.value.attempts.includes(attempt)) {
        const slot = this.value.retiring.find(slot => slot.target.attemptId === attempt.attemptId);
        if (!slot) return { kind: "retained", attempt: structuredClone(attempt) };
        const terminal = brokerGcTerminalAttempt.parse(attempt), phase = slot.phase;
        switch (phase.kind) {
          case "removing": return { kind: "removing", attempt: structuredClone(terminal), plan: structuredClone(phase.plan) };
          case "absent": return { kind: "absent", attempt: structuredClone(terminal), certificate: structuredClone(phase.certificate) };
          case "publishing": return { kind: "publishing", attempt: structuredClone(terminal), publication: structuredClone(phase) };
        }
      }
      const receipt = receipts.find(receipt => receipt.attempt === attempt); if (!receipt) return hold();
      return structuredClone({ kind: "archived", attempt: receipt.attempt, receipt });
  }
  assertHotLaunch(input: unknown, fence: BrokerLaunchFence) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      this.authority(target, true);
      const attempt = this.findHot(target);
      if (attempt.phase.kind !== "intent" || !fence.allows({ kind: "original", target })) return hold();
    });
  }
  private readHotProbe(target: z.infer<typeof pushReadTarget>) {
    const attempt = this.observeHot(target.original), probe = attempt.reads?.find(probe => probe.permission.probeId === target.probeId);
    if (!probe || canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return { attempt, probe };
  }
  private historicalRead(target: z.infer<typeof pushReadTarget>, receipts: Receipt[]) {
    const attempt = this.historicalAttempt(target.original, receipts), probe = attempt.reads?.find(probe => probe.permission.probeId === target.probeId);
    if (!probe || canonicalDigest(pushReadPermissionTarget(probe.permission)) !== canonicalDigest(target)) return refuse("broker_conflict");
    return { attempt, probe };
  }
  lookupRead(input: unknown) {
    const permission = publicationReadPermission.parse(input), target = pushReadPermissionTarget(permission);
    return this.historical({ kind: "read", target }, async receipts => {
      const attempt = this.historicalAttempt(target.original, receipts);
      if (!attempt.reads?.some(probe => probe.permission.probeId === target.probeId)) return null;
      return structuredClone(this.historicalRead(target, receipts).probe);
    });
  }
  private async replaceHotRead(target: z.infer<typeof pushReadTarget>, probe: BrokerPushReadProbe) {
    const { attempt } = this.readHotProbe(target), parsed = brokerPushReadProbe.parse(probe);
    await this.replaceHot(attempt, { ...attempt, reads: attempt.reads?.map(prior => prior.permission.probeId === target.probeId ? parsed : prior) });
    return structuredClone(parsed);
  }
  private readAdmitted(permission: z.infer<typeof publicationReadPermission>) {
    const authority = this.authority(permission.original);
    if (authority.phase !== "quiesced" || !authority.readAdmission || authority.readAdmission.pending ||
      authority.readAdmission.sealedThrough >= permission.readEpoch) return hold();
  }
  syncReadSeal(input: unknown) {
    const { seal, revision } = z.strictObject({ seal: brokerReadSeal, revision: z.int().min(0).max(Number.MAX_SAFE_INTEGER) }).parse(input);
    return this.serial(async () => {
      const authority = this.authority(seal.scope);
      if ((authority.readAdmission?.revision ?? 0) !== revision || canonicalDigest(seal.identity) !== canonicalDigest(identity.strip().parse(this.value))) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === seal.scope.jobId ? { ...job,
        readAdmission: { sealedThrough: Math.max(authority.readAdmission?.sealedThrough ?? 0, seal.sealedThrough), revision, pending: false } } : job) });
    });
  }
  sealReads(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      const revision = (authority.readAdmission?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === scope.jobId ? { ...job,
        readAdmission: { sealedThrough: authority.readAdmission?.sealedThrough ?? 0, revision, pending: true } } : job),
        attempts: this.value.attempts.map(attempt => attempt.jobId === scope.jobId && attempt.reads ? { ...attempt,
          reads: attempt.reads.map(probe => brokerPushReadLost(probe, "cancelled")) } : attempt) });
    });
  }
  reserveRead(input: unknown, fence: BrokerLaunchFence) {
    const permission = publicationReadPermission.parse(input), target = pushReadPermissionTarget(permission);
    return this.historical({ kind: "read", target }, async receipts => {
      const attempt = this.historicalAttempt(permission.original, receipts), prior = attempt.reads?.find(probe => probe.permission.probeId === permission.probeId);
      if (prior) return { fresh: false, probe: structuredClone(this.historicalRead(target, receipts).probe) };
      if (!this.value.attempts.includes(attempt) || this.value.retiring.some(slot => slot.target.attemptId === attempt.attemptId)) return hold();
      if (!fence.binds({ kind: "read", target })) return hold();
      // Accounting an immutable permission is not permission to fork. A
      // sealed request must still retain its identifier and no-start outcome.
      this.authority(permission.original);
      if (attempt.reads?.some(brokerPushReadUnproven)) return refuse("broker_busy");
      const phase = attempt.phase;
      if ((permission.version === 1 ? attempt.prepared.version !== 3 : attempt.prepared.version !== 4 || attempt.prepared.kind === "read_publication_state") ||
        phase.kind !== "uncertain" || phase.launch.kind !== "spent" || !phase.death ||
        permission.installationId !== this.value.installationId || permission.instanceId !== this.value.instanceId) return hold();
      const original = pushOriginalEvidence.parse({ target: permission.original, handle: phase.launch.handle, start: phase.launch.start,
        exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death });
      if (canonicalDigest(original) !== permission.originalEvidenceDigest || permission.ordinal !== (attempt.reads?.length ?? 0) + 1 ||
        brokerAttemptIds(this.value).includes(permission.probeId) || receipts.some(receipt => brokerAttemptIds({ attempts: [receipt.attempt] }).includes(permission.probeId))) return refuse("broker_conflict");
      const owned = brokerOwnedPhysicalScopes(this.value);
      if (owned.filter(record => record.unproven).length >= 4) return refuse("broker_busy");
      if (owned.length >= 4096) return refuse("broker_capacity");
      const probe = brokerPushReadProbe.parse({ permission, phase: { kind: "intent" } });
      const next = brokerAttempt.parse({ ...attempt, reads: [...attempt.reads ?? [], probe] });
      const pending = { ...this.value, attempts: this.value.attempts.map(prior => prior.attemptId === attempt.attemptId ? next : prior) };
      if (Buffer.byteLength(JSON.stringify(pending)) + brokerRegistryGrowthBytes(pending) > brokerHistoryPolicy.activeBytes) return refuse("broker_capacity");
      await this.persist(pending); return { fresh: true, probe: structuredClone(probe) };
    });
  }
  readStatus(input: unknown) {
    const target = pushReadTarget.parse(input);
    return this.historical({ kind: "read", target }, async receipts => structuredClone(this.historicalRead(target, receipts).probe));
  }
  /** Root's retirement owner supplies its independent committed SQL facts and
   * already pinned, dead scope. The public socket never accepts either value. */
  beginReadRemoval(input: unknown) {
    const { target, inspection, plan } = z.strictObject({ target: pushReadTarget,
      inspection: pushReadRetirementInspection, plan: brokerReadRemovalPlan }).parse(input);
    return this.serial(async () => {
      if (inspection.kind !== "nonselected" && inspection.kind !== "acknowledged") return hold();
      const { attempt, probe } = this.readHotProbe(target), terminal = brokerPushReadTerminal(probe);
      const authority = inspection.kind === "nonselected" ? { kind: "nonselected" } : { kind: "acknowledged",
        completionDigest: canonicalDigest(inspection.completion), acknowledgmentDigest: canonicalDigest(inspection.acknowledgment) };
      if (!terminal || canonicalDigest(inspection.target) !== canonicalDigest(target) || canonicalDigest(plan.target) !== canonicalDigest(target) ||
        canonicalDigest(terminal) !== canonicalDigest(inspection.terminal) || plan.terminalDigest !== canonicalDigest(terminal) ||
        canonicalDigest(plan.authority) !== canonicalDigest(authority)) return refuse("broker_conflict");
      if (inspection.kind === "acknowledged" && (attempt.phase.kind !== "retired" || !attempt.phase.reconciliation ||
        canonicalDigest(attempt.phase.reconciliation) !== canonicalDigest(inspection.acknowledgment))) return hold();
      if (probe.physical) {
        const saved = probe.physical.kind === "removing" ? probe.physical.plan : probe.physical.certificate.plan;
        if (canonicalDigest(saved) !== canonicalDigest(plan)) return refuse("broker_conflict");
        return structuredClone(probe);
      }
      return this.replaceHotRead(target, { ...probe, physical: { kind: "removing", plan } });
    });
  }
  finishReadRemoval(input: unknown) {
    const { target, certificate } = z.strictObject({ target: pushReadTarget, certificate: brokerReadRemovalCertificate }).parse(input);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target);
      if (probe.physical?.kind === "removed") {
        if (canonicalDigest(probe.physical.certificate) !== canonicalDigest(certificate)) return refuse("broker_conflict");
        return structuredClone(probe);
      }
      if (probe.physical?.kind !== "removing" || canonicalDigest(probe.physical.plan) !== canonicalDigest(certificate.plan)) return hold();
      return this.replaceHotRead(target, { ...probe, physical: { kind: "removed", certificate } });
    });
  }
  beginReadLaunch(input: unknown, fence: BrokerLaunchFence) {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind !== "intent" || !fence.allows({ kind: "read", target })) return hold();
      return this.replaceHotRead(target, { ...probe, phase: { kind: "launching" } });
    });
  }
  retainReadHandle(input: unknown, handleInput: unknown) {
    const target = pushReadTarget.parse(input), handle = brokerHandle.parse(handleInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind === "gated" && canonicalDigest(probe.phase.handle) === canonicalDigest(handle)) return structuredClone(probe);
      if (probe.phase.kind !== "launching" || probe.phase.closeObservation) return hold();
      return this.replaceHotRead(target, { ...probe, phase: { kind: "gated", handle } });
    });
  }
  spendReadGate(input: unknown, decisionInput: unknown) {
    const target = pushReadTarget.parse(input), decision = pushReadStartDecision.parse(decisionInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target); this.readAdmitted(probe.permission);
      if (decision.kind !== "claimed" || probe.phase.kind !== "gated" || probe.phase.closeObservation) return hold();
      return this.replaceHotRead(target, { ...probe, phase: { kind: "gate_spent", handle: probe.phase.handle, start: decision.receipt } });
    });
  }
  openReadGate(input: unknown, pipe: Writable) {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target); this.readAdmitted(probe.permission);
      if (probe.phase.kind !== "gate_spent" || probe.phase.closeObservation || pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      const running = await this.replaceHotRead(target, { ...probe, phase: { ...probe.phase, kind: "running" } });
      if (pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      pipe.write(Buffer.from(probe.phase.handle.nonce + "\n")); return running;
    });
  }
  recordReadExit(input: unknown, exitInput: unknown) {
    const target = pushReadTarget.parse(input), exit = brokerExit.parse(exitInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target), { phase } = probe;
      if (phase.kind === "intent" || phase.kind === "never_launched" || phase.kind === "uncertain" && phase.launch.kind === "not_started") return refuse("broker_conflict");
      const prior = phase.kind === "completed" ? phase.receipt.exit : phase.closeObservation;
      if (prior) { if (canonicalDigest(prior) !== canonicalDigest(exit)) return refuse("broker_conflict"); return structuredClone(probe); }
      if (phase.kind === "completed") return refuse("broker_conflict");
      return this.replaceHotRead(target, { ...probe, phase: { ...phase, closeObservation: exit } });
    });
  }
  completeRead(input: unknown, receiptInput: unknown) {
    const target = pushReadTarget.parse(input), receipt = publicationReadReceipt.parse(receiptInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target), { phase } = probe;
      if (phase.kind === "completed" && canonicalDigest(phase.receipt) === canonicalDigest(receipt)) return structuredClone(probe);
      if (phase.kind !== "running" && phase.kind !== "gate_spent") return hold();
      if (canonicalDigest(phase.handle) !== canonicalDigest(receipt.handle) || canonicalDigest(phase.start) !== canonicalDigest(receipt.start) ||
        phase.closeObservation && canonicalDigest(phase.closeObservation) !== canonicalDigest(receipt.exit)) return refuse("broker_conflict");
      return this.replaceHotRead(target, { ...probe, phase: { kind: "completed", receipt } });
    });
  }
  completeReadUnlaunched(input: unknown, receiptInput: unknown, withdrawnInput: unknown) {
    const target = pushReadTarget.parse(input), receipt = publicationReadNeverLaunchedReceipt.parse(receiptInput), withdrawn = publicationReadJournalProbe.parse(withdrawnInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target), { phase } = probe;
      if (phase.kind === "never_launched" && canonicalDigest(phase.receipt) === canonicalDigest(receipt)) return structuredClone(probe);
      if (withdrawn.kind !== "revoked" || canonicalDigest(withdrawn.permission) !== canonicalDigest(probe.permission) ||
        !(phase.kind === "intent" || phase.kind === "uncertain" && phase.launch.kind === "not_started")) return hold();
      return this.replaceHotRead(target, { ...probe, phase: { kind: "never_launched", receipt } });
    });
  }
  markReadUncertain(input: unknown, reason: "launch_unproven" | "result_unproven") {
    const target = pushReadTarget.parse(input);
    return this.serial(async () => this.replaceHotRead(target, brokerPushReadLost(this.readHotProbe(target).probe, reason)));
  }
  retainReadDiscoveredScope(input: unknown, scopeInput: unknown) {
    const target = pushReadTarget.parse(input), scope = brokerScope.parse(scopeInput);
    return this.serial(async () => {
      const { probe } = this.readHotProbe(target), { phase } = probe;
      if (phase.kind === "uncertain" && phase.launch.kind === "scoped" && canonicalDigest(phase.launch.scope) === canonicalDigest(scope)) return structuredClone(probe);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "intent" || phase.death) return hold();
      return this.replaceHotRead(target, { ...probe, phase: { ...phase, launch: { kind: "scoped", scope } } });
    });
  }
  recordReadDeath(input: unknown, deathInput: unknown) {
    const target = pushReadTarget.parse(input), death = brokerDeath.parse(deathInput);
    return this.serial(async () => {
      const probe = brokerPushReadLost(this.readHotProbe(target).probe, "cancelled"), { phase } = probe;
      if (phase.kind !== "uncertain") return refuse("broker_conflict");
      const observed = brokerPushReadProbe.parse({ ...probe, phase: { ...phase, death } });
      if (phase.death) return structuredClone(probe);
      return this.replaceHotRead(target, observed);
    });
  }
  retainHandle(input: unknown, handleInput: unknown) {
    const target = brokerTarget.parse(input), handle = brokerHandle.parse(handleInput);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.findHot(target);
      if (attempt.phase.kind === "gated" && canonicalDigest(attempt.phase.handle) === canonicalDigest(handle)) return structuredClone(attempt);
      if (attempt.phase.kind !== "intent" || attempt.phase.closeObservation) return refuse("broker_conflict");
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { kind: "gated", handle } }));
    });
  }
  /** Called with the independently COMMITTED SQL decision while the actual
   * one-shot pipe is still held. Persist before writing any gate/input bytes.
   * Every replay fails; status/inspection can never return this permission. */
  spendGate(input: unknown, decisionInput: unknown) {
    const target = brokerTarget.parse(input), decision = physicalStartDecision.parse(decisionInput);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.findHot(target);
      if (decision.kind !== "claimed" || attempt.phase.kind !== "gated" || attempt.phase.closeObservation) return hold();
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { kind: "gate_spent", handle: attempt.phase.handle, start: decision.receipt } }));
    });
  }
  /** Persist the single handoff and write its exact saved nonce while still
   * holding the authority queue. Stop cannot seal between these operations.
   * This is a pipe handoff, not evidence of worker completion or SQL authority. */
  openGate(input: unknown, pipe: Writable) {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      this.authority(target, true); const attempt = this.findHot(target);
      if (attempt.phase.kind !== "gate_spent" || attempt.phase.closeObservation || pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      const running = await this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { ...attempt.phase, kind: "running" } }));
      if (pipe.destroyed || pipe.writableEnded || !pipe.writable) return hold();
      pipe.write(Buffer.from(attempt.phase.handle.nonce + "\n"));
      return running;
    });
  }
  /** An actual supervisor close is independent of output and whole-scope death.
   * Missing observation after manager loss never implies successful exit. */
  recordExit(input: unknown, exitInput: unknown) {
    const target = brokerTarget.parse(input), exit = brokerExit.parse(exitInput);
    return this.serial(async () => {
      const attempt = this.findHot(target), phase = attempt.phase;
      if (phase.kind === "retired") return refuse("broker_conflict");
      const prior = phase.kind === "completed" ? phase.exit : phase.closeObservation;
      if (prior) {
        if (canonicalDigest(prior) !== canonicalDigest(exit)) return refuse("broker_conflict");
        return structuredClone(attempt);
      }
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { ...phase, closeObservation: exit } }));
    });
  }
  complete(input: unknown, completionInput: unknown) {
    const target = brokerTarget.parse(input), value = completion.parse(completionInput);
    return this.serial(async () => {
      const attempt = this.findHot(target), phase = attempt.phase;
      if (phase.kind === "completed" && canonicalDigest(completion.strip().parse(phase)) === canonicalDigest(value)) return structuredClone(attempt);
      if (phase.kind !== "running" && phase.kind !== "gate_spent") return hold();
      if (phase.closeObservation && canonicalDigest(phase.closeObservation) !== canonicalDigest(value.exit)) return refuse("broker_conflict");
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { handle: phase.handle, start: phase.start, ...value, kind: "completed" } }));
    });
  }
  acknowledge(input: unknown, resultDigest: string) {
    const target = brokerTarget.parse(input);
    return this.historical({ kind: "original", target }, async receipts => {
      const attempt = this.historicalAttempt(target, receipts), phase = attempt.phase;
      if (phase.kind === "retired" && !phase.reconciliation && phase.resultDigest === resultDigest) return structuredClone(attempt);
      if (phase.kind !== "completed" || canonicalDigest(phase.result) !== resultDigest) return refuse("broker_conflict");
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: phase.handle, start: phase.start,
        resultDigest, evidenceDigest: canonicalDigest(phase), death: phase.death } }));
    });
  }
  acknowledgeReconciled(input: unknown) {
    const completion = publicationReconciledCompletion.parse(input);
    return this.historical({ kind: "original", target: completion.target }, async receipts => {
      const attempt = this.historicalAttempt(completion.target, receipts), phase = attempt.phase;
      if (phase.kind === "retired" && phase.reconciliation &&
          canonicalDigest(phase.reconciliation.retired.receipt.completion) === canonicalDigest(completion)) return structuredClone(attempt);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "spent" || !phase.death || attempt.reads?.some(brokerPushReadUnproven)) return hold();
      const original = { target: completion.target, handle: phase.launch.handle, start: phase.launch.start,
        exit: phase.closeObservation ?? { kind: "unobserved" }, death: phase.death };
      const read = attempt.reads?.find(probe => probe.permission.probeId === completion.evidence.read.permission.probeId);
      if (canonicalDigest(original) !== canonicalDigest(completion.evidence.original) || read?.phase.kind !== "completed" ||
          canonicalDigest(read.phase.receipt) !== canonicalDigest(completion.evidence.read)) return refuse("broker_conflict");
      const reconciliation = publicationReconciledRetirement.parse({ version: completion.version, target: completion.target, resultDigest: canonicalDigest(completion.result),
        completionDigest: canonicalDigest(completion), retired: { backend: "broker", receipt: { kind: completion.evidence.kind, completion } } });
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { kind: "retired", handle: phase.launch.handle, start: phase.launch.start,
        death: phase.death, resultDigest: reconciliation.resultDigest, evidenceDigest: reconciliation.completionDigest, reconciliation } }));
    });
  }
  beginTermination(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      const attempts = this.value.attempts.map(attempt => attempt.jobId === scope.jobId ? lost(attempt, "termination_requested") : attempt);
      const revision = (authority.readAdmission?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision)) return hold();
      if (authority.phase === "active" || authority.readAdmission ||
        canonicalDigest(attempts) !== canonicalDigest(this.value.attempts)) await this.persist({ ...this.value,
        jobs: this.value.jobs.map(job => {
          if (job.jobId !== scope.jobId) return job;
          const phase = job.phase === "active" ? "quiescing" : job.phase;
          return { ...job, phase, ...(job.readAdmission ? { readAdmission: { ...job.readAdmission, revision, pending: true } } : {}) };
        }), attempts });
      return this.value.attempts.filter(attempt => attempt.jobId === scope.jobId).map(attempt => structuredClone(attempt));
    });
  }
  markUncertain(input: unknown, reason: "launch_unproven" | "result_unproven") {
    const target = brokerTarget.parse(input);
    return this.serial(async () => {
      const prior = this.findHot(target), attempt = lost(prior, reason);
      return canonicalDigest(prior) === canonicalDigest(attempt) ? structuredClone(prior) : this.replaceHot(prior, attempt);
    });
  }
  retainDiscoveredScope(input: unknown, scopeInput: unknown) {
    const target = brokerTarget.parse(input), scope = brokerScope.parse(scopeInput);
    return this.serial(async () => {
      const attempt = this.findHot(target), phase = attempt.phase;
      if (phase.kind === "uncertain" && phase.launch.kind === "scoped" && canonicalDigest(phase.launch.scope) === canonicalDigest(scope)) return structuredClone(attempt);
      if (phase.kind !== "uncertain" || phase.launch.kind !== "intent" || phase.death) return refuse("broker_conflict");
      return this.replaceHot(attempt, brokerAttempt.parse({ ...attempt, phase: { ...phase, launch: { kind: "scoped", scope } } }));
    });
  }
  recordDeath(input: unknown, deathInput: unknown) {
    const target = brokerTarget.parse(input), death = brokerDeath.parse(deathInput);
    return this.serial(async () => {
      const prior = this.findHot(target), attempt = lost(prior, "termination_requested");
      if (attempt.phase.kind !== "uncertain") return refuse("broker_conflict");
      const observed = brokerAttempt.parse({ ...attempt, phase: { ...attempt.phase, death } });
      if (attempt.phase.death) return structuredClone(attempt);
      return this.replaceHot(prior, observed);
    });
  }
  quiesce(input: unknown) {
    const scope = effectScope.parse(input);
    return this.serial(async () => {
      const authority = this.authority(scope);
      if (authority.phase === "active" || this.value.retiring.some(slot => slot.target.jobId === scope.jobId) || this.value.attempts.some(attempt => attempt.jobId === scope.jobId && unsettled(attempt))) return hold();
      await this.persist({ ...this.value, jobs: this.value.jobs.map(job => job.jobId === scope.jobId ? { ...job, phase: "quiesced" } : job) });
    });
  }
  private async read(name: string): Promise<unknown> {
    const file = await open(join(this.root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.uid !== process.getuid?.() || metadata.nlink !== 1 || (metadata.mode & 0o7777) !== 0o600 || metadata.size > brokerHistoryPolicy.activeBytes) return hold();
      return JSON.parse(await file.readFile("utf8"));
    } finally { await file.close(); }
  }
  private async writeNew(name: string, bytes: string) {
    const file = await open(join(this.root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await this.syncDirectory();
  }
  /** Only broker.json is committed state. A surviving write is discarded under
   * the inherited writer lock, even when its bytes form a valid newer registry. */
  private async discardPendingRegistry() {
    await this.verify();
    const path = join(this.root, pendingRegistry);
    try { await lstat(path); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const pinned = await (async () => {
      try {
        const metadata = await file.stat({ bigint: true }), root = fstatSync(this.config.lockDescriptor, { bigint: true });
        const mount = (fd: number) => /^mnt_id:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
        if (!metadata.isFile() || metadata.uid !== root.uid || metadata.dev !== root.dev || metadata.nlink !== 1n ||
            (metadata.mode & 0o7777n) !== 0o600n || metadata.size > BigInt(brokerHistoryPolicy.activeBytes) ||
            !mount(file.fd) || mount(file.fd) !== mount(this.config.lockDescriptor)) return hold();
        return metadata;
      } finally { await file.close(); }
    })();
    const named = await lstat(path, { bigint: true });
    if (named.dev !== pinned.dev || named.ino !== pinned.ino) return hold();
    await unlink(path); await this.syncDirectory();
  }
  private async syncDirectory() {
    const parent = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
    try { await parent.sync(); } finally { await parent.close(); }
  }
  private async persist(input: Registry) {
    if (input.revision !== this.value.revision) return hold();
    const parsed = brokerPrivateRegistry.safeParse({ ...input, revision: this.value.revision + 1 });
    if (!parsed.success) return refuse("broker_capacity");
    const bytes = JSON.stringify(parsed.data), free = await statfs(this.root, { bigint: true });
    if (Buffer.byteLength(bytes) > brokerHistoryPolicy.activeBytes || free.bavail * free.bsize < 64n * 1024n ** 2n || free.ffree < 2n) return refuse("broker_capacity");
    try {
      await this.verify(); await this.writeNew(pendingRegistry, bytes);
      await rename(join(this.root, pendingRegistry), join(this.root, "broker.json")); await this.syncDirectory();
      this.value = parsed.data;
    } catch { this.broken = true; return hold(); }
  }
}
