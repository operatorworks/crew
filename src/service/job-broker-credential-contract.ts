import { z } from "zod";

export const brokerGithubToken = z.string().regex(/^[A-Za-z0-9_-]{20,512}$/);
const text = (bytes: number) => z.string().min(1).refine(value => value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= bytes);
const knownHosts = text(1024 * 1024).refine(value => !/-----BEGIN .*PRIVATE KEY-----/.test(value) &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) && value.split(/\r?\n/).every(line => !line.trim() || line.trimStart().startsWith("#") ||
    /^(?:@(?:cert-authority|revoked)[ \t]+)?[^\s]+[ \t]+[A-Za-z0-9@._+-]+[ \t]+[A-Za-z0-9+/]+={0,3}(?:[ \t]+[^\r\n]*)?$/.test(line)));
export const brokerCredentialMaterial = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("https"), token: brokerGithubToken }),
  z.strictObject({ kind: z.literal("ssh"), privateKey: text(65536), knownHosts }),
]);

const path = z.string().min(2).max(4096).startsWith("/").refine(value => !/[\p{Cc}]/u.test(value));
const uid = z.int().min(1000).max(60000);
export const brokerCredentialConfiguration = z.strictObject({ credentialUid: uid,
  github: z.strictObject({ kind: z.literal("gh_hosts_file"), path, ownerUid: uid, account: z.string().regex(/^[A-Za-z0-9-]{1,100}$/) }),
  ssh: z.strictObject({ kind: z.literal("ssh_files"), identityFile: path, knownHostsFile: path, ownerUid: uid }).nullable(),
}).refine(value => value.github.ownerUid !== value.credentialUid && (!value.ssh || value.ssh.ownerUid !== value.credentialUid));
