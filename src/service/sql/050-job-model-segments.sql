CREATE TABLE birbcrew_ts.job_model_segments (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  generation bigint NOT NULL,
  worker_id uuid NOT NULL UNIQUE,
  episode_id uuid NOT NULL,
  segment_id uuid PRIMARY KEY,
  session_id uuid NOT NULL,
  input_digest text NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  model_digest text NOT NULL CHECK (model_digest ~ '^[a-f0-9]{64}$'),
  state jsonb NOT NULL CHECK (COALESCE(state->>'kind' IN ('reserved','started','completed','abandoned'),false)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(job_id,generation,worker_id) REFERENCES birbcrew_ts.job_executions(job_id,generation,worker_id),
  FOREIGN KEY(owner_id,job_id,episode_id) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id)
);
CREATE UNIQUE INDEX one_pending_model_segment_per_job ON birbcrew_ts.job_model_segments(job_id)
  WHERE state->>'kind' IN ('reserved','started');
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_model_segments
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
