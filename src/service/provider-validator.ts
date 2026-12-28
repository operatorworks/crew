import {z} from "zod";
import {providerTemplate} from "@birbcrew/client/contract";
import {approvedAcp,checkRunnerTemplate} from "./provider-adapters.ts";
import {goEndpoint,userAgent} from "./accounts.ts";
import {goModelIdSchema,qualifiedGoDescriptor} from "./go-models.ts";
import {readGoCatalog} from "./model-catalog.ts";

const descriptor = z.strictObject({
  template:providerTemplate.extend({policyDigest:z.string().regex(/^[0-9a-f]{64}$/)}),
  secrets:z.record(z.string(),z.string().regex(/^[!-~]{1,4096}$/)),
});
export type ValidationOutcome = "validated" | "invalid_credential" | "unsupported_runtime" | "unavailable";

async function responseIdentity(response: Response, field: "id"|"model") {
  const reader = response.body?.getReader();
  if (!reader) return;
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 65536) return;
      chunks.push(value);
    }
    return z.record(z.string(),z.unknown()).parse(JSON.parse(Buffer.concat(chunks).toString()))[field];
  } finally { await reader.cancel().catch(() => {}); }
}

// The runner receives a model and its declared fields through private stdin.
// Only fixed provider destinations receive a key. No SDK retries or tools.
export async function validateProvider(input: unknown, transport = fetch): Promise<ValidationOutcome> {
  try {
    const {template,secrets} = descriptor.parse(input);
    if (Object.keys(secrets).length !== template.secretFields.length ||
        !template.secretFields.every(field => secrets[field])) return "unsupported_runtime";
    try { await checkRunnerTemplate(template); } catch { return "unsupported_runtime"; }
    let route = template.provider;
    let model = template.model;
    let key = secrets.apiKey;
    if (template.provider === "opencode") {
      const policy = await approvedAcp(template);
      route = policy.upstream;
      model = policy.upstreamModel;
      key = secrets[policy.credentialField];
    }
    const paid = template.validation.kind === "paid_probe" ? template.validation : null;
    if (paid && (paid.maxInputTokens < 64 || (route !== "openai" && route !== "anthropic"))) return "unsupported_runtime";
    const headers = new Headers();
    let destination: string;
    let body: string | undefined;
    switch (route) {
      case "openai":
        destination = "https://api.openai.com/v1/"+(paid ? "responses" : "models/"+encodeURIComponent(model));
        headers.set("Authorization","Bearer "+key);
        if (paid) body = JSON.stringify({model,input:"1",max_output_tokens:paid.maxOutputTokens,store:false});
        break;
      case "anthropic":
        destination = "https://api.anthropic.com/v1/"+(paid ? "messages" : "models/"+encodeURIComponent(model));
        headers.set("x-api-key",key);
        headers.set("anthropic-version","2023-06-01");
        if (paid) body = JSON.stringify({model,messages:[{role:"user",content:"1"}],max_tokens:paid.maxOutputTokens});
        break;
      case "opencode-go":
        qualifiedGoDescriptor(goModelIdSchema.parse(model));
        destination = goEndpoint+"/models";
        headers.set("Authorization","Bearer "+key);
        headers.set("User-Agent",userAgent);
        break;
      case "cursor": {
        const {Cursor} = await import("@cursor/sdk");
        return (await Cursor.models.list({apiKey:key})).some(entry => entry.id === model) ? "validated" : "unavailable";
      }
      default: return "unsupported_runtime";
    }
    if (body) headers.set("content-type","application/json");
    const response = await transport(destination,{headers,body,method:body ? "POST" : "GET",redirect:"error",signal:AbortSignal.timeout(paid?.deadlineMs ?? 10000)});
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 401 || response.status === 403 ? "invalid_credential" : "unavailable";
    }
    const matched = route === "opencode-go"
      ? (await readGoCatalog(response)).data.some(model => model.id === template.model)
      : (await responseIdentity(response,paid ? "model" : "id")) === model;
    return matched ? "validated" : "unavailable";
  } catch { return "unavailable"; }
}

if (import.meta.main) {
  process.stdout.write("ready\n");
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 98304) throw new Error();
      chunks.push(chunk);
    }
    process.stdout.write(await validateProvider(JSON.parse(Buffer.concat(chunks).toString()))+"\n");
  } catch { process.stdout.write("unavailable\n"); }
}
