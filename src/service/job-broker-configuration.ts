import { restoredHistorySelector } from "./job-restored-history-contract.ts";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerDispatchConfiguration } from "./job-broker-program-contract.ts";
import { brokerCredentialConfiguration } from "./job-broker-credential-contract.ts";
import { workspaceClientConfiguration } from "./job-workspace-client.ts";
import { brokerResourcePolicy } from "./job-broker-launch-contract.ts";
import { brokerRegistryIdentity } from "./job-broker-contract.ts";

const path = z.string().min(2).max(4096).startsWith("/").refine(value => !/[\p{Cc}]/u.test(value));
const database = z.url().refine(value => {
  const url = new URL(value); return ["postgres:", "postgresql:"].includes(url.protocol) && !!url.hostname && !!url.username && !!url.password && url.pathname.length > 1;
});
export const jobBrokerConfiguration = brokerRegistryIdentity.pick({ installationId: true, instanceId: true }).extend({ version: z.literal(1), directory: path,
  history: restoredHistorySelector.optional(),
  clientUids:z.array(z.int().min(1000).max(65535)).max(16).default([]),
  databaseUrl: database, executionUid: z.int().min(1000).max(60000), workspaces: workspaceClientConfiguration,
  credentials: brokerCredentialConfiguration, dispatch: brokerDispatchConfiguration,
  api: z.strictObject({ socket: path, clientGid: z.int().min(1000).max(60000) }) }).refine(value =>
    value.credentials.credentialUid === value.dispatch.credentialUid && value.executionUid !== value.dispatch.credentialUid &&
    value.api.clientGid !== value.dispatch.credentialGid && value.api.clientGid !== value.workspaces.executionGid &&
    value.api.socket !== value.directory && !value.api.socket.startsWith(value.directory.replace(/\/$/, "") + "/") &&
    !value.api.socket.startsWith(value.workspaces.poolPath.replace(/\/$/, "") + "/"));

export function jobBrokerPolicyDigest(config: z.infer<typeof jobBrokerConfiguration>) {
  const url = new URL(config.databaseUrl);
  return canonicalDigest({ version: config.version, dispatch: config.dispatch, credentials: config.credentials, workspaces: config.workspaces,
    executionUid: config.executionUid, api: config.api, resourcePolicy: brokerResourcePolicy,
    database: { protocol: url.protocol, host: url.hostname, port: url.port || "5432", database: url.pathname, user: url.username } });
}
