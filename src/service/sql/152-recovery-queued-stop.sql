-- Queued work can be stopped before first dispatch by its authenticated owner
-- command or by the operator disposition that reserved its restored job.
ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_operations_check3,
  ADD CONSTRAINT job_unstarted_cancellation_evidence CHECK(state->>'kind'<>'cancelled_unstarted' OR COALESCE(
    state->>'cancelledAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' AND (
      (state->>'reason'='owner_stop' AND cancellation_command_id IS NOT NULL AND NOT state?'inventoryDigest')
      OR (state->>'reason'='installation_restore' AND NOT state?'commandId' AND state->>'inventoryDigest' ~ '^[a-f0-9]{64}$')
    ),false));

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_queued_stop() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF OLD.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable queued cancellation' USING ERRCODE='23514';
  END IF;
  IF NEW.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state AND NOT COALESCE(
    OLD.state->>'kind'='authorized' AND OLD.origin_kind='owner_linked' AND OLD.generation IS NULL AND NEW.generation IS NULL
    AND EXISTS(SELECT 1 FROM birbcrew_ts.coding_jobs j WHERE j.owner_id=NEW.owner_id AND j.job_id=NEW.job_id AND j.state->>'desired'='stopped')
    AND (
      (NEW.state->>'reason'='owner_stop' AND EXISTS(
        SELECT 1 FROM birbcrew_ts.job_commands c WHERE c.owner_id=NEW.owner_id AND c.job_id=NEW.job_id
        AND c.command_id=(NEW.state->>'commandId')::uuid AND c.payload->>'kind'='stop' AND c.receipt->'outcome'->>'kind' IN ('admitted','applied')))
      OR (NEW.state->>'reason'='installation_restore' AND EXISTS(
        SELECT 1 FROM birbcrew_ts.recovery_reserved_jobs r WHERE r.job_id=NEW.job_id AND r.inventory_digest=NEW.state->>'inventoryDigest'))
    ),false) THEN
    RAISE EXCEPTION 'queued cancellation requires a Stop before first dispatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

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
          AND (artifact.body->'outcome')-'kind'=NEW.state-'kind')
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
