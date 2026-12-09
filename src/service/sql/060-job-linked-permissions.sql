ALTER TABLE birbcrew_ts.job_operations
  ADD COLUMN linked_permission jsonb,
  ADD COLUMN linked_successor_id uuid,
  ADD FOREIGN KEY(owner_id,job_id,linked_successor_id) REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id),
  ADD CHECK(linked_permission IS NULL OR (origin_kind='owner_linked' AND octet_length(linked_permission::text)<=8192)),
  ADD CHECK(linked_successor_id IS NULL OR (state->>'kind'='uncertain' AND delivered_at IS NOT NULL));

CREATE FUNCTION birbcrew_ts.check_job_linked_permission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent birbcrew_ts.job_operations; child birbcrew_ts.job_operations; artifact birbcrew_ts.job_artifacts;
BEGIN
  IF TG_OP='UPDATE' AND ((OLD.linked_permission IS NOT NULL AND NEW.linked_permission IS DISTINCT FROM OLD.linked_permission)
    OR (OLD.linked_successor_id IS NOT NULL AND NEW.linked_successor_id IS DISTINCT FROM OLD.linked_successor_id)) THEN
    RAISE EXCEPTION 'immutable linked runtime permission' USING ERRCODE='23514';
  END IF;
  IF NEW.linked_permission IS NOT NULL AND (TG_OP='INSERT' OR NEW.linked_permission IS DISTINCT FROM OLD.linked_permission) THEN
    SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE operation_id=NEW.parent_operation_id;
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE artifact_id=NEW.scope_artifact_id;
    IF NOT COALESCE(NEW.origin_kind='owner_linked' AND NEW.state->>'kind'='authorized' AND NEW.generation IS NULL
      AND parent.state->>'kind'='uncertain' AND parent.delivered_at IS NOT NULL
      AND NEW.linked_permission->'scope'=artifact.body->'physicalScope'
      AND NEW.linked_permission=jsonb_build_object('scope',NEW.linked_permission->'scope','permission',NEW.linked_permission->'permission')
      AND NEW.linked_permission->'permission'=jsonb_build_object('jobId',NEW.job_id,'generation',parent.generation,
        'operationId',parent.operation_id,'attemptId',parent.attempt_id,'commandId',NEW.owner_command_id,
        'newOperationId',NEW.operation_id,'newAttemptId',NEW.attempt_id,'inputDigest',NEW.input_digest,
        'terminationDigest',artifact.body->'physicalScope'->>'terminationDigest')
      AND EXISTS(SELECT 1 FROM birbcrew_ts.job_recovery_cleanups c JOIN birbcrew_ts.job_executions e
        ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record
        WHERE c.owner_id=NEW.owner_id AND c.job_id=NEW.job_id AND c.record->>'cleanupDigest'=NEW.cleanup_digest
          AND e.state->>'kind'='released' AND c.generation>=parent.generation),false) THEN
      RAISE EXCEPTION 'linked permission requires exact private readback and released cleanup' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.linked_successor_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.linked_successor_id IS DISTINCT FROM OLD.linked_successor_id) THEN
    SELECT * INTO child FROM birbcrew_ts.job_operations WHERE operation_id=NEW.linked_successor_id;
    IF NOT COALESCE(NEW.state->>'kind'='uncertain' AND NEW.delivered_at IS NOT NULL
      AND child.parent_operation_id=NEW.operation_id AND child.owner_id=NEW.owner_id AND child.job_id=NEW.job_id
      AND child.linked_permission IS NOT NULL AND child.state->>'kind'='authorized',false) THEN
      RAISE EXCEPTION 'holding exemption requires the named saved private permission' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_linked_permission BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_linked_permission();

DROP INDEX birbcrew_ts.job_one_unsettled_operation;
CREATE UNIQUE INDEX job_one_unsettled_operation ON birbcrew_ts.job_operations(job_id)
  WHERE state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL;
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_holding_operation(job uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
    AND (state->>'kind'='authorized' OR (state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL)))
$$;
