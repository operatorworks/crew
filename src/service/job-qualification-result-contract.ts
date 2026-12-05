import { z } from "zod";
import { utf8Text } from "@birbcrew/client/contract";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";

export const qualificationCommandResult = z.strictObject({ kind: z.literal("command"), purpose: z.literal("test"),
  exitCode: z.int().min(0).max(255).nullable(), signal: utf8Text(128).nullable(), timedOut: z.boolean(),
  stdout: commandProgressFrame.shape.stdout, stderr: commandProgressFrame.shape.stderr })
  .refine(value => (value.exitCode === null) !== (value.signal === null) && Buffer.byteLength(JSON.stringify(value)) <= 32768);
