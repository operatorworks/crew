-- Maintenance stops new work while existing work can still settle honestly.
-- The recovery freeze remains the later, stronger barrier against every writer.
CREATE TABLE birbcrew_ts.installation_maintenance_identities (
  hold_id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK(purpose IN ('backup','rollback'))
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.installation_maintenance_identities
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TABLE birbcrew_ts.installation_maintenance (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  phase text NOT NULL DEFAULT 'open' CHECK(phase IN ('open','held')),
  hold_id uuid REFERENCES birbcrew_ts.installation_maintenance_identities(hold_id),
  purpose text CHECK(purpose IN ('backup','rollback')),
  held_at timestamptz,
  released_at timestamptz,
  CHECK((hold_id IS NULL)=(purpose IS NULL)),
  CHECK((hold_id IS NULL)=(held_at IS NULL)),
  CHECK(phase<>'held' OR (hold_id IS NOT NULL AND released_at IS NULL))
);
INSERT INTO birbcrew_ts.installation_maintenance(singleton) VALUES(true);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.installation_maintenance
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.require_maintenance_admission() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  -- Held only for this admission transaction, never for a running process's
  -- lifetime. Beginning a hold waits for these admissions to commit first.
  PERFORM 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='open' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Installation maintenance holds new admission' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER maintenance_execution_admission BEFORE INSERT ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_job_admission BEFORE INSERT ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_model_reservation BEFORE INSERT ON birbcrew_ts.job_model_segments
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_model_start BEFORE UPDATE OF state ON birbcrew_ts.job_model_segments
  FOR EACH ROW WHEN (NEW.state->>'kind'='started' AND OLD.state->>'kind' IS DISTINCT FROM NEW.state->>'kind')
  EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_physical_start BEFORE UPDATE OF physical_start_nonce ON birbcrew_ts.job_operations
  FOR EACH ROW WHEN (NEW.physical_start_nonce IS NOT NULL AND OLD.physical_start_nonce IS NULL)
  EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_watch_reservation BEFORE INSERT ON birbcrew_ts.job_watch_reads
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
CREATE TRIGGER maintenance_watch_start BEFORE INSERT ON birbcrew_ts.job_watch_read_claims
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission();
