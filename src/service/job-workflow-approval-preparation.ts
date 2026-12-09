import type { z } from "zod";
import type { publicationPreparationInput } from "./job-publication-preparation.ts";
import { verifyGitConfiguration } from "./job-git-configuration.ts";
import { compareWorkflowConfiguration } from "./job-workflow-configuration.ts";
import { workflowScopeFor } from "./job-workflow-approval-contract.ts";

/** Analysis belongs to publication admission, outside the effects contract. */
export function publicationWorkflow(input:z.infer<typeof publicationPreparationInput>) {
  const before=verifyGitConfiguration(input.baseManifest,input.baseConfiguration),after=verifyGitConfiguration(input.targetManifest,input.targetConfiguration);
  const comparison=compareWorkflowConfiguration({parent:input.baseManifest,target:input.targetManifest,parentConfiguration:before,targetConfiguration:after});
  return {scope:workflowScopeFor({source:input.read.selection,comparison}),comparison};
}
