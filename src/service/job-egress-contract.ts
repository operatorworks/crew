import { z } from "zod";
import { isIP } from "node:net";
import { canonicalDigest } from "./canonical-json.ts";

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
const inventoryResource = z.strictObject({ id: resourceId, name: z.string().min(1).max(512), jobId: z.uuid().nullable(), verified: z.boolean() });
export const egressCoverage = z.strictObject({ proxies: z.array(inventoryResource.extend({ running: z.boolean(), pid: z.int().nonnegative() })).max(4096),
  networks: z.array(inventoryResource.extend({ containerIds: z.array(resourceId).max(4096) })).max(4096),
  unverifiedResources: z.array(z.strictObject({ kind: z.enum(["proxy", "network"]), id: resourceId })).max(8192) }).refine(value => {
  if (new Set(value.proxies.map(item => item.id)).size !== value.proxies.length || new Set(value.networks.map(item => item.id)).size !== value.networks.length) return false;
  const unverified = [...value.proxies.filter(item => !item.verified).map(item => ({ kind: "proxy", id: item.id })),
    ...value.networks.filter(item => !item.verified).map(item => ({ kind: "network", id: item.id }))];
  return canonicalDigest(unverified) === canonicalDigest(value.unverifiedResources);
});
