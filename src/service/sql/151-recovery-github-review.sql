-- Explicit operator review of quarantined post-backup GitHub observations and
-- durable per-job quarantine holds applied atomically on restore activation.
ALTER TABLE birbcrew_ts.recovery_runs ADD COLUMN github_reviews jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK(jsonb_typeof(github_reviews)='array' AND octet_length(github_reviews::text)<=8388608);

CREATE FUNCTION birbcrew_ts.protect_recovery_github_review() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF TG_OP='UPDATE' AND NEW.github_reviews=OLD.github_reviews THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NEW.github_reviews='[]'::jsonb THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote recovery review requires the operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF TG_OP<>'UPDATE' OR control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR jsonb_array_length(NEW.github_reviews)<>jsonb_array_length(OLD.github_reviews)+1
    OR NEW.github_reviews-(jsonb_array_length(NEW.github_reviews)-1)<>OLD.github_reviews
    OR NEW.github_reviews->-1->>'acceptanceKey' IS DISTINCT FROM control.accepted_restore_key THEN
    RAISE EXCEPTION 'Remote recovery review requires an append on its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_github_review BEFORE INSERT OR UPDATE ON birbcrew_ts.recovery_runs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_review();

CREATE TABLE birbcrew_ts.job_restore_quarantines (
  quarantine_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  acceptance_key text NOT NULL CHECK(octet_length(acceptance_key) BETWEEN 1 AND 100),
  inventory_digest text NOT NULL CHECK(inventory_digest ~ '^[a-f0-9]{64}$'),
  review_digest text NOT NULL CHECK(review_digest ~ '^[a-f0-9]{64}$'),
  issues jsonb NOT NULL CHECK(jsonb_typeof(issues)='array' AND jsonb_array_length(issues) BETWEEN 1 AND 12800 AND octet_length(issues::text)<=8388608),
  prior_execution jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  resolution_command_id uuid,
  superseded_at timestamptz,
  superseded_by_acceptance_key text CHECK(superseded_by_acceptance_key IS NULL OR octet_length(superseded_by_acceptance_key) BETWEEN 1 AND 100),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(owner_id,resolution_command_id) REFERENCES birbcrew_ts.job_commands(owner_id,command_id),
  CHECK((resolved_at IS NULL)=(resolution_command_id IS NULL)),
  CHECK((superseded_at IS NULL)=(superseded_by_acceptance_key IS NULL)),
  CHECK(NOT (resolved_at IS NOT NULL AND superseded_at IS NOT NULL))
);
CREATE UNIQUE INDEX job_restore_quarantines_active ON birbcrew_ts.job_restore_quarantines(job_id)
  WHERE resolved_at IS NULL AND superseded_at IS NULL;

CREATE FUNCTION birbcrew_ts.job_restore_quarantined(target_job_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_restore_quarantines
    WHERE job_id=target_job_id AND resolved_at IS NULL AND superseded_at IS NULL
  );
$$;

CREATE FUNCTION birbcrew_ts.guard_job_restore_quarantine() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Restore quarantine history is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.resolved_at IS NOT NULL OR NEW.resolution_command_id IS NOT NULL
      OR NEW.superseded_at IS NOT NULL OR NEW.superseded_by_acceptance_key IS NOT NULL THEN
      RAISE EXCEPTION 'Restore quarantine cannot start resolved or superseded' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.quarantine_id,NEW.owner_id,NEW.job_id,NEW.acceptance_key,NEW.inventory_digest,NEW.review_digest,NEW.issues,NEW.prior_execution,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.quarantine_id,OLD.owner_id,OLD.job_id,OLD.acceptance_key,OLD.inventory_digest,OLD.review_digest,OLD.issues,OLD.prior_execution,OLD.created_at)
    OR ((OLD.resolved_at IS NOT NULL OR OLD.superseded_at IS NOT NULL)
      AND ROW(NEW.resolved_at,NEW.resolution_command_id,NEW.superseded_at,NEW.superseded_by_acceptance_key)
        IS DISTINCT FROM ROW(OLD.resolved_at,OLD.resolution_command_id,OLD.superseded_at,OLD.superseded_by_acceptance_key)) THEN
    RAISE EXCEPTION 'Restore quarantine evidence is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_restore_quarantine_guard BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_restore_quarantines
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_restore_quarantine();
CREATE FUNCTION birbcrew_ts.refuse_job_restore_quarantine_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Restore quarantine history cannot be truncated' USING ERRCODE='23514'; END $$;
CREATE TRIGGER job_restore_quarantine_no_truncate BEFORE TRUNCATE ON birbcrew_ts.job_restore_quarantines
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.refuse_job_restore_quarantine_truncate();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_restore_quarantines
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
