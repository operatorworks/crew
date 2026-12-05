import { z } from "zod";
import { isUtf8 } from "node:buffer";
import { utf8Text } from "@birbcrew/client/contract";
import { commandProgressFrame } from "./job-tool-progress-protocol.ts";

export const qualificationCommandResult = z.strictObject({ kind: z.literal("command"), purpose: z.literal("test"),
  exitCode: z.int().min(0).max(255).nullable(), signal: utf8Text(128).nullable(), timedOut: z.boolean(),
  stdout: commandProgressFrame.shape.stdout, stderr: commandProgressFrame.shape.stderr })
  .refine(value => (value.exitCode === null) !== (value.signal === null) && Buffer.byteLength(JSON.stringify(value)) <= 32768);

const encodedOutput=z.strictObject({encoding:z.literal("utf8_base64"),bytes:z.string().max(43692),
  totalBytes:commandProgressFrame.shape.stdout.shape.totalBytes,truncated:z.boolean()}).refine(value=>{
  const bytes=Buffer.from(value.bytes,"base64");
  return bytes.length<=32768 && bytes.toString("base64")===value.bytes && isUtf8(bytes);
});
export function qualificationOutputText(output:z.infer<typeof encodedOutput>|z.infer<typeof commandProgressFrame>["stdout"]) {
  return "encoding" in output ? Buffer.from(output.bytes,"base64").toString("utf8") : output.text;
}
export const encodedQualificationCommandResult=z.strictObject({...qualificationCommandResult.shape,stdout:encodedOutput,stderr:encodedOutput})
  .refine(value=>qualificationCommandResult.safeParse({...value,
    stdout:{text:qualificationOutputText(value.stdout),totalBytes:value.stdout.totalBytes,truncated:value.stdout.truncated},
    stderr:{text:qualificationOutputText(value.stderr),totalBytes:value.stderr.totalBytes,truncated:value.stderr.truncated}}).success);

/** The immutable report remains JSON-safe without changing captured bytes. */
export function encodeQualificationCommand(input:unknown) {
  const value=qualificationCommandResult.parse(input);
  const encode=(output:z.infer<typeof commandProgressFrame>["stdout"])=>({encoding:"utf8_base64",bytes:Buffer.from(output.text).toString("base64"),
    totalBytes:output.totalBytes,truncated:output.truncated});
  return encodedQualificationCommandResult.parse({...value,stdout:encode(value.stdout),stderr:encode(value.stderr)});
}
