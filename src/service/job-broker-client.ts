import { request } from "node:http";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { brokerAdoption, brokerIntent, brokerTarget, brokerRefusalCode, brokerWorkspaceScope } from "./job-broker-contract.ts";
import { effectScope } from "./job-operation-contract.ts";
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
  constructor(input: unknown) { this.config = brokerClientConfiguration.parse(input); }
  inventory() { return this.call({ action: "inventory", input: {} }, brokerApiReplies.inventory).then(value => value.coverage); }
  adopt(input: unknown) { return this.call({ action: "adopt", input: brokerAdoption.parse(input) }, brokerApiReplies.adopt); }
  prepareWorkspace(input: unknown) { return this.call({ action: "prepare_workspace", input: brokerWorkspaceScope.parse(input) }, brokerApiReplies.prepare_workspace).then(value => value.preparation); }
  dispatch(input: unknown) { return this.call({ action: "dispatch", input: brokerIntent.parse(input) }, brokerApiReplies.dispatch).then(value => value.attempt); }
  status(input: unknown) { return this.call({ action: "status", input: brokerTarget.parse(input) }, brokerApiReplies.status).then(value => value.attempt); }
  acknowledge(input: unknown) { return this.call({ action: "acknowledge", input: brokerAcknowledgment.parse(input) }, brokerApiReplies.acknowledge).then(value => value.attempt); }
  terminate(input: unknown) { return this.call({ action: "terminate", input: effectScope.parse(input) }, brokerApiReplies.terminate).then(value => value.coverage); }
  quiesce(input: unknown) { return this.call({ action: "quiesce", input: effectScope.parse(input) }, brokerApiReplies.quiesce).then(value => value.coverage); }
  private async call<T extends z.infer<typeof brokerApiReply>>(input: { action: string; input: unknown }, schema: z.ZodType<T>): Promise<T> {
    const body = brokerApiRequest.parse({ ...input, version: 1, expectedIdentity: this.config.identity }), encoded = JSON.stringify(body), { config } = this;
    if (Buffer.byteLength(encoded) > maximumBrokerRequestBytes) throw new BrokerClientRefused("broker_capacity");
    try {
      const parentPath = dirname(config.socket), parent = await lstat(parentPath), socket = await lstat(config.socket);
      for (let path = dirname(parentPath); ; path = dirname(path)) {
        const info = await lstat(path); if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw hold(); if (path === "/") break;
      }
      if (!parent.isDirectory() || parent.uid !== 0 || parent.gid !== config.clientGid || (parent.mode & 0o7777) !== 0o750 || await realpath(parentPath) !== parentPath ||
        !socket.isSocket() || socket.uid !== 0 || socket.gid !== config.clientGid || (socket.mode & 0o7777) !== 0o660 || await realpath(config.socket) !== config.socket) throw hold();
    } catch { throw hold(); }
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
