ALTER TABLE birbcrew_ts.job_executions ADD COLUMN owner_operation_id uuid,
  ADD FOREIGN KEY(owner_id,job_id,owner_operation_id) REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id);
CREATE FUNCTION birbcrew_ts.check_job_execution_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.owner_operation_id IS DISTINCT FROM OLD.owner_operation_id THEN
    RAISE EXCEPTION 'immutable execution origin' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND NEW.owner_operation_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_operations child JOIN birbcrew_ts.job_operations parent ON parent.operation_id=child.parent_operation_id
    WHERE child.owner_id=NEW.owner_id AND child.job_id=NEW.job_id AND child.operation_id=NEW.owner_operation_id
      AND child.origin_kind='owner_linked' AND child.state->>'kind'='authorized' AND child.generation IS NULL
      AND child.linked_permission IS NOT NULL AND parent.linked_successor_id=child.operation_id AND NEW.generation>parent.generation) THEN
    RAISE EXCEPTION 'execution requires the exact qualified owner operation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_execution_origin BEFORE INSERT OR UPDATE ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_execution_origin();

CREATE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid, authorized uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
   AND ((state->>'kind'='authorized' AND (authorized IS NULL OR operation_id<>authorized))
     OR (state->>'kind' IN ('reserved','dispatched','uncertain') AND linked_successor_id IS NULL)))
$$;
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_holding_operation(job uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT birbcrew_ts.job_has_other_holding_operation(job,NULL)
$$;
