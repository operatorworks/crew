ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT owned_tool_attempt
  UNIQUE(owner_id,job_id,operation_id,attempt_id,generation,input_digest);
CREATE TABLE birbcrew_ts.job_tool_streams (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  operation_id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL,
  generation bigint NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  input_digest text NOT NULL CHECK(input_digest ~ '^[a-f0-9]{64}$'),
  phase text NOT NULL CHECK(phase IN ('active','abandoned')),
  progress jsonb NOT NULL CHECK(octet_length(progress::text)<=65536 AND COALESCE(
    progress->>'kind'='command_progress' AND progress->'version'='1'::jsonb AND
    jsonb_typeof(progress->'stdout'->'totalBytes')='number' AND jsonb_typeof(progress->'stderr'->'totalBytes')='number' AND
    (progress->'stdout'->>'totalBytes')::numeric BETWEEN 0 AND 9007199254740991 AND
    (progress->'stderr'->>'totalBytes')::numeric BETWEEN 0 AND 9007199254740991 AND
    (progress->'stdout'->>'totalBytes')::numeric+(progress->'stderr'->>'totalBytes')::numeric<=9007199254740991,false)),
  sequence bigint NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
  FOREIGN KEY(owner_id,job_id,operation_id,attempt_id,generation,input_digest)
    REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id,attempt_id,generation,input_digest),
  FOREIGN KEY(job_id,sequence) REFERENCES birbcrew_ts.job_events(job_id,sequence)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_tool_streams
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE INDEX job_cleanup_attempt_artifacts ON birbcrew_ts.job_artifacts(owner_id,job_id)
  WHERE body->>'kind'='recovery_cleanup_attempts';

CREATE FUNCTION birbcrew_ts.job_tool_termination_observed(stream_owner text,stream_job uuid,stream_operation uuid,
  stream_attempt uuid,stream_generation bigint,stream_digest text) RETURNS boolean LANGUAGE sql STABLE AS $$
  WITH observations AS (
    SELECT r.observation AS body FROM birbcrew_ts.job_recovery_results r
      WHERE r.owner_id=stream_owner AND r.job_id=stream_job AND r.operation_id=stream_operation
    UNION ALL
    SELECT entries.item FROM birbcrew_ts.job_artifacts a CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN a.body->>'kind'='recovery_cleanup_attempts' AND jsonb_typeof(a.body->'attempts')='array'
        THEN a.body->'attempts' ELSE '[]'::jsonb END) AS entries(item)
      WHERE a.owner_id=stream_owner AND a.job_id=stream_job AND a.body->>'kind'='recovery_cleanup_attempts'
  ) SELECT EXISTS(SELECT 1 FROM observations WHERE body->>'jobId'=stream_job::text AND body->>'operationId'=stream_operation::text
    AND body->>'attemptId'=stream_attempt::text AND body->'generation'=to_jsonb(stream_generation) AND body->>'inputDigest'=stream_digest
    AND ((body->'phase'->>'kind' IN ('completed','retired') AND body->'phase'->'exit'->'noDescendants'='true'::jsonb)
      OR (body->'phase'->>'kind'='uncertain' AND body->'phase'->'termination'->'noDescendants'='true'::jsonb)))
$$;

CREATE FUNCTION birbcrew_ts.check_job_tool_stream() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job jsonb; terminated boolean;
BEGIN
  SELECT state INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  IF TG_OP='UPDATE' AND ((NEW.owner_id,NEW.job_id,NEW.operation_id,NEW.attempt_id,NEW.generation,NEW.input_digest)
      IS DISTINCT FROM (OLD.owner_id,OLD.job_id,OLD.operation_id,OLD.attempt_id,OLD.generation,OLD.input_digest)
      OR NEW.sequence<=OLD.sequence OR OLD.phase='abandoned') THEN
    RAISE EXCEPTION 'tool progress identity and abandonment are immutable' USING ERRCODE='23514';
  END IF;
  terminated=birbcrew_ts.job_tool_termination_observed(NEW.owner_id,NEW.job_id,NEW.operation_id,NEW.attempt_id,NEW.generation,NEW.input_digest);
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_events WHERE job_id=NEW.job_id AND sequence=NEW.sequence)
      OR NEW.sequence>(job->>'latestEventSequence')::bigint THEN
    RAISE EXCEPTION 'tool progress requires a committed watermark' USING ERRCODE='23514';
  END IF;
  IF NEW.phase='abandoned' THEN
    IF TG_OP<>'UPDATE' OR NOT terminated OR NEW.progress IS DISTINCT FROM OLD.progress OR NOT EXISTS(
      SELECT 1 FROM birbcrew_ts.job_events WHERE job_id=NEW.job_id AND sequence=NEW.sequence AND event->'payload'->>'kind'='tool'
        AND event->'payload'->>'phase'='abandoned' AND event->'payload'->>'operationId'=NEW.operation_id::text) THEN
      RAISE EXCEPTION 'abandoned tool progress requires saved physical evidence' USING ERRCODE='23514';
    END IF;
  ELSE
    IF terminated OR NEW.sequence<>(job->>'latestEventSequence')::bigint OR NOT EXISTS(
      SELECT 1 FROM birbcrew_ts.job_operations o
      JOIN birbcrew_ts.job_executions e ON e.job_id=o.job_id AND e.generation=o.generation
      JOIN birbcrew_ts.job_execution_slots s ON s.job_id=e.job_id AND s.generation=e.generation AND s.worker_id=e.worker_id AND NOT s.termination_proven
      JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='active'
      WHERE o.owner_id=NEW.owner_id AND o.job_id=NEW.job_id AND o.operation_id=NEW.operation_id AND o.attempt_id=NEW.attempt_id
        AND o.generation=NEW.generation AND o.input_digest=NEW.input_digest AND o.kind='command' AND o.delivered_at IS NULL
        AND o.state->>'kind' IN ('dispatched','uncertain') AND e.state->>'kind'='active'
        AND ((o.origin_kind='native' AND e.owner_operation_id IS NULL) OR (o.origin_kind='owner_linked' AND e.owner_operation_id=o.operation_id))
    ) OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_events WHERE job_id=NEW.job_id AND sequence=NEW.sequence AND event->'payload'->>'kind'='state') THEN
      RAISE EXCEPTION 'tool progress requires its current dispatched execution' USING ERRCODE='23514';
    END IF;
    IF TG_OP='UPDATE' AND ((NEW.progress->'stdout'->>'totalBytes')::numeric<(OLD.progress->'stdout'->>'totalBytes')::numeric
      OR (NEW.progress->'stderr'->>'totalBytes')::numeric<(OLD.progress->'stderr'->>'totalBytes')::numeric
      OR ((NEW.progress->'stdout'->>'totalBytes')::numeric=(OLD.progress->'stdout'->>'totalBytes')::numeric
        AND (NEW.progress->'stderr'->>'totalBytes')::numeric=(OLD.progress->'stderr'->>'totalBytes')::numeric)) THEN
      RAISE EXCEPTION 'tool progress cannot regress or rewrite captured bytes' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_tool_stream BEFORE INSERT OR UPDATE ON birbcrew_ts.job_tool_streams
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_tool_stream();
