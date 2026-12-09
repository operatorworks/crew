import { githubNetworkFailure } from "./job-github-contract.ts";
import { brokerWorkerFacts, brokerWorkerResult, brokerCommitFactsMatch, brokerPublicationFactsMatch, brokerMetadataFactsMatch } from "./job-broker-facts.ts";
export { brokerWorkerFacts, brokerWorkerResult } from "./job-broker-facts.ts";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerTarget, brokerRecipeViewMode } from "./job-broker-contract.ts";
import { brokerCredentialMaterial } from "./job-broker-credential-contract.ts";
import { candidateManifest, candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { operationResult } from "./job-operation-contract.ts";
import { brokerWorkerPrograms } from "./job-broker-program-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const common = z.strictObject({ version: z.literal(1), intent: brokerIntent, programs: brokerWorkerPrograms,
  maxBytes: z.int().min(1048576).max(5 * 1024 ** 3) });
export const brokerWorkerInput = z.discriminatedUnion("kind", [
  common.extend({ kind: z.literal("recipe"), credentials: brokerCredentialMaterial }).refine(value => {
    const recipe = value.intent.prepared.recipe;
    switch (recipe.kind) {
      case "commit": return false;
      case "export_bundle": return value.credentials.kind === "none";
      case "fetch": case "push": return value.credentials.kind === recipe.plan.transport;
      case "create_draft": case "reply": case "read_issue": case "read_pull": case "read_pulls": case "read_comments":
      case "read_publication": case "publication_draft": case "publication_reply": return value.credentials.kind === "https";
      default: { const exhaustive: never = recipe; return exhaustive; }
    }
  }),
  common.extend({ kind: z.literal("candidate_commit"), credentials: z.strictObject({ kind: z.literal("none") }), manifest: candidateManifest }).refine(value => {
    const recipe = value.intent.prepared.recipe;
    return recipe.kind === "commit" && value.manifest.bytes <= value.maxBytes && value.manifest.entries.reduce((total, entry) => total + entry.bytes, 0) === value.manifest.bytes &&
      canonicalDigest(candidateReceiptFromManifest(value.manifest)) === canonicalDigest(recipe.candidate);
  }),
]);

export const brokerWorkerOutput = z.strictObject({ version: z.literal(1), target: brokerTarget, recipeDigest: digest,
  facts: brokerWorkerFacts, result: operationResult }).refine(value => canonicalDigest(value.result) === canonicalDigest(brokerWorkerResult(value.facts)));

export function brokerWorkerOutputMatches(input: z.infer<typeof brokerWorkerInput>, output: z.infer<typeof brokerWorkerOutput>) {
  const recipe = input.intent.prepared.recipe;
  if (recipe.kind === "push" && !brokerPublicationFactsMatch({facts:output.facts,plan:recipe.plan,
    base:input.intent.prepared.version === 3 ? {ref:`refs/heads/${input.intent.prepared.source.baseRef}`,commit:input.intent.prepared.source.remoteBase.sourceTree.commit} : null})) return false;
  if (input.intent.prepared.version === 2 && (output.facts.kind !== "commit" || output.facts.commitId !== input.intent.prepared.commitId || output.facts.sourceTree?.sourceId !== input.intent.operationId)) return false;
  if (recipe.kind === "commit" && (output.facts.kind !== "commit" || !brokerCommitFactsMatch({ facts: output.facts,
    plan: recipe.plan, candidate: recipe.candidate }))) return false;
  if ((recipe.kind === "create_draft" || recipe.kind === "reply" || recipe.kind === "read_publication" || recipe.kind === "publication_draft" || recipe.kind === "publication_reply") &&
      !brokerMetadataFactsMatch({ facts: output.facts, recipe })) return false;
  return canonicalDigest(output.target) === canonicalDigest(brokerTarget.strip().parse(input.intent)) && output.recipeDigest === canonicalDigest(recipe) &&
    (recipe.kind !== "fetch" || output.facts.kind !== "fetch" || (output.facts.bundle.bundleId === recipe.plan.operationId &&
      (!output.facts.jobBranch || output.facts.jobBranch.ref === `refs/heads/codex/crew-${recipe.plan.jobId}`))) &&
    (output.facts.kind === recipe.kind || (output.facts.kind === "publication_refused" && input.intent.prepared.version === 4 && output.facts.recipe === recipe.kind) ||
    (output.facts.kind === "push_refused" && recipe.kind === "push" && input.intent.prepared.version === 3) || (output.facts.kind === "read_failed" && brokerRecipeViewMode(recipe) === "read_only" && output.facts.recipe === recipe.kind));
}


export const brokerWorkerPhase=z.enum(["input","repository","candidate_import","commit","credentials","ssh_agent","fetch","push","readback","github","github_program","github_version","github_directory","result"]);
export const brokerWorkerDiagnostic=z.strictObject({event:z.literal("crew.broker.read_refused"),phase:brokerWorkerPhase,
  networkFailure:githubNetworkFailure.optional(),reason:z.enum(["github_unavailable","github_conflict","github_read_limit","invalid_read_data","ENOENT","EACCES","ENOEXEC","EPIPE","ERR_CHILD_PROCESS_STDIO_MAXBUFFER","broker_read_unproven"])});
