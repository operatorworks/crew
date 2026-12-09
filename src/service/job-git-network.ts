import { isAbsolute } from "node:path";
import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema as githubBranch } from "@birbcrew/client/contract";
import { gitObjectId } from "./job-git-objects.ts";
import { githubRepositoryName } from "./job-github-contract.ts";

const path = z.string().min(1).max(4096).refine(value => isAbsolute(value) && !/[\p{Cc}]/u.test(value));
const helper = path.refine(value => /^\/[A-Za-z0-9_./-]+$/.test(value));
const uuid = z.uuid().overwrite(value => value.toLowerCase());
const identity = z.strictObject({ jobId: uuid, operationId: uuid, repository: githubRepositorySchema, transport: z.enum(["https","ssh"]) });
export const gitBranchFetchRequest = identity.extend({ branch: githubBranch });
export const gitFetchPlan = gitBranchFetchRequest.extend({ expected: gitObjectId });
export const gitPushPlan = identity.extend({ expectedOld: gitObjectId.nullable(), target: gitObjectId })
  .refine(value => value.expectedOld === null || value.expectedOld.format === value.target.format);
export const gitNetworkCredentials = z.discriminatedUnion("kind",[
  z.strictObject({ kind: z.literal("https"), token: z.string().regex(/^[A-Za-z0-9_-]{20,512}$/), helper,
    certificateFile: path.nullable(), proxy: z.url().refine(value => /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(value)).nullable() }),
  z.strictObject({ kind: z.literal("ssh"), identityFile: path, knownHostsFile: path, agentSocket: path.nullable() }),
]);
export const gitPushConfiguration = z.strictObject({ credentials: gitNetworkCredentials, hooksDirectory: helper });
export const gitFetchRef = (plan: z.infer<typeof gitFetchPlan>) => `refs/crew/fetch/${plan.operationId}`;
export const gitPushRef = (plan: z.infer<typeof gitPushPlan>) => `refs/heads/codex/crew-${plan.jobId}`;
const quote = (value: string) => "'" + value.replaceAll("'","'\\''") + "'";

/** Internal recipe data only. The gated worker supplies credential options;
 * no credential, helper path, SSH option or proxy crosses the model/IPC wire. */
export function gitNetworkPolicy(plan: z.infer<typeof identity>,credentials: z.infer<typeof gitNetworkCredentials>) {
  if (plan.transport !== credentials.kind) throw new Error("git_transport_conflict");
  const name = githubRepositoryName(plan.repository), env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false", GIT_PROTOCOL_FROM_USER: "0",
  };
  const args = ["-c","credential.helper=","-c","credential.interactive=false","-c","credential.useHttpPath=true",
    "-c","http.followRedirects=false","-c","http.sslVerify=true","-c","http.version=HTTP/1.1","-c","http.extraHeader=","-c","http.extraHeader=Connection: close",
    "-c","http.cookieFile=/dev/null","-c","http.saveCookies=false",
    "-c","core.commitGraph=false","-c","core.multiPackIndex=false","-c","fetch.writeCommitGraph=false","-c","fetch.fsckObjects=true",
    "-c","transfer.fsckObjects=true","-c","fetch.unpackLimit=0","-c","transfer.unpackLimit=0","-c",`protocol.${credentials.kind}.allow=always`];
  if (credentials.kind === "https") {
    args.push("-c",`credential.helper=${credentials.helper}`,"-c","credential.username=x-access-token","-c",`http.proxy=${credentials.proxy ?? ""}`);
    if (credentials.certificateFile) args.push("-c",`http.sslCAInfo=${credentials.certificateFile}`);
    env.CREW_GIT_REPOSITORY = name; env.CREW_GIT_TOKEN = credentials.token;
    return { remote: `https://github.com/${name}.git`, args, env };
  }
  const ssh = ["/usr/bin/ssh","-F","/dev/null","-o","BatchMode=yes","-o","ClearAllForwardings=yes","-o","ForwardAgent=no","-o","PermitLocalCommand=no",
    "-o","RequestTTY=no","-o","ControlMaster=no","-o","ControlPath=none","-o","ProxyCommand=none","-o","ProxyJump=none","-o","StrictHostKeyChecking=yes",
    "-o","UpdateHostKeys=no","-o","ConnectTimeout=10","-o","ServerAliveInterval=5","-o","ServerAliveCountMax=2",
    "-o","GlobalKnownHostsFile=/dev/null","-o",`UserKnownHostsFile=${credentials.knownHostsFile}`,
    "-o","IdentitiesOnly=yes","-o",`IdentityAgent=${credentials.agentSocket ?? "none"}`,"-i",credentials.identityFile];
  env.GIT_SSH_COMMAND = ssh.map(quote).join(" "); env.GIT_SSH_VARIANT = "ssh";
  return { remote: `git@github.com:${name}.git`, args, env };
}
