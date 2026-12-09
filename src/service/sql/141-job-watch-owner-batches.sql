ALTER TABLE birbcrew_ts.job_watches ADD COLUMN owner_batch_command_id uuid;
ALTER TABLE birbcrew_ts.job_watches ADD FOREIGN KEY(owner_id,owner_batch_command_id)
  REFERENCES birbcrew_ts.job_commands(owner_id,command_id);

CREATE FUNCTION birbcrew_ts.guard_watch_owner_batch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_batch_command_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_commands command WHERE command.owner_id=NEW.owner_id AND command.job_id=NEW.job_id
      AND command.command_id=NEW.owner_batch_command_id AND command.payload->>'kind'='message'
      AND command.receipt->'outcome'->>'kind'='applied') THEN
    RAISE EXCEPTION 'watch batch requires an applied owner message' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_owner_batch BEFORE INSERT OR UPDATE OF owner_batch_command_id ON birbcrew_ts.job_watches
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_owner_batch();

CREATE FUNCTION birbcrew_ts.guard_pending_watch_owner_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.watch_cycle_id IS NULL AND NEW.owner_operation_id IS NULL AND EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watches watch WHERE watch.owner_id=NEW.owner_id AND watch.job_id=NEW.job_id
      AND watch.lifecycle='open' AND watch.owner_batch_command_id IS NOT NULL
      AND watch.binding_revision=(SELECT max(binding.revision) FROM birbcrew_ts.job_repository_bindings binding
        WHERE binding.owner_id=NEW.owner_id AND binding.job_id=NEW.job_id)) THEN
    RAISE EXCEPTION 'owner follow-up requires its bounded watch cycle' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pending_watch_owner_execution BEFORE INSERT ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_pending_watch_owner_execution();
CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_watch_controls() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('version',2,'enabled',count(*)=8 AND COALESCE(bool_and(t.tgenabled IN ('O','A')),false))
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class r ON r.oid=t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
    WHERE n.nspname='birbcrew_ts' AND (r.relname,t.tgname) IN (
      ('job_operations','watch_operation_origin'),('job_operations','watch_operation_first_start'),
      ('job_watch_reads','watch_publication_read_binding'),('job_executions','watch_execution_guard'),
      ('job_watch_cycles','watch_owner_admission'),('job_operations','watch_owner_first_start'),
      ('job_watches','watch_owner_batch'),('job_executions','pending_watch_owner_execution'));
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.guard_watch_owner_batch(),birbcrew_ts.guard_pending_watch_owner_execution() FROM PUBLIC;
