ALTER TABLE birbcrew_ts.job_operations
  ADD COLUMN cancellation_command_id uuid GENERATED ALWAYS AS
    (CASE WHEN state->>'kind'='cancelled_unstarted' THEN (state->>'commandId')::uuid END) STORED,
  ADD FOREIGN KEY(owner_id,job_id,cancellation_command_id) REFERENCES birbcrew_ts.job_commands(owner_id,job_id,command_id),
  ADD CHECK(state->>'kind'<>'cancelled_unstarted' OR COALESCE(state->>'reason'='owner_stop' AND cancellation_command_id IS NOT NULL
    AND state->>'cancelledAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$',false)),
  ADD CHECK(origin_kind<>'owner_linked' OR delivered_at IS NULL OR linked_outcome_artifact_id IS NOT NULL);

CREATE FUNCTION birbcrew_ts.check_job_queued_stop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable queued cancellation' USING ERRCODE='23514';
  END IF;
  IF NEW.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_commands c JOIN birbcrew_ts.coding_jobs j ON j.owner_id=c.owner_id AND j.job_id=c.job_id
    WHERE c.owner_id=NEW.owner_id AND c.job_id=NEW.job_id AND c.command_id=(NEW.state->>'commandId')::uuid
      AND c.payload->>'kind'='stop' AND c.receipt->'outcome'->>'kind' IN ('admitted','applied') AND j.state->>'desired'='stopped'
      AND OLD.state->>'kind'='authorized' AND OLD.origin_kind='owner_linked' AND OLD.generation IS NULL AND NEW.generation IS NULL) THEN
    RAISE EXCEPTION 'queued cancellation requires the authenticated Stop before first dispatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_queued_stop BEFORE UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_queued_stop();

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
          AND artifact.body->'outcome'->>'cancelledAt'=NEW.state->>'cancelledAt')),false) THEN
      RAISE EXCEPTION 'linked outcome must match the saved result or queued cancellation' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid, authorized uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
   AND ((state->>'kind'='authorized' AND (authorized IS NULL OR operation_id<>authorized))
     OR (state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL)
     OR (origin_kind='owner_linked' AND ((state->>'kind'='completed' AND (delivered_at IS NULL OR runtime_result_receipt IS NULL))
       OR (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL)))))
$$;
