import type { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerOwnedPhysicalScopes, brokerTarget, type BrokerAttempt } from "./job-broker-contract.ts";
import { BrokerStateRefused, type BrokerState } from "./job-broker-state.ts";
import type { BrokerProcesses } from "./job-broker-processes.ts";
import { brokerPushReadTerminal } from "./job-broker-read-state-contract.ts";

type Options = { state: BrokerState; processes: BrokerProcesses };
type Purpose = "replay" | "source" | "control" | "publication";
const hold = () => new BrokerStateRefused("broker_recovery_required");

/** Original-scope proof, never logical permission. Retained reader accounting
 * remains with its owner; frozen history also proves its complete probe closure. */
class VerifiedOriginal {
  readonly attempt: BrokerAttempt;
  readonly kind: "retained_death" | "certified_absence";
  private readonly identity: string;
  private constructor(input: { attempt: BrokerAttempt; kind: VerifiedOriginal["kind"]; identity: string }) {
    this.attempt = structuredClone(input.attempt); this.kind = input.kind; this.identity = input.identity;
  }
  static async inspect(options: Options, target: z.infer<typeof brokerTarget>, purpose: Purpose) {
    const { state, processes } = options,lookup=()=>purpose==="publication" ? state.lookupPublicationOriginal(target) : state.lookupTarget(target);
    const before=await lookup(),identity=canonicalDigest(before);
    const current = async () => { if (canonicalDigest(await lookup()) !== identity) throw hold(); };
    let kind: VerifiedOriginal["kind"];
    if (before.kind === "retained") {
      const original = brokerOwnedPhysicalScopes({ attempts: [before.attempt] }).find(record => record.kind === "original");
      if (!original?.physical || original.cleanupPending) throw hold();
      if ("supervisor" in original.physical) await processes.proveDeath(original.physical);
      else await processes.proveDiscoveredDeath(original.physical);
      await current(); kind = "retained_death";
    } else {
      if (before.kind === "removing" || before.kind !== "archived" && purpose !== "replay") throw hold();
      const certificate = before.kind === "archived" ? before.receipt.certificate :
        before.kind === "publishing" ? before.publication.certificate : before.certificate;
      const negative = before.kind === "archived" ? before.receipt.neverLaunched : before.kind === "publishing" ? before.publication.neverLaunched : [];
      await processes.proveOriginalRemoval(certificate); await current();
      for (const probe of before.attempt.reads ?? []) {
        if (probe.physical?.kind === "removed") await processes.proveReadRemoval(probe);
        else {
          const terminal = brokerPushReadTerminal(probe);
          if (!terminal || terminal.kind !== "never_launched") throw hold();
          const saved = negative.find(proof => proof.target.probeId === probe.permission.probeId);
          if (!saved && before.kind !== "absent") throw hold();
          let proof = saved;
          if (!proof) { proof = await processes.certifyNeverLaunched({ terminal, lease: certificate.plan.lease }); await current(); }
          if (canonicalDigest(proof.lease) !== canonicalDigest(certificate.plan.lease) ||
              canonicalDigest(proof.pins.root) !== canonicalDigest(certificate.plan.pins.root) ||
              canonicalDigest(proof.pins.work) !== canonicalDigest(certificate.plan.pins.work) ||
              canonicalDigest(proof.pins.parents) !== canonicalDigest(certificate.plan.pins.parents) ||
              proof.bootId === certificate.plan.death.bootId && canonicalDigest(proof.pins.cgroupRoot) !== canonicalDigest(certificate.plan.pins.cgroupRoot)) throw hold();
          await processes.proveNeverLaunched({ terminal, proof });
        }
        await current();
      }
      kind = "certified_absence";
    }
    await current();
    return new VerifiedOriginal({ attempt: before.attempt, kind, identity });
  }
}

export class BrokerSettlement {
  private readonly options: Options;
  constructor(options: Options) {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    this.options = options;
  }
  verify(input: { target: unknown; purpose: Purpose }) {
    return VerifiedOriginal.inspect(this.options, brokerTarget.parse(input.target), input.purpose);
  }
}
