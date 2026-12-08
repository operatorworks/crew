ALTER TABLE birbcrew_ts.recovery_runs ADD COLUMN github_resolutions jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK(jsonb_typeof(github_resolutions)='array' AND octet_length(github_resolutions::text)<=8388608);
CREATE FUNCTION birbcrew_ts.protect_recovery_github_resolution() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF TG_OP='UPDATE' AND NEW.github_resolutions=OLD.github_resolutions THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NEW.github_resolutions='[]'::jsonb THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote resolution requires the operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF TG_OP<>'UPDATE' OR control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR jsonb_array_length(NEW.github_resolutions)<>jsonb_array_length(OLD.github_resolutions)+1
    OR NEW.github_resolutions-(jsonb_array_length(NEW.github_resolutions)-1)<>OLD.github_resolutions
    OR NEW.github_resolutions->-1->>'acceptanceKey' IS DISTINCT FROM control.accepted_restore_key THEN
    RAISE EXCEPTION 'Remote resolution requires an append on its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_github_resolution BEFORE INSERT OR UPDATE ON birbcrew_ts.recovery_runs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_resolution();

-- IDs whose remote work survives an RPO cannot be reused by a fresh device job.
CREATE TABLE birbcrew_ts.recovery_reserved_jobs (
  job_id uuid PRIMARY KEY, generation uuid NOT NULL,
  acceptance_key text NOT NULL, inventory_digest text NOT NULL CHECK(inventory_digest ~ '^[a-f0-9]{64}$')
);
CREATE FUNCTION birbcrew_ts.protect_recovery_reserved_jobs() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote job reservation requires the operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'Remote job reservations are permanent' USING ERRCODE='23514';
  END IF;
  IF control.phase<>'restored' OR NEW.generation IS DISTINCT FROM control.generation
    OR NEW.acceptance_key IS DISTINCT FROM control.accepted_restore_key THEN
    RAISE EXCEPTION 'Remote job reservation requires its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_reserved_jobs_protection BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.recovery_reserved_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_reserved_jobs();
CREATE TRIGGER recovery_reserved_jobs_truncate BEFORE TRUNCATE ON birbcrew_ts.recovery_reserved_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_recovery_reserved_jobs();
-- Capture audits require every application table to carry a write barrier. This
-- one permits only the operator's pre-activation insert, guarded above.
CREATE FUNCTION birbcrew_ts.require_reserved_job_operator() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper)
    OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='restored') THEN
    RAISE EXCEPTION 'Reservation requires held operator activation' USING ERRCODE='42501';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.recovery_reserved_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_reserved_job_operator();

CREATE FUNCTION birbcrew_ts.reject_reserved_job() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.recovery_reserved_jobs WHERE job_id=NEW.job_id)
    AND (TG_OP='INSERT' OR NEW.state->>'desired' IS DISTINCT FROM 'stopped') THEN
    RAISE EXCEPTION 'Job identity reserved by remote recovery' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_reserved_job BEFORE INSERT OR UPDATE ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.reject_reserved_job();
