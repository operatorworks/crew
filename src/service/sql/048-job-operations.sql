CREATE TABLE birbcrew_ts.job_execution_authority (
  owner_id text NOT NULL,
  job_id uuid PRIMARY KEY,
  generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  adoption_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('active','quiesced')),
  termination jsonb,
  CHECK ((phase='quiesced') = (termination IS NOT NULL)),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);

CREATE TABLE birbcrew_ts.job_operations (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  episode_id uuid NOT NULL,
  native_call_id text NOT NULL CHECK (octet_length(native_call_id) BETWEEN 1 AND 256),
  kind text NOT NULL CHECK (kind IN ('read','list','search','write','patch','command')),
  operation_id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL UNIQUE,
  generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  input jsonb NOT NULL CHECK (octet_length(input::text)<=1048576),
  input_digest text NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  state jsonb NOT NULL CHECK (state->>'kind' IN ('reserved','dispatched','uncertain','completed','cancelled')),
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(job_id,episode_id,native_call_id,kind),
  FOREIGN KEY(owner_id,job_id,episode_id) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id)
);
-- An uncertain attempt retains its job's process-operation capacity.
CREATE UNIQUE INDEX job_one_unsettled_operation ON birbcrew_ts.job_operations(job_id)
  WHERE state->>'kind' IN ('reserved','dispatched','uncertain');

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_execution_authority
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_operations
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
