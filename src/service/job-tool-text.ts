import type { z } from "zod";
import type { commandProgressFrame } from "./job-tool-progress-protocol.ts";

export const toolDisplayText = (text: string) => text.includes("\u0000") || !text.isWellFormed()
  ? "Output shown as a JSON string:\n" + JSON.stringify(text) : text;

export function toolTextPreview(text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= 32768) return { text, truncated: false };
  let end = 32768;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}
export function toolProgressText(frame: z.infer<typeof commandProgressFrame>, abandoned: boolean) {
  const prefix = abandoned ? "Partial output from a stopped process. Its repository effects still require reconciliation.\n\n" : "Partial command output:\n\n";
  return prefix + toolDisplayText(`Stdout (${frame.stdout.totalBytes} source bytes):\n${frame.stdout.text}\n\nStderr (${frame.stderr.totalBytes} source bytes):\n${frame.stderr.text}`);
}
