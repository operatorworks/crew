import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { z } from "zod";

const require = createRequire(import.meta.url);
export function codexExecutable(expectedVersion?: string) {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : undefined;
  if (process.platform !== "linux" || !arch) throw new Error("Codex member requires Linux arm64 or x64");
  const manifest = require.resolve("@openai/codex-linux-" + process.arch + "/package.json");
  if (expectedVersion && !z.object({version:z.literal(`${expectedVersion}-linux-${process.arch}`)}).safeParse(require(manifest)).success) {
    throw new Error("Codex native package version requires policy requalification");
  }
  const pkg = dirname(manifest);
  return join(pkg, "vendor", arch + "-unknown-linux-musl", "bin", "codex");
}
