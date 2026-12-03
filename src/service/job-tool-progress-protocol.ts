import { z } from "zod";

const capturedOutput = z.strictObject({ text: z.string().refine(text => text.isWellFormed() && Buffer.byteLength(text) <= 32768),
  totalBytes: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER), truncated: z.boolean() });
// Repository output is display data. This frame cannot carry runtime identities,
// exit evidence, delivery acknowledgements, or a new execution decision.
export const commandProgressFrame = z.strictObject({ version: z.literal(1), kind: z.literal("command_progress"),
  stdout: capturedOutput, stderr: capturedOutput }).refine(frame => Number.isSafeInteger(frame.stdout.totalBytes + frame.stderr.totalBytes) &&
    Buffer.byteLength(JSON.stringify(frame)) <= 32768);

export function dockerLogText(bytes: Buffer, stream: 1 | 2, maximumBytes: number) {
  const chunks: Buffer[] = []; let offset = 0, total = 0;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length || bytes[offset] !== stream || bytes.subarray(offset + 1, offset + 4).some(byte => byte !== 0)) throw new Error("Invalid Docker log frame");
    const length = bytes.readUInt32BE(offset + 4); offset += 8;
    if (offset + length > bytes.length || (total += length) > maximumBytes) throw new Error("Docker log exceeds its bound");
    chunks.push(bytes.subarray(offset, offset + length)); offset += length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export function lastCommandProgress(text: string) {
  if (Buffer.byteLength(text) > 1_048_576) return null;
  const lines = text.split("\n");
  // A concurrent write may end in a partial line; it is never a full report.
  for (let index = lines.length - 2; index >= 0; index--) {
    const line = lines[index]; if (Buffer.byteLength(line) > 32768) continue;
    try {
      const frame = commandProgressFrame.safeParse(JSON.parse(line));
      if (frame.success) return frame.data;
    } catch { /* Malformed repository text conveys no observation. */ }
  }
  return null;
}
