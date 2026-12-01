import { createHash } from "node:crypto";
import { canonicalDigest } from "./canonical-json.ts";
import { z } from "zod";
import { runTrustedPi } from "./trusted-pi.ts";
import { runTrustedClaude } from "./trusted-claude.ts";
import { runCodexApplicationTurn } from "./codex.ts";
import type { TrustedDriverInput, TrustedNativeInput, TrustedNativeProfile, TrustedNativeResult } from "./trusted-native-types.ts";
export type { TrustedNativeInput, TrustedNativeTool, TrustedNativeProfile } from "./trusted-native-types.ts";

const envelope = z.strictObject({version:z.literal(1),engine:z.enum(["pi","claude","codex"]),
  threadId:z.uuid(),binding:z.string(),capabilities:z.hash("sha256"),state:z.json()});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  try {
    return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }),new Promise<never>((_,reject) => {
      stop = () => reject(new Error("Trusted tool deadline or cancellation"));
      signal.addEventListener("abort",stop,{once:true});
      if (signal.aborted) stop();
    })]);
  } finally { signal.removeEventListener("abort",stop); }
}

/** Host-only seam. Never construct this input from AG-UI tools/context or client labels. */
export async function runTrustedNativeTurn(input: TrustedNativeInput, profile: TrustedNativeProfile) {
  input = {...input,tools:structuredClone(input.tools),signal:AbortSignal.any([input.signal,AbortSignal.timeout(170_000)])};
  input.signal.throwIfAborted();
  z.uuid().parse(input.threadId); z.uuid().parse(input.runId);
  if (profile.engine !== input.engine || !input.binding || Buffer.byteLength(input.binding) > 4096 ||
      !input.text || Buffer.byteLength(input.text) > 16384 || Buffer.byteLength(input.context) > 262144 ||
      input.tools.length > 16 || new Set(input.tools.map(t => t.name)).size !== input.tools.length) throw new Error("Invalid trusted native input");
  for (const tool of input.tools) {
    if (["read","bash","edit","write","grep","find","ls","delegate_task"].includes(tool.name) || !/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || !tool.description || Buffer.byteLength(tool.description)>4096 ||
        tool.inputSchema.type !== "object" || Buffer.byteLength(JSON.stringify(tool.inputSchema)) > 16384 ||
        !Number.isSafeInteger(tool.maxArgumentBytes) || tool.maxArgumentBytes < 1 || tool.maxArgumentBytes > 65536 ||
        !Number.isSafeInteger(tool.maxResultBytes) || tool.maxResultBytes < 1 || tool.maxResultBytes > 65536 ||
        !Number.isSafeInteger(tool.deadlineMs) || tool.deadlineMs < 1 || tool.deadlineMs > 120000) throw new Error("Invalid trusted tool definition");
  }
  const capabilities = (input.engine === "codex" ? canonicalDigest : hash)({context:input.context,tools:input.tools});
  const previous = input.checkpoint === null ? null : envelope.parse(input.checkpoint);
  if (previous && (previous.engine !== input.engine || previous.threadId !== input.threadId ||
      previous.binding !== input.binding || previous.capabilities !== capabilities)) throw new Error("Trusted checkpoint scope or capabilities changed");
  if (previous?.engine === "codex" && previous.state === null) throw new Error("Unsupported trusted Codex checkpoint state");
  let calls = 0;
  const delivered = new Map<string,{name:string;deadlineMs:number}>();
  const {beforeToolResults,...driverInput} = input;
  const bounded: TrustedDriverInput = {...driverInput,checkpoint:previous?.state ?? null,
    async dispatch(call) {
      const tool = input.tools.find(t => t.name === call.toolName);
      if (!tool || ++calls > 16 || !call.nativeCallId || call.nativeCallId.length > 256 ||
          Buffer.byteLength(JSON.stringify(call.args)) > tool.maxArgumentBytes) throw new Error("Unregistered or excessive native tool call");
      if (delivered.has(call.nativeCallId)) throw new Error("Repeated native tool identity");
      const signal = AbortSignal.any([input.signal,call.signal,AbortSignal.timeout(tool.deadlineMs)]);
      signal.throwIfAborted();
      const result = await abortable(signal, () => input.dispatch({...call,signal}).catch(() => { throw new Error("Trusted application tool failed"); }));
      signal.throwIfAborted();
      if (typeof result.text !== "string" || typeof result.isError !== "boolean" || Buffer.byteLength(result.text) > tool.maxResultBytes) throw new Error("Trusted tool result exceeds bound");
      delivered.set(call.nativeCallId,{name:call.toolName,deadlineMs:tool.deadlineMs});
      return result;
    },
    async releaseBudget(calls, signal) {
      input.signal.throwIfAborted(); signal.throwIfAborted();
      const budgets = calls.map(call => {
        const result = delivered.get(call.nativeCallId);
        if (!result || result.name !== call.toolName) throw new Error("Unpaired native tool result");
        return result.deadlineMs;
      });
      // Execution budgets finish with each call. Batch release has its own finite budget.
      const bounded = AbortSignal.any([signal,input.signal,AbortSignal.timeout(Math.min(120_000,...budgets))]);
      bounded.throwIfAborted();
      await abortable(bounded,async () => { await beforeToolResults?.(calls, bounded); });
      bounded.throwIfAborted();
      return bounded;
    },
    async onToolDelivered(call) {
      input.signal.throwIfAborted();
      if (delivered.get(call.nativeCallId)?.name !== call.toolName) throw new Error("Unpaired native tool result");
      await input.onToolDelivered?.(call);
    },
  };
  const result: TrustedNativeResult = profile.engine === "pi" ? await runTrustedPi(bounded,profile.profile) :
    profile.engine === "claude" ? await runTrustedClaude(bounded,profile.profile) : await runCodexApplicationTurn(bounded,profile.profile);
  input.signal.throwIfAborted();
  const checkpoint = envelope.parse({version:1,engine:input.engine,threadId:input.threadId,binding:input.binding,capabilities,state:result.checkpoint});
  if (Buffer.byteLength(JSON.stringify(checkpoint)) > 4 * 1024 * 1024) throw new Error("Trusted checkpoint exceeds 4 MiB");
  return {text:result.text,checkpoint,usage:result.usage};
}
