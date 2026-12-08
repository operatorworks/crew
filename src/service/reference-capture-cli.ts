import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { InstallationRecovery } from "./recovery.ts";

const moduleShape = z.object({ operator: z.object({ recovery: z.instanceof(InstallationRecovery), close: z.unknown() }),
  run: z.unknown(), status: z.unknown() });
const result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("idle"), availability: z.enum(["active", "held"]) }),
  z.strictObject({ kind: z.literal("raw"), generation: z.uuid(), encryption: z.literal("pending"), availability: z.literal("active") }),
  z.strictObject({ kind: z.literal("sealed"), generation: z.uuid(), backupId: z.uuid(), availability: z.literal("active") }),
]);
const statusShape = z.strictObject({ phase: z.enum(["active", "frozen", "restored"]), maintenance: z.enum(["open", "held"]),
  lastSealedAt: z.iso.datetime().nullable(), pendingEncryption: z.int().nonnegative(), unfinished: z.int().nonnegative(), missed: z.boolean() });
let service: z.infer<typeof moduleShape> | undefined;
try {
  const [command, path, ...extra] = process.argv.slice(2);
  if (!path || extra.length || !["scheduled", "recover", "status"].includes(command)) throw new Error("Invalid source operation");
  service = moduleShape.parse(await import(pathToFileURL(resolve(path)).href));
  if (typeof service.run !== "function" || typeof service.status !== "function" || typeof service.operator.close !== "function") throw new Error("Invalid private operator");
  if (command === "status") {
    const value: unknown = await service.status(), status = statusShape.parse(value);
    process.stdout.write(JSON.stringify(status) + "\n");
    if (status.missed || status.pendingEncryption || status.unfinished || status.maintenance === "held" || status.phase !== "active") process.exitCode = 2;
  } else {
    const value: unknown = await service.run(command), receipt = result.parse(value);
    process.stdout.write(JSON.stringify(receipt) + "\n");
    if (receipt.kind === "raw" || receipt.availability === "held") process.exitCode = 2;
  }
} catch {
  process.stderr.write(JSON.stringify({ event: "reference_capture_failed", message: "Keep the source held and inspect private capture diagnostics." }) + "\n");
  process.exitCode = 1;
} finally {
  try { if (typeof service?.operator.close === "function") await service.operator.close(); }
  catch { process.exitCode = 1; }
}
