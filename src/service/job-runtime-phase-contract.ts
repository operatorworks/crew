import { z } from "zod";
import { containerExitEvidence } from "./job-operation-contract.ts";

const containerId = z.string().regex(/^[a-f0-9]{64}$/);
export const runtimeTermination = containerExitEvidence.omit({ finishedAt: true, exitCode: true }).extend({ terminatedAt: z.iso.datetime() });
export const runtimeActivePhases = [
  z.strictObject({ kind: z.literal("intent") }),
  z.strictObject({ kind: z.literal("prepared"), containerId }),
  z.strictObject({ kind: z.literal("starting"), containerId, deadline: z.iso.datetime() }),
  z.strictObject({ kind: z.literal("running"), containerId, deadline: z.iso.datetime() }),
  z.strictObject({ kind: z.literal("uncertain"), containerId: containerId.nullable(), reason: z.enum(["start_unproven", "handle_unproven", "result_unproven", "termination_unproven"]), termination: runtimeTermination.nullable() }),
  z.strictObject({ kind: z.literal("cancelled") }),
] as const;
