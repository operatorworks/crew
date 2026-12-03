-- New completion bodies bind both original and prepared identities. Existing
-- container bodies and ACK JSON are read as-is, without a data rewrite.
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_completion_target CHECK (
  state->>'kind'<>'completed' OR NOT (state ? 'version') OR COALESCE(
    state->'version'='2'::jsonb AND prepared_digest IS NOT NULL
    AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,
      'operationId',operation_id,'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
    AND state->'evidence'->>'backend'=backend,false));
ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_result_acknowledgment;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_result_acknowledgment CHECK (runtime_result_receipt IS NULL OR COALESCE(
  octet_length(runtime_result_receipt::text)<=262144 AND state->>'kind'='completed'
  AND runtime_result_receipt->>'jobId'=job_id::text AND runtime_result_receipt->>'generation'=generation::text
  AND runtime_result_receipt->>'operationId'=operation_id::text AND runtime_result_receipt->>'attemptId'=attempt_id::text
  AND runtime_result_receipt->>'inputDigest'=input_digest AND runtime_result_receipt->>'toolKind'=kind
  AND runtime_result_receipt->>'containerName'='crew-attempt-' || attempt_id::text
  AND runtime_result_receipt->'phase'->>'kind'='retired' AND runtime_result_receipt->'phase'->>'resultDigest' ~ '^[a-f0-9]{64}$'
  AND runtime_result_receipt->'phase'->'exit'=COALESCE(state->'exit',CASE WHEN state->'evidence'->>'backend'='runtime' THEN state->'evidence'->'exit' END),false));

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_linked_result() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE artifact birbcrew_ts.job_artifacts;
BEGIN
  IF TG_OP='UPDATE' AND OLD.linked_outcome_artifact_id IS NOT NULL AND NEW.linked_outcome_artifact_id IS DISTINCT FROM OLD.linked_outcome_artifact_id THEN
    RAISE EXCEPTION 'immutable linked outcome reference' USING ERRCODE='23514';
  END IF;
  IF NEW.linked_outcome_artifact_id IS NOT NULL THEN
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND artifact_id=NEW.linked_outcome_artifact_id;
    IF NOT COALESCE(NEW.origin_kind='owner_linked' AND artifact.body->>'kind'='linked_operation_outcome'
      AND artifact.body->>'operationId'=NEW.operation_id::text AND artifact.body->>'attemptId'=NEW.attempt_id::text
      AND artifact.body->>'predecessorOperationId'=NEW.parent_operation_id::text AND artifact.body->>'consentCommandId'=NEW.owner_command_id::text
      AND artifact.body->>'scopeDigest'=NEW.scope_digest AND (
        (NEW.state->>'kind'='completed' AND artifact.body->'outcome'->>'kind'='completed'
          AND artifact.body->'outcome'=NEW.state)
        OR (NEW.state->>'kind'='cancelled_unstarted' AND artifact.body->'outcome'->>'kind'='not_dispatched'
          AND artifact.body->'outcome'->>'reason'='owner_stop' AND artifact.body->'outcome'->>'commandId'=NEW.state->>'commandId'
          AND artifact.body->'outcome'->>'cancelledAt'=NEW.state->>'cancelledAt')
        OR (NEW.state->>'kind'='uncertain' AND artifact.body->'outcome'->>'kind'='retained_unknown' AND EXISTS(
          SELECT 1 FROM birbcrew_ts.job_operations child JOIN birbcrew_ts.job_recovery_cleanups c
            ON c.owner_id=child.owner_id AND c.job_id=child.job_id AND c.record->>'cleanupDigest'=child.cleanup_digest
          JOIN birbcrew_ts.job_executions e ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation
            AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record AND e.state->>'kind'='released'
          WHERE child.owner_id=NEW.owner_id AND child.job_id=NEW.job_id AND child.parent_operation_id=NEW.operation_id
            AND child.origin_kind='owner_linked' AND c.generation>=NEW.generation
            AND artifact.body->'outcome'->>'retentionCommandId'=child.owner_command_id::text
            AND artifact.body->'outcome'->>'successorOperationId'=child.operation_id::text
            AND artifact.body->'outcome'->>'scopeArtifactId'=child.scope_artifact_id::text
            AND artifact.body->'outcome'->>'scopeDigest'=child.scope_digest AND artifact.body->'outcome'->>'cleanupDigest'=child.cleanup_digest
            AND (artifact.body->'outcome'->>'retainedAt')::timestamptz=date_trunc('milliseconds',child.created_at)))
        OR (NEW.state->>'kind'='uncertain' AND artifact.body->'outcome'->>'kind'='retained_unknown' AND EXISTS(
          SELECT 1 FROM birbcrew_ts.job_stop_proofs p WHERE p.owner_id=NEW.owner_id AND p.job_id=NEW.job_id AND p.generation=NEW.generation
            AND birbcrew_ts.repository_stopped_for_owner(p.job_id,p.generation)
            AND artifact.body->'outcome'->'stopProof'=p.record
            AND artifact.body->'outcome'->>'retentionCommandId'=p.resolution_command_id::text
            AND artifact.body->'outcome'->>'retainedAt'=p.record->>'observedAt'))),false) THEN
      RAISE EXCEPTION 'linked outcome must match the saved result or explicit owner retention' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
