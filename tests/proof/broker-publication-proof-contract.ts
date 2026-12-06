import { z } from "zod";
import { brokerIntent, brokerTarget, brokerOrdinaryAdoption,brokerWorkspaceScope } from "../../src/service/job-broker-contract.ts";
import { brokerPublicationGrantRequest, brokerPublicationOwnerAdoption } from "../../src/service/job-publication-grant-contract.ts";
import { effectScope } from "../../src/service/job-operation-contract.ts";
import { brokerRegistryIdentity } from "../../src/service/job-broker-contract.ts";
import { workspaceClientConfiguration } from "../../src/service/job-workspace-client.ts";

const epoch=z.strictObject({installationId:z.uuid(),instanceId:z.uuid()});
export const publicationProofScenario=z.enum(["resume","stop","workflow","draft","reply","controller","cold"]);
export const publicationProofEndpoint=z.strictObject({endpoint:z.url(),token:z.string().min(1),scenario:publicationProofScenario});
export const publicationRootConfiguration=z.strictObject({mode:z.enum(["initialize","open"]),jobId:z.uuid(),directory:z.string(),
  identity:brokerRegistryIdentity,databaseUrl:z.url(),workspaces:workspaceClientConfiguration,cgroupRoot:z.string(),launcher:z.string(),node:z.string(),worker:z.string()});
export const publicationRootCommand=z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("restart")}),
  z.strictObject({kind:z.literal("inventory")}),
  z.strictObject({kind:z.literal("workspace"),scope:brokerWorkspaceScope}),
  z.strictObject({kind:z.literal("status"),target:brokerTarget}),
  z.strictObject({kind:z.literal("archive_leaf"),target:brokerTarget}),
  z.strictObject({kind:z.literal("archive_ancestor"),target:brokerTarget,fault:z.enum(["partial","lost_reply"])}),
  z.strictObject({kind:z.enum(["begin_archive_ancestor","resume_archive_ancestor"]),target:brokerTarget}),
  z.strictObject({kind:z.literal("initialize"),databaseUrl:z.url(),epoch,scope:effectScope,adoptionId:z.uuid()}),
  z.strictObject({kind:z.literal("launch"),intent:brokerIntent,outcome:z.enum(["unknown","completed"])}),
  z.strictObject({kind:z.literal("quiesce"),scope:effectScope}),
  z.strictObject({kind:z.literal("seal"),scope:effectScope}),
  z.strictObject({kind:z.literal("scope"),target:brokerTarget}),
  z.strictObject({kind:z.literal("grant"),request:brokerPublicationGrantRequest}),
  z.strictObject({kind:z.literal("adopt"),adoption:brokerPublicationOwnerAdoption}),
  z.strictObject({kind:z.literal("adopt_model"),adoption:brokerOrdinaryAdoption}),
  z.strictObject({kind:z.literal("acknowledge"),target:brokerTarget,resultDigest:z.string().regex(/^[a-f0-9]{64}$/)}),
  z.strictObject({kind:z.literal("closed"),target:brokerTarget}),
  z.strictObject({kind:z.literal("shutdown")}),
]);
export type PublicationRootCommand=z.infer<typeof publicationRootCommand>;
export type PublicationRootCall=(command:PublicationRootCommand)=>Promise<unknown>;
