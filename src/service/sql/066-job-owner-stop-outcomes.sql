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
          AND artifact.body->'outcome'->'result'=NEW.state->'result' AND artifact.body->'outcome'->'exit'=NEW.state->'exit')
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

CREATE FUNCTION birbcrew_ts.protect_job_stop_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'immutable owner Stop proof' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_job_stop_proof BEFORE UPDATE OR DELETE ON birbcrew_ts.job_stop_proofs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_stop_proof();
