import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";

const resourceId = z.string().regex(/^[a-f0-9]{64}$/);
const inventoryResource = z.strictObject({ id: resourceId, name: z.string().min(1).max(512), jobId: z.uuid().nullable(), verified: z.boolean() });
export const egressCoverage = z.strictObject({ proxies: z.array(inventoryResource.extend({ running: z.boolean(), pid: z.int().nonnegative() })).max(4096),
  networks: z.array(inventoryResource.extend({ containerIds: z.array(resourceId).max(4096) })).max(4096),
  unverifiedResources: z.array(z.strictObject({ kind: z.enum(["proxy", "network"]), id: resourceId })).max(8192) }).refine(value => {
  if (new Set(value.proxies.map(item => item.id)).size !== value.proxies.length || new Set(value.networks.map(item => item.id)).size !== value.networks.length) return false;
  const unverified = [...value.proxies.filter(item => !item.verified).map(item => ({ kind: "proxy", id: item.id })),
    ...value.networks.filter(item => !item.verified).map(item => ({ kind: "network", id: item.id }))];
  return canonicalDigest(unverified) === canonicalDigest(value.unverifiedResources);
});
