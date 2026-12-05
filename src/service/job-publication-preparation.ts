import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { publicationSourceRead } from "./job-publication-read-contract.ts";
import { gitSourceTree, gitSourceTreeReceiptFor } from "./job-git-source-tree.ts";
import { gitConfiguration, gitConfigurationReceiptFor } from "./job-git-configuration.ts";

/** These bounded bytes are read outside SQL. They are never accepted from a
 * Native tool request, nor substituted for the locked journal selection. */
export const publicationPreparationInput = z.strictObject({kind:z.literal("push_commit"),read:publicationSourceRead,
  baseManifest:gitSourceTree,targetManifest:gitSourceTree,baseConfiguration:gitConfiguration,targetConfiguration:gitConfiguration,
}).refine(value => {
  const source = value.read.selection, base = source.baseline.tree, target = source.commit.facts;
  return canonicalDigest(gitSourceTreeReceiptFor({sourceId:base.sourceTree.sourceId,source:value.baseManifest})) === canonicalDigest(base.sourceTree) &&
    canonicalDigest(gitSourceTreeReceiptFor({sourceId:target.sourceTree.sourceId,source:value.targetManifest})) === canonicalDigest(target.sourceTree) &&
    canonicalDigest(gitConfigurationReceiptFor({sourceId:base.sourceTree.sourceId,configuration:value.baseConfiguration})) === canonicalDigest(base.configuration) &&
    canonicalDigest(gitConfigurationReceiptFor({sourceId:target.sourceTree.sourceId,configuration:value.targetConfiguration})) === canonicalDigest(target.configuration);
});
