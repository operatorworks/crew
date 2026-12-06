import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { brokerRecipe } from "./job-broker-contract.ts";
import { brokerCredentialConfiguration, brokerCredentialMaterial, brokerGithubToken } from "./job-broker-credential-contract.ts";

export class BrokerCredentialRefused extends Error {
  constructor() { super("broker_credential_unavailable"); this.name = "BrokerCredentialRefused"; }
}
const hold = () => new BrokerCredentialRefused();
const account = z.object({ oauth_token: brokerGithubToken.optional() });
const host = z.object({ user: z.string(), oauth_token: brokerGithubToken.optional(), users: z.record(z.string(), z.unknown()).optional() });

/** Selected sources only, for the Root dispatcher's fresh SQL-claim and durable
 * gate-spend path. Material belongs only in that attempt's one-shot pipe;
 * it is never part of prepared data, retained state or a returned receipt. */
export class JobBrokerCredentials {
  private readonly config: z.infer<typeof brokerCredentialConfiguration>;
  constructor(input: unknown) { this.config = brokerCredentialConfiguration.parse(input); }

  private async read(path: string, ownerUid: number, maximum: number, privateFile: boolean) {
    if (await realpath(path) !== path) throw hold();
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      const metadata = await lstat(parent);
      if (!metadata.isDirectory() || ![0, ownerUid].includes(metadata.uid) || (metadata.mode & 0o022)) throw hold();
      if (parent === "/") break;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || (before.uid !== BigInt(ownerUid) && (privateFile || before.uid !== 0n)) || before.nlink !== 1n ||
        (before.mode & (privateFile ? 0o077n : 0o022n)) || before.size < 1n || before.size > BigInt(maximum)) throw hold();
      const buffer = Buffer.alloc(maximum + 1); let bytes = 0;
      while (bytes < buffer.length) {
        const read = await file.read(buffer, bytes, buffer.length - bytes, null);
        if (!read.bytesRead) break; bytes += read.bytesRead;
      }
      const after = await file.stat({ bigint: true }), current = await lstat(path, { bigint: true });
      if (bytes !== Number(before.size) || bytes > maximum || after.size !== before.size || after.ctimeNs !== before.ctimeNs ||
        after.mtimeNs !== before.mtimeNs || current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) throw hold();
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes));
    } finally { await file.close(); }
  }

  private async github() {
    const source = this.config.github, text = await this.read(source.path, source.ownerUid, 65536, true);
    const document = parseDocument(text, { schema: "core", version: "1.2", uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw hold();
    const value: unknown = document.toJS({ maxAliasCount: 0 });
    const hosts = z.record(z.string(), z.unknown()).parse(value), selected = host.parse(hosts["github.com"]);
    if (selected.user !== source.account) throw hold();
    const token = selected.users ? account.parse(selected.users[source.account]).oauth_token : selected.oauth_token;
    if (!token || (selected.oauth_token && selected.oauth_token !== token)) throw hold();
    return { kind: "https", token } as const;
  }

  async loadWatch() {
    if(process.getuid?.()!==0 || process.geteuid?.()!==0)throw hold();
    try {return await this.github();}catch{throw hold();}
  }

  async load(input: unknown): Promise<z.infer<typeof brokerCredentialMaterial>> {
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) throw hold();
    try {
      const recipe = brokerRecipe.parse(input);
      switch (recipe.kind) {
        case "commit": case "export_bundle": return { kind: "none" };
        case "fetch": case "push": {
          if (recipe.plan.transport === "https") return await this.github();
          const source = this.config.ssh; if (!source) throw hold();
          const privateKey = await this.read(source.identityFile, source.ownerUid, 65536, true);
          const knownHosts = await this.read(source.knownHostsFile, source.ownerUid, 1024 * 1024, false);
          if (!/^-----BEGIN (?:OPENSSH|RSA|EC|DSA) PRIVATE KEY-----\r?\n/.test(privateKey)) throw hold();
          return brokerCredentialMaterial.parse({ kind: "ssh", privateKey, knownHosts });
        }
        case "create_draft": case "reply": case "read_issue": case "read_pull": case "read_pulls": case "read_comments":
        case "read_publication": case "publication_draft": case "publication_reply": return await this.github();
        default: { const exhaustive: never = recipe; return exhaustive; }
      }
    } catch { throw hold(); }
  }
}
