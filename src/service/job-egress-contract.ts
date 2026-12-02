import { z } from "zod";
import { isIP } from "node:net";

const ip = z.string().max(64).refine(value => isIP(value) !== 0);
export const egressProxyConfig = z.strictObject({
  bind: z.tuple([ip.refine(value => isIP(value) === 4), ip.refine(value => isIP(value) === 6)]),
  dns: ip,
  controls: z.array(ip).min(1).max(64),
});
export function readEgressProxyConfig(input: string | undefined) {
  if (!input || Buffer.byteLength(input) > 16384) throw new Error("Proxy configuration is required and bounded");
  try { return egressProxyConfig.parse(JSON.parse(input)); }
  catch { throw new Error("Invalid proxy configuration"); }
}
const resourceId = z.string().regex(/^[a-f0-9]{64}$/);
const lease = z.strictObject({ jobId: z.uuid(), index: z.int().min(1).max(2) });
export const egressLease = z.discriminatedUnion("phase", [
  lease.extend({ phase: z.literal("building"), networkId: resourceId.nullable(), proxyId: resourceId.nullable() }),
  lease.extend({ phase: z.literal("ready"), networkId: resourceId, proxyId: resourceId }),
  lease.extend({ phase: z.literal("revoking"), networkId: resourceId.nullable(), proxyId: resourceId.nullable() }),
]);
export const egressState = z.strictObject({ sharedNetworkId: resourceId.nullable(), leases: z.array(egressLease).max(2) }).refine(value =>
  new Set(value.leases.map(lease => lease.jobId)).size === value.leases.length && new Set(value.leases.map(lease => lease.index)).size === value.leases.length);
