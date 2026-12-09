ALTER TABLE birbcrew_ts.job_watch_cycles ADD COLUMN recovered_result_operation_id uuid REFERENCES birbcrew_ts.job_operations(operation_id);
ALTER TABLE birbcrew_ts.job_watch_cycles ADD COLUMN recovered_at timestamptz;
ALTER TABLE birbcrew_ts.job_watch_cycles ADD CHECK((recovered_result_operation_id IS NULL)=(recovered_at IS NULL));
ALTER TABLE birbcrew_ts.job_watch_cycles ADD CHECK(recovered_at IS NULL OR (state='recovery_required' AND finished_at IS NOT NULL));
CREATE FUNCTION birbcrew_ts.guard_watch_recovered_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.recovered_result_operation_id IS NOT NULL AND
    (NEW.recovered_result_operation_id,NEW.recovered_at) IS DISTINCT FROM (OLD.recovered_result_operation_id,OLD.recovered_at) THEN
    RAISE EXCEPTION 'immutable recovered repair result' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_recovered_result BEFORE UPDATE ON birbcrew_ts.job_watch_cycles
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_recovered_result();
CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_watch_controls() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('version',2,'enabled',count(*)=9 AND COALESCE(bool_and(t.tgenabled IN ('O','A')),false))
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class r ON r.oid=t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
    WHERE n.nspname='birbcrew_ts' AND (r.relname,t.tgname) IN (
      ('job_operations','watch_operation_origin'),('job_operations','watch_operation_first_start'),
      ('job_watch_reads','watch_publication_read_binding'),('job_executions','watch_execution_guard'),
      ('job_watch_cycles','watch_owner_admission'),('job_operations','watch_owner_first_start'),
      ('job_watches','watch_owner_batch'),('job_executions','pending_watch_owner_execution'),('job_watch_cycles','watch_recovered_result'));
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.guard_watch_recovered_result() FROM PUBLIC;
