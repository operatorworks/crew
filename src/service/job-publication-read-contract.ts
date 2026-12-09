import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { brokerArtifactRead, brokerCommittedSourceRead } from "./job-broker-artifact-contract.ts";
import { publicationSourceSelection } from "./job-publication-source-contract.ts";

export const publicationSourceRead = z.strictObject({selection:publicationSourceSelection,base:brokerArtifactRead,target:brokerCommittedSourceRead})
  .refine(value => {
    const {selection,base,target} = value, targetFacts = target.completion.evidence.worker.facts, baseFacts = base.completion.evidence.worker?.facts;
    return base.artifact === "source" && baseFacts && (baseFacts.kind === "fetch" || baseFacts.kind === "commit") &&
      !!baseFacts.sourceTree && !!baseFacts.configuration && !!targetFacts.configuration &&
      canonicalDigest(base.scope) === canonicalDigest(target.scope) && canonicalDigest(base.expectedIdentity) === canonicalDigest(target.expectedIdentity) &&
      canonicalDigest(targetFacts) === canonicalDigest(selection.commit.facts) &&
      canonicalDigest(target.completion.target) === canonicalDigest(selection.commit.producer) &&
      canonicalDigest(target.completion) === selection.commit.completionDigest &&
      canonicalDigest(base.completion.target) === canonicalDigest(selection.baseline.tree.producer) &&
      canonicalDigest(base.completion) === selection.baseline.tree.completionDigest &&
      canonicalDigest(baseFacts.sourceTree) === canonicalDigest(selection.baseline.tree.sourceTree) &&
      canonicalDigest(baseFacts.configuration) === canonicalDigest(selection.baseline.tree.configuration);
  });
