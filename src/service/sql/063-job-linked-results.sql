ALTER TABLE birbcrew_ts.job_operations ADD COLUMN linked_outcome_artifact_id uuid,
  ADD FOREIGN KEY(owner_id,job_id,linked_outcome_artifact_id) REFERENCES birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id),
  ADD CHECK(origin_kind<>'owner_linked' OR state->>'kind'<>'completed' OR delivered_at IS NULL OR linked_outcome_artifact_id IS NOT NULL);
CREATE FUNCTION birbcrew_ts.check_job_linked_result() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE artifact birbcrew_ts.job_artifacts;
BEGIN
  IF TG_OP='UPDATE' AND OLD.linked_outcome_artifact_id IS NOT NULL AND NEW.linked_outcome_artifact_id IS DISTINCT FROM OLD.linked_outcome_artifact_id THEN
    RAISE EXCEPTION 'immutable linked result reference' USING ERRCODE='23514';
  END IF;
  IF NEW.linked_outcome_artifact_id IS NOT NULL THEN
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND artifact_id=NEW.linked_outcome_artifact_id;
    IF NOT COALESCE(NEW.origin_kind='owner_linked' AND NEW.state->>'kind'='completed' AND artifact.body->>'kind'='linked_operation_outcome'
      AND artifact.body->>'operationId'=NEW.operation_id::text AND artifact.body->>'attemptId'=NEW.attempt_id::text
      AND artifact.body->>'predecessorOperationId'=NEW.parent_operation_id::text AND artifact.body->>'consentCommandId'=NEW.owner_command_id::text
      AND artifact.body->>'scopeDigest'=NEW.scope_digest AND artifact.body->'outcome'->'result'=NEW.state->'result' AND artifact.body->'outcome'->'exit'=NEW.state->'exit',false) THEN
      RAISE EXCEPTION 'linked result artifact must match the saved outcome and consent' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_linked_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_linked_result();
CREATE OR REPLACE FUNCTION birbcrew_ts.protect_recovery_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.body->>'kind' IN ('linked_operation_scope','recovery_cleanup_attempts','linked_operation_outcome') AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'immutable recovery artifact' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid, authorized uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
   AND ((state->>'kind'='authorized' AND (authorized IS NULL OR operation_id<>authorized))
     OR (state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL)
     OR (origin_kind='owner_linked' AND state->>'kind'='completed' AND (delivered_at IS NULL OR runtime_result_receipt IS NULL))))
$$;
