import type { PoolClient } from "pg";
import { z } from "zod";
import { canonicalDigest } from "./canonical-json.ts";
import { codingJson } from "./coding-json.ts";
import { physicalStartTarget } from "./job-physical-start-contract.ts";
import { JobOperations, OperationRefused } from "./job-operations.ts";
import { effectCompletion, effectRetirement, retirementMatchesCompletion } from "./job-effect-contract.ts";
import { publicationObservationContext, publicationRegistration, publicationObservationProducer, publicationObservationSourceFacts } from "./job-publication-observation-contract.ts";
import { preparePublicationObservationSource } from "./job-publication-observation-source.ts";
import { publishedPublicationSourceSelection } from "./job-publication-source-contract.ts";

const request = physicalStartTarget.pick({ ownerId: true, jobId: true, generation: true });
const refuse = () => new OperationRefused("operation_conflict");

async function acknowledgedBrokerOperation(db: PoolClient, key: z.infer<typeof request>, operationId: string) {
  const operations = new JobOperations(), saved = await operations.get(db,{ ownerId: key.ownerId, operationId });
  if (saved.jobId !== key.jobId || saved.generation === null || saved.generation > key.generation || !saved.delivered || saved.backend !== "broker" ||
      saved.prepared?.backend !== "broker" || saved.prepared.version !== 4) throw refuse();
  const completion = effectCompletion.parse(saved.state);
  if (completion.version === 3 || completion.evidence.backend !== "broker") throw refuse();
  if (completion.result.isError || canonicalDigest(completion.target) !== canonicalDigest(physicalStartTarget.strip().parse(saved))) throw refuse();
  operations.validateCompletionEvidence(saved,completion);
  const { rows: [row] } = await db.query(`SELECT effect_result_receipt AS receipt,runtime_result_receipt AS legacy,
    birbcrew_ts.job_physical_start_receipt(operation) AS start,birbcrew_ts.job_metadata_acknowledged(operation) AS acknowledged
    FROM birbcrew_ts.job_operations operation WHERE owner_id=$1 AND job_id=$2 AND operation_id=$3`,[key.ownerId,key.jobId,operationId]);
  if (!row?.receipt || row.legacy !== null || row.acknowledged !== true || canonicalDigest(row.start) !==
      canonicalDigest(completion.version === 4 ? completion.evidence.original.start : completion.evidence.start)) throw refuse();
  const acknowledgment = effectRetirement.parse(codingJson.read(row.receipt));
  if (!retirementMatchesCompletion(completion,acknowledgment)) throw refuse();
  const facts = completion.version === 4 ? completion.evidence.read.observation.facts : completion.evidence.worker?.facts;
  return { saved, completion, facts, reference: { producer: completion.target, completionDigest: canonicalDigest(completion), retirementDigest: canonicalDigest(acknowledgment) } };
}

export async function preparePublicationObservationContext(db: PoolClient, input: unknown) {
  const key = request.extend({ operationId: z.uuid() }).parse(input), scope = { ownerId: key.ownerId, jobId: key.jobId, generation: key.generation },
    source = await preparePublicationObservationSource(db,scope),
    { rows: [row] } = await db.query("SELECT birbcrew_ts.job_publication_registration($1,$2,$3,$4) AS registration",[key.ownerId,key.jobId,key.generation,key.operationId]),
    registration = publicationRegistration.nullable().parse(row?.registration);
  if (registration !== null) {
    const { saved, facts, reference } = await acknowledgedBrokerOperation(db,key,registration.producer.operationId);
    if (saved.kind !== "create_draft_pr" || saved.prepared?.backend !== "broker" || saved.prepared.version !== 4 || saved.prepared.kind !== "create_draft_pr" ||
        facts?.kind !== "publication_draft") throw refuse();
    const current = publicationObservationSourceFacts(source);
    if (saved.prepared.bindingRevision !== current.bindingRevision || saved.prepared.authorizationDigest !== current.authorizationDigest ||
        canonicalDigest(saved.prepared.source.repository) !== canonicalDigest(current.repository)) throw refuse();
    const pull = facts.pull, expected = publicationRegistration.parse({ ...reference, planDigest: canonicalDigest(saved.prepared.recipe.plan),
      identity: { id: pull.id, number: pull.number, nodeId: pull.node_id, repositoryId: saved.prepared.recipe.plan.repositoryId } });
    if (canonicalDigest(expected) !== canonicalDigest(registration)) throw refuse();
  }
  return publicationObservationContext.parse({ source, registration });
}

export async function preparePublicationWriteObservation(db: PoolClient, input: unknown) {
  const key = request.extend({ observationId: z.uuid(), operationId: z.uuid() }).parse(input),
    scope = { ownerId: key.ownerId, jobId: key.jobId, generation: key.generation },
    context = await preparePublicationObservationContext(db,{ ...scope, operationId: key.operationId });
  if (context.source.kind !== "qualified") throw refuse();
  const published = publishedPublicationSourceSelection.safeParse(context.source.selection);
  if (!published.success) throw refuse();
  const { saved, facts, reference } = await acknowledgedBrokerOperation(db,scope,key.observationId);
  if (saved.kind !== "read_publication_state" || saved.prepared?.backend !== "broker" || saved.prepared.version !== 4 || saved.prepared.kind !== "read_publication_state" ||
      facts?.kind !== "read_publication" || facts.observationId !== saved.operationId || canonicalDigest(saved.prepared.context) !== canonicalDigest(context)) throw refuse();
  const observation = publicationObservationProducer.parse({ ...reference, contextDigest: canonicalDigest(context) });
  const { rows: [frontier] } = await db.query("SELECT birbcrew_ts.job_publication_write_observation($1,$2,$3,$4,$5) AS observation",
    [key.ownerId,key.jobId,key.generation,key.observationId,key.operationId]);
  if (canonicalDigest(publicationObservationProducer.parse(frontier?.observation)) !== canonicalDigest(observation)) throw refuse();
  return { source: published.data, registration: context.registration, observation, facts: facts.observation };
}
