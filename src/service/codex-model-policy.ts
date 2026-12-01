import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { canonical } from "./canonical-json.ts";
import { codexExecutable } from "./codex-executable.ts";

const limit = 2_097_152;
const rawDigest = "9e01cd50ec8c4ba6d782413d1154cb2dbe1da63e014d622631b0603bc19659d6";
const restrictedDigest = "867e480d92be38bbf2662b348ace5c4700bb5eac3805b1df0e0b7371d07ea6d6";
const catalogSchema = z.looseObject({ models: z.array(z.looseObject({ slug: z.string().min(1).max(256) })).min(1).max(1024) });
export interface CodexModelPolicy {
  readonly contents: string;
  readonly sha256: string;
  readonly policyVersion: 1;
  readonly nativeVersion: "0.169.0";
}
let cached: CodexModelPolicy | undefined;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** Offline pinned metadata only: no account environment or native inference. */
export async function codexModelPolicy(signal: AbortSignal): Promise<CodexModelPolicy> {
  signal.throwIfAborted();
  if (cached) return cached;
  const home = await mkdtemp(join(tmpdir(), "crew-codex-models-"));
  let result: CodexModelPolicy;
  try {
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(codexExecutable("0.169.0"), ["-c", "analytics.enabled=false", "-c", "feedback.enabled=false", "debug", "models", "--bundled"], {
        cwd: home, env: { HOME: home, CODEX_HOME: home, TMPDIR: home, PATH: "" }, stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let outputBytes = 0, errorBytes = 0, failed = false;
      const stop = () => { failed = true; child.kill("SIGKILL"); };
      const timer = setTimeout(stop, 5_000);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      child.on("error", () => { failed = true; });
      child.stdout.on("data", (bytes: Buffer) => {
        outputBytes += bytes.length;
        if (outputBytes > limit) stop(); else chunks.push(bytes);
      });
      child.stderr.on("data", (bytes: Buffer) => { errorBytes += bytes.length; if (errorBytes > limit) stop(); });
      child.once("close", code => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (failed || code !== 0) reject(new Error("Codex native model policy read failed"));
        else resolve(Buffer.concat(chunks));
      });
    });
    signal.throwIfAborted();
    if (digest(raw) !== rawDigest) throw new Error("Codex native model policy pin mismatch");
    const parsed = catalogSchema.parse(JSON.parse(raw.toString("utf8")));
    if (new Set(parsed.models.map(model => model.slug)).size !== parsed.models.length) throw new Error("Codex native model policy has duplicate models");
    const contents = canonical({ ...parsed, models: parsed.models.map(model => ({
      ...model, tool_mode: "direct", apply_patch_tool_type: null, experimental_supported_tools: [],
    })) });
    if (Buffer.byteLength(contents) !== 744_955 || digest(contents) !== restrictedDigest) throw new Error("Codex restricted model policy pin mismatch");
    result = Object.freeze({ contents, sha256: restrictedDigest, policyVersion: 1 as const, nativeVersion: "0.169.0" as const });
    signal.throwIfAborted();
  } finally { await rm(home, { recursive: true, force: true }); }
  signal.throwIfAborted();
  cached = result;
  return result;
}
