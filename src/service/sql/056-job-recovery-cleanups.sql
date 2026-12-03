CREATE TABLE birbcrew_ts.job_recovery_cleanups (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  generation bigint NOT NULL,
  worker_id uuid NOT NULL,
  record jsonb NOT NULL CHECK(octet_length(record::text)<=8192),
  PRIMARY KEY(job_id,generation),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(job_id,generation,worker_id) REFERENCES birbcrew_ts.job_executions(job_id,generation,worker_id),
  CHECK(COALESCE(record->>'ownerId'=owner_id AND record->>'jobId'=job_id::text AND record->>'generation'=generation::text
    AND record->>'workerId'=worker_id::text AND record->>'cleanupDigest' ~ '^[a-f0-9]{64}$',false))
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_recovery_cleanups
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.check_recovery_cleanup_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id
    AND e.generation=NEW.generation AND e.worker_id=NEW.worker_id AND e.state->>'kind'='released' AND e.state->'cleanup'=NEW.record) THEN
    RAISE EXCEPTION 'immutable finalized cleanup requires released execution' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_recovery_cleanup_record BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_recovery_cleanups
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_recovery_cleanup_record();

CREATE FUNCTION birbcrew_ts.protect_recovery_cleanup_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='job_executions' THEN
    IF OLD.state ? 'cleanup' AND (TG_OP='DELETE' OR NEW.state->'cleanup' IS DISTINCT FROM OLD.state->'cleanup') THEN
      RAISE EXCEPTION 'immutable cleanup preparation' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions WHERE state->'cleanup'->>'attemptsArtifactId'=OLD.artifact_id::text) THEN
      RAISE EXCEPTION 'immutable cleanup enumeration' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_cleanup_preparation BEFORE UPDATE OR DELETE ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_cleanup_preparation();
CREATE TRIGGER job_cleanup_enumeration BEFORE UPDATE OR DELETE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_cleanup_preparation();

-- The durable preparation precedes runtime quiescence. Final evidence cannot
-- authorize the release that must happen before that evidence can be finalized.
CREATE FUNCTION birbcrew_ts.recovery_cleanup_prepared(job uuid, execution_generation bigint) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e JOIN birbcrew_ts.job_artifacts a
    ON a.owner_id=e.owner_id AND a.job_id=e.job_id AND a.artifact_id::text=e.state->'cleanup'->>'attemptsArtifactId'
    WHERE e.job_id=job AND e.generation=execution_generation AND e.state->>'kind' IN ('releasing','released')
      AND e.state->'cleanup'->>'ownerId'=e.owner_id AND e.state->'cleanup'->>'jobId'=e.job_id::text
      AND e.state->'cleanup'->>'generation'=e.generation::text AND e.state->'cleanup'->>'workerId'=e.worker_id::text
      AND e.state->'cleanup'->'termination'=e.state->'termination'
      AND a.body->>'kind'='recovery_cleanup_attempts' AND a.body->>'jobId'=e.job_id::text
      AND a.body->>'generation'=e.generation::text AND a.body->>'workerId'=e.worker_id::text
      AND a.body->>'installationId'=e.state->'cleanup'->>'installationId')
$$;
