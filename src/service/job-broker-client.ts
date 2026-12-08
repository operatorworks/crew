import type { JobHistory } from "./job-restored-history-contract.ts";
import { brokerPublicationGrantRequest } from "./job-publication-grant-contract.ts";
import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { createHash } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerArtifactRead, brokerArtifactSelection } from "./job-broker-artifact-contract.ts";
import { brokerCandidateRead, consumeCandidateStream } from "./job-candidate-stream.ts";
import { gitSourceTree, gitSourceTreeReceiptFor, maximumGitSourceMetadataBytes } from "./job-git-source-tree.ts";
import { gitConfigurationReceiptFor, maximumGitConfigurationMetadataBytes, verifyGitConfiguration } from "./job-git-configuration.ts";
import { brokerAdoption, brokerIntent, brokerTarget, brokerRefusalCode, brokerWorkspaceScope } from "./job-broker-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
import { publicationReadPermission, pushReadTarget } from "./job-publication-readback-contract.ts";
import { brokerAcknowledgment, brokerApiRequest, brokerApiReplies, brokerApiReply, brokerClientConfiguration, brokerReplyMatches, maximumBrokerReplyBytes, maximumBrokerRequestBytes } from "./job-broker-api-contract.ts";

export class BrokerClientRefused extends Error {
  readonly code: z.infer<typeof brokerRefusalCode>;
  constructor(code: BrokerClientRefused["code"] = "broker_recovery_required") { super(code); this.name = "BrokerClientRefused"; this.code = code; }
}
const hold = () => new BrokerClientRefused();
const refused = z.strictObject({ code: brokerRefusalCode });
/** A lost reply never causes a retry here. Every returned operation is bound
 * to the original target, both digests and the configured Root service epoch. */
