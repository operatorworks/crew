import { z } from "zod";
import { isIP } from "node:net";

const ip = z.string().max(64).refine(value => isIP(value) !== 0);
export const egressProxyConfig = z.strictObject({
  bind: z.tuple([ip.refine(value => isIP(value) === 4), ip.refine(value => isIP(value) === 6)]),
  dns: ip,
  controls: z.array(ip).min(1).max(64),
});
