CREATE INDEX job_tool_result_sources ON birbcrew_ts.job_events(owner_id,job_id,(event->'payload'->>'operationId'),sequence)
  WHERE event->'payload'->>'kind'='tool' AND event->'payload'->>'phase'='result';
CREATE TABLE birbcrew_ts.job_native_results (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  operation_id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL,
  generation bigint NOT NULL,
  input_digest text NOT NULL,
  artifact_id uuid NOT NULL,
  source_state jsonb NOT NULL,
  result_digest text NOT NULL CHECK(result_digest ~ '^[a-f0-9]{64}$'),
  -- JSON text preserves exact Native bytes, including escaped U+0000. jsonb
  -- cannot represent those strings and would rewrite their serialization.
  message_json text NOT NULL CHECK(octet_length(message_json)<=4096),
  FOREIGN KEY(owner_id,job_id,operation_id,attempt_id,generation,input_digest)
    REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id,attempt_id,generation,input_digest),
  FOREIGN KEY(owner_id,job_id,episode_id) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id),
  FOREIGN KEY(owner_id,job_id,artifact_id) REFERENCES birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_native_results
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.check_job_native_result() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF TG_OP<>'INSERT' THEN
    IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'immutable Native delivery representation' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=NEW.operation_id;
  IF NOT COALESCE(operation.origin_kind='native' AND operation.state->>'kind'='completed'
      AND operation.episode_id=NEW.episode_id AND operation.state=NEW.source_state,false) OR NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_events e JOIN birbcrew_ts.job_events n ON n.job_id=e.job_id AND n.sequence=e.sequence+1
      WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id AND e.event->'payload'->>'kind'='tool'
        AND e.event->'payload'->>'phase'='result' AND e.event->'payload'->>'operationId'=NEW.operation_id::text
        AND n.event->'payload'->>'kind'='artifact' AND n.event->'payload'->>'artifactId'=NEW.artifact_id::text) THEN
    RAISE EXCEPTION 'Native delivery requires the exact completed physical result' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_native_result BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_native_results
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_native_result();

CREATE FUNCTION birbcrew_ts.protect_job_native_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='job_operations' THEN
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_native_results WHERE operation_id=OLD.operation_id AND source_state IS DISTINCT FROM NEW.state) THEN
      RAISE EXCEPTION 'immutable Native delivery source result' USING ERRCODE='23514';
    END IF;
  ELSIF NEW IS DISTINCT FROM OLD AND EXISTS(SELECT 1 FROM birbcrew_ts.job_native_results WHERE artifact_id=OLD.artifact_id) THEN
    RAISE EXCEPTION 'immutable Native delivery source artifact' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_native_source BEFORE UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_native_source();
CREATE TRIGGER job_native_artifact BEFORE UPDATE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_native_source();
