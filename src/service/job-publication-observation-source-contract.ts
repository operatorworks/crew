import { z } from "zod";
import { githubRepositorySchema, githubBranchSchema } from "@birbcrew/client/contract";
import { publicationSourceSelection, publicationTree } from "./job-publication-source-contract.ts";

export const publicationObservationSource = z.discriminatedUnion("kind", [
  z.strictObject({ version: z.literal(1), kind: z.literal("fetched"), repository: githubRepositorySchema,
    transport: z.enum(["ssh","https"]), baseRef: githubBranchSchema,
    bindingRevision: publicationSourceSelection.shape.bindingRevision, authorizationDigest: publicationSourceSelection.shape.authorizationDigest,
    remoteBase: publicationTree }),
  z.strictObject({ version: z.literal(1), kind: z.literal("qualified"), selection: publicationSourceSelection }),
]);
