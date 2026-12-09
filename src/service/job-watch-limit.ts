import { z } from "zod";

export const watchModelRefusal=z.strictObject({cycleId:z.uuid(),reason:z.enum(["token_limit","timed_out","cancelled"])});
export class WatchModelRefused extends Error {
  readonly refusal:z.infer<typeof watchModelRefusal>;
  constructor(input:unknown){super("Automatic repair cannot send another model request");this.name="WatchModelRefused";this.refusal=watchModelRefusal.parse(input);}
}
