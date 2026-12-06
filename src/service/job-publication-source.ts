import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { prepareCandidateSource } from "./job-candidate-source.ts";
import { prepareCommitSource } from "./job-commit-source.ts";
import { brokerArtifactRead, brokerCommittedSourceRead } from "./job-broker-artifact-contract.ts";
import { publicationSourceSelection, publicationCommit, publicationProducer, publishedPublicationSourceSelection } from "./job-publication-source-contract.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";

const request = z.strictObject({ownerId:z.string().min(1).max(256),jobId:z.uuid(),generation:z.int().positive().max(Number.MAX_SAFE_INTEGER),commitId:z.uuid()});
const hold = () => new OperationRefused("operation_conflict");
export { publicationSourceRead } from "./job-publication-read-contract.ts";
import { publicationSourceRead } from "./job-publication-read-contract.ts";

/** Select the current qualified commit and an acknowledged publication chain.
 * No timestamp, container Git state or model-supplied remote selects a parent. */
export async function preparePublicationSource(db:PoolClient,input:unknown,purpose:{kind:"reserve"}|{kind:"revalidate";operationId:string} = {kind:"reserve"}) {
  const value = request.parse(input), operations = new JobOperations();
  const current = await prepareCandidateSource(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation});
  if (current.version !== 2 || current.basis.parent.producer.operationId !== value.commitId) throw hold();
  const saved = await operations.get(db,{ownerId:value.ownerId,operationId:value.commitId});
  if (saved.prepared?.backend !== "broker" || saved.prepared.version !== 2 || saved.kind !== "commit_candidate") throw hold();
  const prepared = saved.prepared, checked = await prepareCommitSource(db,{ownerId:value.ownerId,jobId:value.jobId,generation:value.generation,
    candidateId:prepared.qualification.candidate.candidateId,reportIds:prepared.qualification.reports.map(report => report.reportId)});
  if (canonicalDigest(checked.qualification) !== canonicalDigest(prepared.qualification) || canonicalDigest(checked.parent) !== canonicalDigest(current.basis.parent)) throw hold();
  const completion = current.basis.read.completion, facts = completion.evidence.worker.facts;
  if (!facts.configuration) throw hold();
  const commit = publicationCommit.parse({...publicationProducer.strip().parse(current.basis.parent),plan:prepared.recipe.plan,qualification:checked.qualification,facts});
  const original = current.source;
  const {rows:[row]} = await db.query("SELECT birbcrew_ts.job_publication_source($1,$2,$3,$4,$5) AS source",
    [value.ownerId,value.jobId,value.generation,value.commitId,purpose.kind === "revalidate" ? purpose.operationId : null]);
  const selection = publicationSourceSelection.parse(row?.source), baseline = selection.baseline;
  if (canonicalDigest(selection.commit) !== canonicalDigest(commit)) throw hold();
  let base:z.infer<typeof brokerArtifactRead>;
  if (baseline.kind === "fetch") base = brokerArtifactRead.parse({...original.read,artifact:"source"});
  else {
    const previous = await operations.get(db,{ownerId:value.ownerId,operationId:baseline.tree.producer.operationId});
    if (previous.prepared?.backend !== "broker" || previous.prepared.version !== 2) throw hold();
    base = brokerCommittedSourceRead.parse({...current.basis.read,completion:previous.state,candidate:previous.prepared.qualification.candidate});
  }
  return publicationSourceRead.parse({selection,base,target:current.basis.read});
}

export async function preparePublishedPublicationSource(db: PoolClient, input: unknown,
  purpose: Parameters<typeof preparePublicationSource>[2] = { kind: "reserve" }) {
  const read = await preparePublicationSource(db, input, purpose);
  const published = publishedPublicationSourceSelection.safeParse(read.selection);
  if (!published.success) throw hold();
  return { ...read, selection: published.data };
}
