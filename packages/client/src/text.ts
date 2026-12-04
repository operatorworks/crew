import { z } from "zod";

export const utf8Text = (bytes: number) => z.string().max(bytes).regex(/^[^\u0000]*$/u).refine(text =>
  text.isWellFormed() && new TextEncoder().encode(text).length <= bytes,
  { message: `Expected at most ${bytes} UTF-8 bytes` }).meta({ "x-maxUtf8Bytes": bytes });
