import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { RootlessNetworkNamespace } from "./job-network-namespace.ts";
import { RuntimeRefused } from "./job-runtime-refusal.ts";

const identity = z.strictObject({ bridge: z.string().regex(/^cw[je][a-f0-9]{10}$/), chain: z.string().regex(/^CW[A-F0-9]{16}$/) });
export function jobFirewallIdentity(input: { installationId: string; jobId: string }) {
  const value = z.strictObject({ installationId: z.uuid(), jobId: z.uuid().or(z.literal("shared")) }).parse(input), digest = canonicalDigest(value);
  return identity.parse({ bridge: `cw${value.jobId === "shared" ? "e" : "j"}${digest.slice(0, 10)}`, chain: `CW${digest.slice(0, 16).toUpperCase()}` });
}
const hold = () => new RuntimeRefused("runtime_recovery_required");

/** Only owned bridge-to-VM INPUT rules. Docker still owns its forwarding rules.
 * A restore transaction either installs/removes the complete family rule or
 * fails. Unknown references or changed chain contents are never flushed. */
export class JobFirewall {
  private readonly namespace: RootlessNetworkNamespace;
  constructor(namespace: RootlessNetworkNamespace) { this.namespace = namespace; }
  ensure(input: unknown) { return this.change(identity.parse(input), false); }
  remove(input: unknown) { return this.change(identity.parse(input), true); }
  private async change(value: z.infer<typeof identity>, remove: boolean) {
    const { chain, bridge } = value, declaration = `-N ${chain}`, drop = `-A ${chain} -j DROP`, reference = `-A INPUT -i ${bridge} -j ${chain}`;
    for (const family of ["ipv4", "ipv6"] satisfies Array<"ipv4" | "ipv6">) {
      const read = async () => {
        const result = await this.namespace.iptables(family, ["-S"]); if (result.status !== 0) throw hold();
        const token = new RegExp(`(^|\\s)${chain}(\\s|$)`);
        const lines = result.stdout.split(/\r?\n/).filter(line => token.test(line));
        if (new Set(lines).size !== lines.length || lines.some(line => ![declaration, drop, reference].includes(line)) || (!lines.includes(declaration) && lines.length)) throw hold();
        return lines;
      };
      const before = await read();
      const commands: string[] = [];
      if (remove) {
        if (!before.length) continue;
        if (before.includes(reference)) commands.push(`-D INPUT -i ${bridge} -j ${chain}`);
        commands.push(`-F ${chain}`, `-X ${chain}`);
      } else {
        if (!before.includes(declaration)) commands.push(`:${chain} - [0:0]`);
        if (!before.includes(drop)) commands.push(drop);
        if (!before.includes(reference)) commands.push(`-I INPUT 1 -i ${bridge} -j ${chain}`);
        if (!commands.length) continue;
      }
      const applied = await this.namespace.restore(family, ["*filter", ...commands, "COMMIT", ""].join("\n"));
      if (applied.status !== 0) throw hold();
      const after = await read();
      if (remove ? after.length !== 0 : after.length !== 3 || ![declaration, drop, reference].every(line => after.includes(line))) throw hold();
    }
  }
}
