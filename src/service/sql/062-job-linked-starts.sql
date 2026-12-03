CREATE FUNCTION birbcrew_ts.check_job_linked_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.origin_kind='owner_linked' AND OLD.generation IS NULL AND NEW.generation IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_execution_slots s
      ON s.job_id=e.job_id AND s.generation=e.generation AND s.worker_id=e.worker_id AND NOT s.termination_proven
    JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='active'
    JOIN birbcrew_ts.job_operations parent ON parent.operation_id=NEW.parent_operation_id
    WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id AND e.generation=NEW.generation AND e.state->>'kind'='active'
      AND e.owner_operation_id=NEW.operation_id AND NEW.linked_permission IS NOT NULL AND parent.linked_successor_id=NEW.operation_id) THEN
    RAISE EXCEPTION 'first start requires the named active execution and saved permission' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_linked_start BEFORE UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_linked_start();

CREATE FUNCTION birbcrew_ts.check_job_model_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_executions WHERE job_id=NEW.job_id AND generation=NEW.generation AND owner_operation_id IS NOT NULL) THEN
    RAISE EXCEPTION 'owner effect execution cannot run inference' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_model_execution BEFORE INSERT OR UPDATE ON birbcrew_ts.job_model_segments
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_model_execution();