export class JobBrokerClient {
  readonly config: z.infer<typeof brokerClientConfiguration>;
  readonly history: JobHistory = { operation: target => this.call({ action: "history_operation", input: target }, brokerApiReplies.history_operation).then(reply => reply.result) };
  constructor(input: unknown) { this.config = brokerClientConfiguration.parse(input); }
  watchDispatch(input:unknown){return this.call({action:"watch_dispatch",input},brokerApiReplies.watch_dispatch).then(value=>value.result);}
  watchStatus(input:unknown){return this.call({action:"watch_status",input},brokerApiReplies.watch_status).then(value=>value.result);}
  watchRetire(input:unknown){return this.call({action:"watch_retire",input},brokerApiReplies.watch_retire).then(value=>value.result);}
  watchCancel(input:unknown){return this.call({action:"watch_cancel",input},brokerApiReplies.watch_cancel).then(value=>value.result);}
  inventory() { return this.call({ action: "inventory", input: {} }, brokerApiReplies.inventory).then(value => value.coverage); }
  adopt(input: unknown) { return this.call({ action: "adopt", input: brokerAdoption.parse(input) }, brokerApiReplies.adopt); }
  prepareWorkspace(input: unknown) { return this.call({ action: "prepare_workspace", input: brokerWorkspaceScope.parse(input) }, brokerApiReplies.prepare_workspace).then(value => value.preparation); }
  dispatch(input: unknown) { return this.call({ action: "dispatch", input: brokerIntent.parse(input) }, brokerApiReplies.dispatch).then(value => value.attempt); }
  status(input: unknown) { return this.call({ action: "status", input: brokerTarget.parse(input) }, brokerApiReplies.status).then(value => value.attempt); }
  readDispatch(input: unknown) { return this.call({ action: "read_dispatch", input: publicationReadPermission.parse(input) }, brokerApiReplies.read_dispatch).then(value => value.probe); }
  readStatus(input: unknown) { return this.call({ action: "read_status", input: pushReadTarget.parse(input) }, brokerApiReplies.read_status); }
  readRetire(input: unknown) { return this.call({ action: "read_retire", input: pushReadTarget.parse(input) }, brokerApiReplies.read_retire); }
  acknowledge(input: unknown) { return this.call({ action: "acknowledge", input: brokerAcknowledgment.parse(input) }, brokerApiReplies.acknowledge).then(value => value.attempt); }
  terminate(input: unknown) { return this.call({ action: "terminate", input: effectScope.parse(input) }, brokerApiReplies.terminate).then(value => value.coverage); }
  authorizePublication(input:unknown) {
    return this.call({action:"authorize_publication",input:brokerPublicationGrantRequest.parse(input)},brokerApiReplies.authorize_publication).then(value=>value.grant);
  }
  inspectPublicationScope(input: unknown) {
    return this.call({ action: "inspect_publication_scope", input: brokerTarget.parse(input) }, brokerApiReplies.inspect_publication_scope).then(value => value.scope);
  }
  quiesce(input: unknown) { return this.call({ action: "quiesce", input: effectScope.parse(input) }, brokerApiReplies.quiesce).then(value => value.coverage); }
  async withCandidate<T>(input: unknown, signal: AbortSignal, run: Parameters<typeof consumeCandidateStream<T>>[0]["run"]) {
    const read = brokerCandidateRead.parse(input), { config } = this, digest = canonicalDigest(read.candidate);
    if (canonicalDigest(read.expectedIdentity) !== canonicalDigest(config.identity)) throw new BrokerClientRefused("broker_conflict");
    signal.throwIfAborted(); await this.peer(); signal.throwIfAborted();
    const encoded = JSON.stringify(read); if (Buffer.byteLength(encoded) > maximumBrokerRequestBytes) throw new BrokerClientRefused("broker_capacity");
    return new Promise<T>((resolve, reject) => {
      const cancellation = new AbortController(), combined = AbortSignal.any([signal, cancellation.signal]); let responded = false;
      const operation = request({ socketPath: config.socket, path: "/v1/broker/candidate", method: "POST", signal: combined, maxHeaderSize: 4096,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(encoded), connection: "close" } }, response => {
        responded = true; response.once("error", () => cancellation.abort()); response.once("aborted", () => cancellation.abort());
        void (async () => {
          if (response.statusCode !== 200) {
            const chunks: Buffer[] = []; let size = 0;
            for await (const chunk of response) { size += chunk.length; if (size > 4096) throw hold(); chunks.push(chunk); }
            const failure = refused.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            throw failure.success ? new BrokerClientRefused(failure.data.code) : hold();
          }
          if (response.headers["content-type"] !== "application/vnd.crew.candidate.v1" ||
              response.headers["content-length"] !== undefined || response.headers["transfer-encoding"] !== "chunked" ||
              response.headers["trailer"] !== "x-crew-candidate-verified" || response.headers["x-crew-candidate-receipt"] !== digest ||
              response.headers["x-crew-broker-identity"] !== canonicalDigest(config.identity)) throw hold();
          const value = await consumeCandidateStream({ bytes: response, receipt: read.candidate, signal: combined, run });
          if (!response.complete || response.trailers["x-crew-candidate-verified"] !== digest) throw hold(); return value;
        })().finally(async () => {
          clearTimeout(timer);
          if (!response.closed) await new Promise<void>(closed => { response.once("close", closed); response.destroy(); });
        }).then(resolve, error => reject(error instanceof BrokerClientRefused ? error : hold()));
      });
      const timer = setTimeout(() => operation.destroy(hold()), 180000);
      operation.once("error", error => { clearTimeout(timer); cancellation.abort(); if (!responded) reject(error instanceof BrokerClientRefused ? error : hold()); }); operation.end(encoded);
    });
  }
  /** Only retained broker manifests supply tracked paths. The writable
   * checkout's index, configuration and ignore rules have no authority here. */
  async readSourceTree(input: unknown, signal: AbortSignal) {
    const read = brokerArtifactRead.parse(input), facts = read.completion.evidence.worker?.facts;
    if (read.artifact !== "source" || !facts || facts.kind !== "fetch" && facts.kind !== "commit" || !facts.sourceTree) throw hold();
    try {
      const source = gitSourceTree.parse(await this.readJsonArtifact(read,signal,maximumGitSourceMetadataBytes));
      if (canonicalDigest(gitSourceTreeReceiptFor({ sourceId: facts.sourceTree.sourceId, source })) !== canonicalDigest(facts.sourceTree)) throw hold();
      return source;
    } catch (error) { throw error instanceof BrokerClientRefused ? error : hold(); }
  }
  async readConfiguration(input: { read: unknown; source: z.infer<typeof gitSourceTree>; signal: AbortSignal }) {
    const read = brokerArtifactRead.parse(input.read), facts = read.completion.evidence.worker?.facts;
    if (read.artifact !== "configuration" || !facts || facts.kind !== "fetch" && facts.kind !== "commit" || !facts.configuration) throw hold();
    try {
      const configuration = verifyGitConfiguration(input.source,await this.readJsonArtifact(read,input.signal,maximumGitConfigurationMetadataBytes));
      if (canonicalDigest(gitConfigurationReceiptFor({sourceId:facts.configuration.sourceId,configuration})) !== canonicalDigest(facts.configuration)) throw hold();
      return configuration;
    } catch (error) { throw error instanceof BrokerClientRefused ? error : hold(); }
  }
  private async readJsonArtifact(read: z.infer<typeof brokerArtifactRead>, signal: AbortSignal, maximumBytes: number): Promise<unknown> {
    const expected = brokerArtifactSelection(read);
    if (expected.bytes > maximumBytes) throw hold();
    const chunks: Buffer[] = []; let size = 0;
    const destination = new Writable({ write(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > expected.bytes) { done(hold()); return; }
      chunks.push(Buffer.from(chunk)); done();
    } });
    try {
      const returned = await this.readArtifact(read, destination, signal); signal.throwIfAborted();
      if (size !== expected.bytes || canonicalDigest(returned) !== canonicalDigest(expected)) throw hold();
      return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
    } catch (error) { throw error instanceof BrokerClientRefused ? error : hold(); }
    finally { destination.destroy(); }
  }
  async readArtifact(input: unknown, destination: Writable, signal: AbortSignal) {
    const read = brokerArtifactRead.parse(input), descriptor = brokerArtifactSelection(read), { config } = this;
    if (canonicalDigest(read.expectedIdentity) !== canonicalDigest(config.identity)) throw new BrokerClientRefused("broker_conflict");
    signal.throwIfAborted(); await this.peer(); signal.throwIfAborted();
    const encoded = JSON.stringify(read); if (Buffer.byteLength(encoded) > maximumBrokerRequestBytes) throw new BrokerClientRefused("broker_capacity");
    return new Promise<typeof descriptor>((resolve, reject) => {
      const cancellation = new AbortController(), combined = AbortSignal.any([signal, cancellation.signal]); let responded = false;
      const operation = request({ socketPath: config.socket, path: "/v1/broker/artifact", method: "POST", signal: combined, maxHeaderSize: 4096,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(encoded), connection: "close" } }, response => {
        responded = true; response.once("error", () => cancellation.abort()); response.once("aborted", () => cancellation.abort());
        void (async () => {
          if (response.statusCode !== 200) {
            const chunks: Buffer[] = []; let bytes = 0;
            for await (const chunk of response) { bytes += chunk.length; if (bytes > 4096) throw hold(); chunks.push(chunk); }
            const error = refused.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            throw error.success ? new BrokerClientRefused(error.data.code) : hold();
          }
          if (response.headers["content-type"] !== "application/octet-stream" || response.headers["content-length"] !== undefined ||
              response.headers["transfer-encoding"] !== "chunked" || response.headers["trailer"] !== "x-crew-artifact-verified" ||
              response.headers["x-crew-broker-identity"] !== canonicalDigest(config.identity) || response.headers["x-crew-artifact-descriptor"] !== canonicalDigest(descriptor)) throw hold();
          const bytes = (async function* () {
            const hash = createHash("sha256"); let size = 0;
            for await (const chunk of response) {
              combined.throwIfAborted(); if (!Buffer.isBuffer(chunk)) throw hold();
              size += chunk.length; if (size > descriptor.bytes) throw hold(); hash.update(chunk); yield chunk;
            }
            if (size !== descriptor.bytes || hash.digest("hex") !== descriptor.digest || !response.complete || response.trailers["x-crew-artifact-verified"] !== descriptor.digest) throw hold();
          })();
          await pipeline(Readable.from(bytes, { objectMode: false, highWaterMark: 65536 }), destination, { signal: combined }); return descriptor;
        })().then(resolve, error => { response.destroy(); reject(error instanceof BrokerClientRefused ? error : hold()); }).finally(() => clearTimeout(timer));
      });
      const timer = setTimeout(() => operation.destroy(hold()), 180000);
      operation.once("error", error => { clearTimeout(timer); cancellation.abort(); if (!responded) reject(error instanceof BrokerClientRefused ? error : hold()); }); operation.end(encoded);
    });
  }
  private async peer() {
    const { config } = this;
    try {
      const parentPath = dirname(config.socket), parent = await lstat(parentPath), socket = await lstat(config.socket);
      for (let path = dirname(parentPath); ; path = dirname(path)) {
        const info = await lstat(path); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold(); if (path === "/") break;
      }
      if (!parent.isDirectory() || parent.uid !== 0 || parent.gid !== config.clientGid || (parent.mode & 0o7777) !== 0o750 || await realpath(parentPath) !== parentPath ||
        !socket.isSocket() || socket.uid !== 0 || socket.gid !== config.clientGid || (socket.mode & 0o7777) !== 0o660 || await realpath(config.socket) !== config.socket) throw hold();
    } catch { throw hold(); }
  }
  private async call<T extends z.infer<typeof brokerApiReply>>(input: { action: string; input: unknown }, schema: z.ZodType<T>): Promise<T> {
    const body = brokerApiRequest.parse({ ...input, version: 1, expectedIdentity: this.config.identity }), encoded = JSON.stringify(body), { config } = this;
    if (Buffer.byteLength(encoded) > maximumBrokerRequestBytes) throw new BrokerClientRefused("broker_capacity");
    await this.peer();
    return new Promise((resolve, reject) => {
      const operation = request({ socketPath: config.socket, path: "/v1/broker", method: "POST", headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(encoded), connection: "close",
      } }, response => {
        const chunks: Buffer[] = []; let size = 0;
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maximumBrokerReplyBytes) operation.destroy(hold()); else chunks.push(chunk); });
        response.once("error", () => reject(hold())); response.once("aborted", () => reject(hold()));
        response.once("end", () => {
          try {
            const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
            if (response.statusCode !== 200) { const error = refused.safeParse(value); reject(error.success ? new BrokerClientRefused(error.data.code) : hold()); return; }
            const result = schema.parse(value); if (!brokerReplyMatches(body, result)) throw hold(); resolve(result);
          } catch { reject(hold()); }
        });
      });
      const timer = setTimeout(() => operation.destroy(hold()), 180000);
      operation.once("close", () => clearTimeout(timer)); operation.once("error", () => reject(hold())); operation.end(encoded);
    });
  }
}
