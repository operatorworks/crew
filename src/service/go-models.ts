import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { z } from "zod";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { canonicalDigest } from "./canonical-json.ts";
import { goEndpoint } from "./accounts.ts";

export const goModelIdSchema = z.enum(["glm-5.3", "glm-5.3-flash"]);
export type GoModelId = z.infer<typeof goModelIdSchema>;
export const goPolicyRevision = 1;
export function qualifiedGoDescriptor(modelId: GoModelId) {
  const model = OPENCODE_GO_MODELS[modelId];
  if (!model || model.id !== modelId || model.provider !== "opencode-go" ||
      model.api !== "openai-completions" || model.baseUrl !== goEndpoint) throw new Error("Go descriptor drift");
  return { model, digest: canonicalDigest(model) };
}
export function goProfileIdentity(account: string, modelId: GoModelId) {
  const { digest } = qualifiedGoDescriptor(modelId);
  return "go-" + canonicalDigest({ account, modelId, descriptorDigest: digest, policyRevision: goPolicyRevision });
}
export interface GoCredentialSource { read(): Promise<string | undefined> }
export class GoCredentialFile implements GoCredentialSource {
  readonly path: string | undefined;
  constructor(path: string | undefined) { this.path=path; }
  async read() {
    if (!this.path) return undefined;
    let file;
    try {
      file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 4096 || stat.size === 0) throw new Error();
      const buffer = Buffer.alloc(4097);
      const { bytesRead } = await file.read(buffer,0,buffer.length,0);
      if (bytesRead > 4096) throw new Error();
      const key = new TextDecoder("utf-8", {fatal:true}).decode(buffer.subarray(0,bytesRead)).replace(/\n$/, "");
      if (!/^[\x21-\x7e]{1,4096}$/.test(key)) throw new Error();
      return key;
    } catch { throw new Error("Go credential file is unavailable or invalid"); }
    finally { await file?.close(); }
  }
}
