import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerIntent, brokerTarget, brokerRecipeViewMode } from "./job-broker-contract.ts";
import { brokerCredentialMaterial } from "./job-broker-credential-contract.ts";
import { candidateManifest, candidateReceiptFromManifest } from "./job-candidate-contract.ts";
import { gitObjectId } from "./job-git-objects.ts";
import { gitBundleReceipt } from "./job-git-bundle-contract.ts";
import { githubPrincipal, githubRepositoryFacts, githubIssue, githubPull, githubConversationComment } from "./job-github-contract.ts";
import { operationResult } from "./job-operation-contract.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const program = z.string().max(4096).regex(/^\/[A-Za-z0-9_./-]+$/);
export const brokerWorkerPrograms = z.strictObject({ credentialHelper: program, hooksDirectory: program });
const common = z.strictObject({ version: z.literal(1), intent: brokerIntent, programs: brokerWorkerPrograms,
  maxBytes: z.int().min(1048576).max(5 * 1024 ** 3) });
export const brokerWorkerInput = z.discriminatedUnion("kind", [
  common.extend({ kind: z.literal("recipe"), credentials: brokerCredentialMaterial }).refine(value => {
    const recipe = value.intent.prepared.recipe;
    switch (recipe.kind) {
      case "commit": return false;
      case "export_bundle": return value.credentials.kind === "none";
      case "fetch": case "push": return value.credentials.kind === recipe.plan.transport;
      case "create_draft": case "reply": case "read_issue": case "read_pull": case "read_pulls": case "read_comments": return value.credentials.kind === "https";
      default: { const exhaustive: never = recipe; return exhaustive; }
    }
  }),
  common.extend({ kind: z.literal("candidate_commit"), credentials: z.strictObject({ kind: z.literal("none") }), manifest: candidateManifest }).refine(value => {
    const recipe = value.intent.prepared.recipe;
    return recipe.kind === "commit" && value.manifest.bytes <= value.maxBytes && value.manifest.entries.reduce((total, entry) => total + entry.bytes, 0) === value.manifest.bytes &&
      canonicalDigest(candidateReceiptFromManifest(value.manifest)) === canonicalDigest(recipe.candidate);
  }),
]);

const github = { principal: githubPrincipal, repository: githubRepositoryFacts };
const reference = z.string().min(1).max(512);
export const brokerWorkerFacts = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fetch"), commit: gitObjectId, ref: reference, bundle: gitBundleReceipt }),
  z.strictObject({ kind: z.literal("commit"), commit: gitObjectId, tree: gitObjectId, parent: gitObjectId.nullable(), metadataDigest: digest, manifestDigest: digest }),
  z.strictObject({ kind: z.literal("export_bundle"), bundle: gitBundleReceipt }),
  z.strictObject({ kind: z.literal("push"), target: gitObjectId, ref: reference, readback: z.strictObject({ kind: z.literal("verified"), target: gitObjectId, ref: reference }) }),
  z.strictObject({ kind: z.literal("create_draft"), pull: githubPull }),
  z.strictObject({ kind: z.literal("reply"), comment: githubConversationComment }),
  z.strictObject({ kind: z.literal("read_issue"), ...github, issue: githubIssue }),
  z.strictObject({ kind: z.literal("read_pull"), ...github, pull: githubPull }),
  z.strictObject({ kind: z.literal("read_pulls"), ...github, pulls: z.array(githubPull).max(6400) }),
  z.strictObject({ kind: z.literal("read_comments"), ...github, pull: githubPull, comments: z.array(githubConversationComment).max(6400) }),
  z.strictObject({ kind: z.literal("read_failed"), recipe: z.enum(["read_issue", "read_pull", "read_pulls", "read_comments"]), code: z.literal("broker_read_failed") }),
]).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 4 * 1024 ** 2);

export function brokerWorkerResult(facts: z.infer<typeof brokerWorkerFacts>) {
  const text = JSON.stringify(facts), bytes = Buffer.from(text);
  return operationResult.parse({ text: bytes.length <= 32768 ? text : bytes.subarray(0, 32400).toString("utf8") + "\n[Truncated; full facts are retained in the private broker receipt.]",
    isError: facts.kind === "read_failed" });
}
export const brokerWorkerOutput = z.strictObject({ version: z.literal(1), target: brokerTarget, recipeDigest: digest,
  facts: brokerWorkerFacts, result: operationResult }).refine(value => canonicalDigest(value.result) === canonicalDigest(brokerWorkerResult(value.facts)));

export function brokerWorkerOutputMatches(input: z.infer<typeof brokerWorkerInput>, output: z.infer<typeof brokerWorkerOutput>) {
  const recipe = input.intent.prepared.recipe;
  return canonicalDigest(output.target) === canonicalDigest(brokerTarget.strip().parse(input.intent)) && output.recipeDigest === canonicalDigest(recipe) &&
    (output.facts.kind === recipe.kind || (output.facts.kind === "read_failed" && brokerRecipeViewMode(recipe) === "read_only" && output.facts.recipe === recipe.kind));
}
