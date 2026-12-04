import { z } from "zod";

export const runtimeRefusalCode = z.enum(["host_unqualified", "runtime_recovery_required", "stale_generation", "runtime_conflict", "runtime_busy", "runtime_capacity", "attempt_not_found"]);
export class RuntimeRefused extends Error {
  readonly code: z.infer<typeof runtimeRefusalCode>;
  constructor(code: RuntimeRefused["code"]) { super(code); this.name = "RuntimeRefused"; this.code = code; }
}
