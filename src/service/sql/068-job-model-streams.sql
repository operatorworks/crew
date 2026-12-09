ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT owned_model_segment UNIQUE(owner_id,job_id,segment_id);
CREATE TABLE birbcrew_ts.job_model_streams (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  segment_id uuid PRIMARY KEY,
  text text NOT NULL CHECK (octet_length(text) BETWEEN 1 AND 65536),
  sequence bigint NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
  FOREIGN KEY(owner_id,job_id,segment_id) REFERENCES birbcrew_ts.job_model_segments(owner_id,job_id,segment_id),
  FOREIGN KEY(job_id,sequence) REFERENCES birbcrew_ts.job_events(job_id,sequence)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_model_streams
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.check_job_model_stream() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE job jsonb;
BEGIN
  SELECT state INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  IF TG_OP='UPDATE' AND ((NEW.owner_id,NEW.job_id,NEW.segment_id) IS DISTINCT FROM (OLD.owner_id,OLD.job_id,OLD.segment_id)
      OR NEW.sequence<=OLD.sequence OR left(NEW.text,length(OLD.text))<>OLD.text) THEN
    RAISE EXCEPTION 'model stream identity and prefix are immutable' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM birbcrew_ts.job_model_segments m
    JOIN birbcrew_ts.job_executions e ON e.job_id=m.job_id AND e.generation=m.generation AND e.worker_id=m.worker_id
    JOIN birbcrew_ts.job_execution_slots s ON s.job_id=e.job_id AND s.generation=e.generation AND s.worker_id=e.worker_id AND NOT s.termination_proven
    JOIN birbcrew_ts.job_execution_authority a ON a.job_id=e.job_id AND a.generation=e.generation AND a.phase='active'
    JOIN birbcrew_ts.job_events v ON v.job_id=m.job_id AND v.sequence=NEW.sequence
    WHERE m.owner_id=NEW.owner_id AND m.job_id=NEW.job_id AND m.segment_id=NEW.segment_id AND m.state->>'kind'='started'
      AND e.state->>'kind'='active' AND e.owner_operation_id IS NULL
      AND job->'execution'->>'kind'='running' AND job->'execution'->>'operationId'=m.segment_id::text
      AND job->'execution'->>'generation'=m.generation::text AND job->>'latestEventSequence'=NEW.sequence::text
      AND v.event->'payload'->>'kind'='state' AND v.event->'payload'->'job'->'execution'=job->'execution'
  ) THEN
    RAISE EXCEPTION 'model progress requires its current started execution and committed watermark' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_model_stream BEFORE INSERT OR UPDATE ON birbcrew_ts.job_model_streams
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_model_stream();

DROP INDEX birbcrew_ts.job_message_identity;
DROP INDEX birbcrew_ts.job_recent_messages;
CREATE UNIQUE INDEX job_message_identity ON birbcrew_ts.job_events(job_id, (event->'payload'->>'messageId'))
  WHERE event->'payload'->>'kind' IN ('message','message_abandoned');
CREATE INDEX job_recent_messages ON birbcrew_ts.job_events(owner_id,job_id,sequence DESC)
  WHERE event->'payload'->>'kind' IN ('message','message_abandoned');
