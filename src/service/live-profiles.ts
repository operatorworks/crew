import { qualifiedGoDescriptor, type GoModelId } from "./go-models.ts";
import { createHash } from "node:crypto";
import { readCodexSubscription } from "./codex-subscription.ts";
import { codexSubscriptionHome, credential, goEndpoint, goModel, readLiveProfiles, userAgent } from "./accounts.ts";
import { createProvider, InMemoryCredentialStore, InMemoryModelsStore, type StreamOptions } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import { ModelRuntime, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { MemberProfile } from "./profiles.ts";
import { readGoCatalog } from "./model-catalog.ts";
import { codingResponseTokens } from "./pi-coding-context.ts";

const profileVariants = {
  crew: {delegateTask:true,protectedTool:"record_work_item"},
  "next-step": {humanTool:"choose_next_step"},
  approval: {protectedTool:"record_work_item"},
} as const;

function codexProfileLabel(model: string) {
  return /^[A-Za-z0-9._-]+$/.test(model) && Buffer.byteLength(model) <= 90 &&
    !Object.keys(profileVariants).some(suffix => model.endsWith("." + suffix)) && !/^model-[0-9a-f]{64}$/.test(model) ? model :
    `model-${createHash("sha256").update(model).digest("hex")}`;
}

export async function configureGo(key: string, transport: typeof fetch, selectedModel: GoModelId = goModel, stableSession?: string) {
  const goModel = selectedModel;
  const { model } = qualifiedGoDescriptor(goModel);
  if (model.provider !== "opencode-go" || model.api !== "openai-completions" ||
      model.id !== goModel || model.baseUrl !== goEndpoint) throw new Error("Pi's Go model route changed");

  const guardedFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (stableSession) req.headers.set("x-opencode-session", stableSession);
    if (req.url !== goEndpoint + "/chat/completions" || req.method !== "POST") {
      throw new Error("Unexpected OpenCode Go request destination");
    }
    if (req.headers.get("authorization") !== "Bearer " + key ||
        req.headers.get("user-agent") !== userAgent || req.headers.has("x-opencode-client") ||
        !req.headers.get("x-opencode-session")) throw new Error("Missing BirbCrew request identity");
    const body = await req.text();
    if (JSON.parse(body).model !== goModel) throw new Error("Unexpected OpenCode Go model");
    const budget = z.object({ max_tokens: z.int().positive().max(codingResponseTokens).optional(),
      max_completion_tokens: z.int().positive().max(codingResponseTokens).optional() }).parse(JSON.parse(body));
    if (budget.max_tokens === undefined && budget.max_completion_tokens === undefined) throw new Error("Missing OpenCode Go output-token budget");
    const headers = new Headers();
    for (const name of ["authorization", "content-type", "accept", "user-agent", "x-opencode-session"]) {
      const value = req.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return transport(req.url, { method: "POST", headers, body, signal: req.signal, redirect: "error" });
  };
  const api = withOpenCodeSessionHeader(openAICompletionsApi());
  const options = (opts?: StreamOptions) => ({
    ...opts, apiKey: key, fetch: guardedFetch, maxRetries: 0, maxTokens: codingResponseTokens,
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider(createProvider({
    id: model.provider, models: [model], auth: { apiKey: {
      name: "Approved Go credential", resolve: async () => ({ auth: { apiKey: key } }),
    } },
    api: {
      stream: (m, ctx, opts) => api.stream(m, ctx, options(opts)),
      streamSimple: (m, ctx, opts) => api.streamSimple(m, ctx, options(opts)),
    },
  }));

  async function prepare() {
    try {
      const response = await transport(goEndpoint + "/models", {
        headers: { Authorization: "Bearer " + key, "User-Agent": userAgent },
        redirect: "error", signal: AbortSignal.timeout(20_000),
      });
      if (!(await readGoCatalog(response)).data.some(({ id }) => id === goModel)) throw new Error();
    } catch { throw new Error("Go preflight did not confirm the approved model"); }
    let confirmed = false;
    let mismatch = false;
    const extension: ExtensionFactory = (pi) => {
      pi.on("before_provider_headers", (event) => {
        event.headers["User-Agent"] = userAgent;
        event.headers["x-opencode-client"] = null;
      });
      pi.on("provider_stream_event", (event) => {
        const frame = z.object({ model: z.string() }).safeParse(event.data);
        if (!frame.success) return;
        if (frame.data.model === goModel) confirmed = true;
        else mismatch = true;
      });
    };
    return { extension, verify() {
      if (mismatch || !confirmed) throw new Error("Go stream did not confirm the approved response model");
    } };
  }
  return { model, modelRuntime, prepare };
}

// The configured account is fixed for the life of the process, so a turn has nothing to read again.
// The Codex drivers still require the hook: it marks a profile that carries its own account credential.
const configuredAccount = async () => {};

/**
 * Builds the live member profiles from BIRBCREW_LIVE_PROFILES alone. Each configured engine needs its real
 * credential now (an API key) or on every turn (the Codex sign-in), and a missing one is an error, never a fallback.
 */
export async function loadLiveProfiles(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch, subscriptionCredential = readCodexSubscription) {
  return configureLiveAccounts(readLiveProfiles(env), env, transport, subscriptionCredential);
}

export async function configureLiveAccounts(accounts: ReturnType<typeof readLiveProfiles>, env: NodeJS.ProcessEnv,
  transport: typeof fetch = fetch, subscriptionCredential = readCodexSubscription) {
  const configured = new Map<string, MemberProfile>();
  if (accounts.pi) {
    configured.set("pi-go-glm-5.3-flash.v1", {
      accountId: accounts.pi.account,
      pi: await configureGo(credential(env.OPENCODE_GO_API_KEY, "OPENCODE_GO_API_KEY"), transport),
    });
  }
  if (accounts.claude) {
    const { model, account } = accounts.claude;
    const claude = { model, baseUrl: "https://api.anthropic.com",
      apiKey: credential(env.BIRBCREW_CLAUDE_API_KEY, "BIRBCREW_CLAUDE_API_KEY") };
    configured.set(`anthropic-${model}.v1`, { accountId: account, claude });
  }
  if (accounts.codex?.provider === "chatgpt-subscription") {
    const { model, account_id } = accounts.codex;
    const home = codexSubscriptionHome(env);
    configured.set(`chatgpt-${codexProfileLabel(model)}.v1`, {
      accountId: account_id,
      codex: { model, authorize: configuredAccount, subscription: () => subscriptionCredential(home, account_id) },
    });
  } else if (accounts.codex) {
    const { model, account } = accounts.codex;
    configured.set(`openai-${codexProfileLabel(model)}.v1`, { accountId: account,
      codex: { model, authorize: configuredAccount, apiKey: credential(env.BIRBCREW_CODEX_API_KEY, "BIRBCREW_CODEX_API_KEY") } });
  }
  for (const [name, profile] of [...configured]) {
    for (const [suffix,variant] of Object.entries(profileVariants)) {
      if (suffix === "crew" && !profile.pi) continue;
      configured.set(name.replace(/\.v1$/, `.${suffix}.v1`), {...profile,...variant});
    }
  }
  if (accounts.cursor) {
    configured.set("cursor.v1", {
      accountId: accounts.cursor.account,
      requestTextBytes: accounts.cursor.requestTextBytes,
      cursor: { model: accounts.cursor.model, cwd: accounts.cursor.cwd, apiKey: credential(env.BIRBCREW_CURSOR_API_KEY, "BIRBCREW_CURSOR_API_KEY") },
    });
  }
  if (accounts.opencode) {
    const variables: Record<string, string> = {};
    for (const name of accounts.opencode.env) variables[name] = credential(env[name], name);
    configured.set("opencode.v1", {
      accountId: accounts.opencode.account,
      requestTextBytes: accounts.opencode.requestTextBytes,
      opencode: {
        model: accounts.opencode.model, cwd: accounts.opencode.cwd, executable: accounts.opencode.executable,
        account: accounts.opencode.account, env: variables,
      },
    });
  }
  return configured;
}
