import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { brokerSshReceiver } from "../broker-ssh-guest.mts";
import { brokerFetchSeed } from "../broker-fetch-seed.mts";
import { z } from "zod";
import { gitObjectId } from "../../../src/service/job-git-objects.ts";

/** Only the disposable CI VM redirects the synthetic credential UID's Git
 * connection. The production SSH recipe and host-key verification stay real. */
export async function ownedCheckoutReceiver(input: { ownerUid: number; output: string }) {
  assert.equal(process.getuid?.(), 0); assert.equal(process.env.CREW_EPHEMERAL_ROOTLESS_PROBE, "1");
  assert.equal(process.env.GITHUB_ACTIONS, "true"); assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  assert.equal(process.env.ImageOS, "ubuntu24");
  const chain = "CREW_OWNED_CHECKOUT_SSH", iptables = (args: string[]) => execFileSync("/usr/sbin/iptables",
    ["--wait", "5", "-t", "nat", ...args], { env: {}, encoding: "utf8", timeout: 10000 });
  const exists = (args: string[]) => {
    try { iptables(args); return true; }
    catch (error) { if (error instanceof Error && "status" in error && error.status === 1) return false; throw error; }
  };
  assert.equal(exists(["-S", chain]), false);
  await mkdir("/var/lib/crew-broker-scope-proof", { mode: 0o755 });
  const receiver = await brokerSshReceiver({ ownerUid: input.ownerUid, port: 4222, publicationWitness: true });
  const jump = ["OUTPUT", "-m", "owner", "--uid-owner", "2000", "-d", "127.0.0.1/32", "-p", "tcp", "--dport", "22", "-j", chain];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try { await receiver.close(); }
    finally {
      if (exists(["-S", chain])) {
        if (exists(["-C", ...jump])) iptables(["-D", ...jump]);
        assert.equal(exists(["-C", ...jump]), false);
        iptables(["-F", chain]); iptables(["-X", chain]);
      }
      assert.equal(exists(["-S", chain]), false);
    }
    await writeFile(join(input.output, "checkout-ssh-cleanup.json"), JSON.stringify({ ownedReceiverReaped: true, credentialUidOnlyRedirectRemoved: true,
      authenticatedConnections: receiver.authenticated() }));
  })();
  try {
    const seed = await brokerFetchSeed(); await receiver.seed(seed.commit.format, seed.bundle, seed.commit);
    iptables(["-N", chain]);
    iptables(["-A", chain, "-p", "tcp", "-j", "REDIRECT", "--to-ports", "4222"]);
    iptables(["-A", ...jump]);
    await writeFile(join(input.output, "checkout-ssh-route.txt"), iptables(["-S", "OUTPUT"]).split("\n").filter(line => line.includes(chain)).join("\n") + "\n" + iptables(["-S", chain]));
    return { close, credentialSource: receiver.credentialSource, commit: seed.commit,
      branch: (ref:string) => receiver.branch(ref),
      armPushBarrier: () => receiver.armPushBarrier(), receivePackInvocations: () => receiver.receivePackInvocations(),
      async verifyPublished(proposed:unknown) {
        const value=z.strictObject({jobId:z.uuid(),target:gitObjectId}).parse(proposed),ref=`refs/heads/codex/crew-${value.jobId}`;
        assert.equal(await receiver.branch(ref),value.target.hex);
        const receivePackInvocations = await receiver.receivePackInvocations();
        assert.equal(receivePackInvocations, 1, "Recovery must never repeat receive-pack, including no-op pushes");
        const witness={actualBareRepositoryReadback:true,jobId:value.jobId,ref,target:value.target,receivePackInvocations};
        await writeFile(join(input.output,"checkout-push-readback.json"),JSON.stringify(witness));
        return witness;
      } };
  } catch (error) { await close(); throw error; }
}
