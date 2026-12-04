import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import type { JobRuntimeClient } from "./job-runtime-client.ts";
import { RuntimeRefused } from "./job-runtime-state.ts";
import { candidateServiceIdentity, candidateControllerRequest, candidateControlReplyMatches } from "./job-candidate-lifecycle.ts";

const hold = () => new RuntimeRefused("runtime_recovery_required");
/** Application workers use the execution-account transport, without joining
 * the allocator's execution group or receiving its private socket or paths. */
export class JobCandidateClient {
  readonly config: z.infer<typeof candidateServiceIdentity>;
  private readonly transport: Pick<JobRuntimeClient, "candidateControl">;
  constructor(identity: unknown, transport: Pick<JobRuntimeClient, "candidateControl">) {
    this.config = candidateServiceIdentity.parse(identity); this.transport = transport;
  }
  async controlCandidates(input: unknown) {
    const request = candidateControllerRequest.parse(input);
    const reply = await this.transport.candidateControl({ version: 1, expectedIdentity: this.config, input: request });
    if (canonicalDigest(reply.identity) !== canonicalDigest(this.config) || !candidateControlReplyMatches(request, reply)) throw hold();
    return reply;
  }
}
