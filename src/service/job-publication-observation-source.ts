import type { PoolClient } from "pg";
import { publicationToolRequests } from "@birbcrew/client/contract";
import { canonicalDigest } from "./canonical-json.ts";
import { checkoutSourceRequest } from "./job-checkout-source-contract.ts";
import { prepareCheckoutSource } from "./job-checkout-source.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { preparePublicationSource } from "./job-publication-source.ts";
import { publicationObservationSource } from "./job-publication-observation-source-contract.ts";

/** Local selection only. The credentialed observation is a separate gated
 * journal operation; missing qualification never masks invalid history. */
export async function preparePublicationObservationSource(db: PoolClient, input: unknown) {
  const key = checkoutSourceRequest.omit({ fetchOperationId: true }).parse(input);
  const { rows: [row] } = await db.query("SELECT birbcrew_ts.job_publication_observation_source($1,$2,$3) AS source",
    [key.ownerId,key.jobId,key.generation]);
  const source = publicationObservationSource.parse(row?.source);
  if (source.kind === "qualified") {
    const checked = await preparePublicationSource(db,{ ...key, commitId: source.selection.commit.producer.operationId });
    if (canonicalDigest(checked.selection) !== canonicalDigest(source.selection)) throw new OperationRefused("operation_conflict");
    return source;
  }
  const fetchOperationId = source.remoteBase.producer.operationId,
    checked = await prepareCheckoutSource(db,{ ...key, fetchOperationId }),
    saved = await new JobOperations().get(db,{ ownerId: key.ownerId, operationId: fetchOperationId }),
    request = publicationToolRequests.fetch_repository.parse(saved.input), completion = checked.read.completion,
    facts = completion.evidence.worker.facts;
  const expected = publicationObservationSource.parse({ version: 1, kind: "fetched", repository: request.repository,
    transport: request.transport, baseRef: request.branch, bindingRevision: checked.bindingRevision, authorizationDigest: checked.authorizationDigest,
    remoteBase: { producer: completion.target, completionDigest: canonicalDigest(completion), retirementDigest: checked.retirementDigest,
      sourceTree: facts.sourceTree, configuration: facts.configuration } });
  if (canonicalDigest(source) !== canonicalDigest(expected)) throw new OperationRefused("operation_conflict");
  return source;
}
