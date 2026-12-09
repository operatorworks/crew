import { z } from "zod";

export const liveGoLimits = Object.freeze({ modelRequests: 8, catalogRequests: 9, responseTokens: 2048, milliseconds: 600_000 });
export class LiveGoRefused extends Error {
  readonly code: "profile_invalid" | "request_limit" | "deadline" | "route_invalid" | "response_invalid";
  constructor(code: LiveGoRefused["code"]) { super(code); this.name = "LiveGoRefused"; this.code = code; }
}
const proofStage = z.enum(["runtime", "runtime_setup", "runtime_prepare", "runtime_accounts", "runtime_storage", "runtime_rootless", "runtime_image",
  "runtime_quota", "runtime_seed", "runtime_baseline", "runtime_invoke", "runtime_verify", "credential", "catalog", "native", "usage", "tool", "completion", "verification"]);
const failureReason = z.enum(["profile_invalid", "request_limit", "deadline", "route_invalid", "response_invalid", "verification_failed"]);
export class LiveGoStageFailure extends Error {
  readonly stage: z.infer<typeof proofStage>;
  readonly reason: z.infer<typeof failureReason>;
  constructor(stage: unknown, reason: unknown = "verification_failed") {
    super("verification_failed"); this.name = "LiveGoStageFailure";
    this.stage = proofStage.safeParse(stage).data ?? "verification";
    this.reason = failureReason.safeParse(reason).data ?? "verification_failed";
  }
}
const invalidProfile = (): never => { throw new LiveGoRefused("profile_invalid"); };

/** Parse data only. No shell, variable expansion, profile evaluation or error
 * containing the surrounding profile/credential text. */
export function literalGoCredential(input: unknown): string {
  const parsed = z.string().max(131072).safeParse(input);
  if (!parsed.success || !parsed.data.isWellFormed() || parsed.data.includes("\0")) return invalidProfile();
  let selected: string | undefined;
  for (const line of parsed.data.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (!/\bOPENCODE_GO_API_KEY\s*=/.test(line)) continue;
    if (selected !== undefined) return invalidProfile();
    const match = /^\s*(?:export\s+)?OPENCODE_GO_API_KEY=(?:'([^']*)'|"([^"\\$`]*)"|([^\s'"\\$`;|&<>()]+))\s*(?:#.*)?$/.exec(line);
    if (!match) return invalidProfile();
    const value = match[1] ?? match[2] ?? match[3];
    if (value === undefined || !/^[\x21-\x7e]{1,4096}$/.test(value) || /[\\$`]/.test(value)) return invalidProfile();
    selected = value;
  }
  return selected ?? invalidProfile();
}

/** Request attempts are spent before dispatch, including failed requests.
 * Every request shares the proof's deadline; no retry receives a new budget. */
export class LiveGoBudget {
  private readonly now: () => number;
  private readonly expires: number;
  private readonly cancellation = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private models = 0;
  private catalogs = 0;
  constructor(now: () => number = Date.now) {
    this.now = now; this.expires = now() + liveGoLimits.milliseconds;
    this.timer = setTimeout(() => this.cancellation.abort(new LiveGoRefused("deadline")), liveGoLimits.milliseconds);
    this.timer.unref();
  }
  get signal() { return this.cancellation.signal; }
  get counts() { return { modelRequests: this.models, catalogRequests: this.catalogs }; }
  check() {
    if (this.cancellation.signal.aborted || this.now() >= this.expires) {
      this.cancellation.abort(new LiveGoRefused("deadline")); throw new LiveGoRefused("deadline");
    }
  }
  spend(kind: "model" | "catalog") {
    this.check();
    if (kind === "model") {
      if (this.models >= liveGoLimits.modelRequests) throw new LiveGoRefused("request_limit");
      this.models++;
    } else {
      if (this.catalogs >= liveGoLimits.catalogRequests) throw new LiveGoRefused("request_limit");
      this.catalogs++;
    }
  }
  close() { clearTimeout(this.timer); this.cancellation.abort(); }
}

const requestBudget = z.object({ model: z.string(), stream: z.literal(true), max_tokens: z.int().positive().max(liveGoLimits.responseTokens).optional(),
  max_completion_tokens: z.int().positive().max(liveGoLimits.responseTokens).optional() });
/** Wrap the production relay's transport, rather than loading another provider
 * or modifying its selected descriptor. Bodies are validated, never retained. */
export function boundedGoTransport(input: { model: string; key: string; endpoint: string; budget: LiveGoBudget; transport: typeof fetch }) {
  const statistics = { routeValidated: true, headersValidated: true, modelResponses: 0, catalogResponses: 0 };
  const transport: typeof fetch = async (url, init) => {
    const request = new Request(url, init), catalog = request.url === input.endpoint + "/models";
    if (!(catalog && request.method === "GET" || request.url === input.endpoint + "/chat/completions" && request.method === "POST") || request.redirect !== "error")
      throw new LiveGoRefused("route_invalid");
    if (request.headers.get("authorization") !== "Bearer " + input.key || !request.headers.get("user-agent") ||
      (!catalog && (!request.headers.get("x-opencode-session") || request.headers.has("x-opencode-client")))) throw new LiveGoRefused("route_invalid");
    let body: string | undefined;
    if (!catalog) {
      body = await request.text();
      if (Buffer.byteLength(body) > 2 * 1024 ** 2 || body.includes(input.key)) throw new LiveGoRefused("route_invalid");
      let value: unknown; try { value = JSON.parse(body); } catch { throw new LiveGoRefused("route_invalid"); }
      const parsed = requestBudget.safeParse(value);
      if (!parsed.success || parsed.data.model !== input.model || parsed.data.max_tokens === undefined && parsed.data.max_completion_tokens === undefined)
        throw new LiveGoRefused("route_invalid");
    }
    input.budget.spend(catalog ? "catalog" : "model");
    let response: Response;
    try {
      response = await input.transport(request.url, { method: request.method, headers: request.headers, body,
        redirect: "error", signal: AbortSignal.any([request.signal, input.budget.signal]) });
    } catch { input.budget.check(); throw new LiveGoRefused("response_invalid"); }
    try { input.budget.check(); } catch (error) { await response.body?.cancel(); throw error; }
    if (!response.ok || (!catalog && !response.headers.get("content-type")?.startsWith("text/event-stream"))) {
      await response.body?.cancel(); throw new LiveGoRefused("response_invalid");
    }
    if (catalog) statistics.catalogResponses++; else statistics.modelResponses++;
    return response;
  };
  return { transport, statistics };
}
