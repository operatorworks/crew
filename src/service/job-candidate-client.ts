import { candidateCaptureRequest, authorizedCandidateCapture } from "./job-candidate-contract.ts";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";
import { candidateServiceIdentity, candidateControllerRequest, candidateControlReplyMatches, candidateCaptureReplyMatches } from "./job-candidate-lifecycle.ts";

const hold = () => new RuntimeRefused("runtime_recovery_required");
/** Application workers use the execution-account transport, without joining
 * the allocator's execution group or receiving its private socket or paths. */
export class JobCandidateClient {
  readonly config: z.infer<typeof candidateServiceIdentity>;
  private readonly transport: Pick<JobRuntimeClient, "candidateControl" | "candidateCapture">;
  constructor(identity: unknown, transport: Pick<JobRuntimeClient, "candidateControl" | "candidateCapture">) {
    this.config = candidateServiceIdentity.parse(identity); this.transport = transport;
  }
  async captureSelected(input: unknown) {
    const request = z.union([candidateCaptureRequest, authorizedCandidateCapture]).parse(input);
    if (("version" in request) !== ("version" in this.config)) throw hold();
    const reply = await this.transport.candidateCapture({ version: "version" in request ? 2 : 1, expectedIdentity: this.config, input: request });
    if (!candidateCaptureReplyMatches(request, reply) || (reply.phase.kind === "completed" &&
        (reply.phase.receipt.installationId !== this.config.installationId || reply.phase.receipt.policyDigest !== this.config.candidatePolicyDigest))) throw hold();
    return reply;
  }
  async controlCandidates(input: unknown) {
    const request = candidateControllerRequest.parse(input);
    const reply = await this.transport.candidateControl({ version: 1, expectedIdentity: this.config, input: request });
    if (canonicalDigest(reply.identity) !== canonicalDigest(this.config) || !candidateControlReplyMatches(request, reply)) throw hold();
    return reply;
  }
}
