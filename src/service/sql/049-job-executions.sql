ALTER TABLE birbcrew_ts.job_execution_slots ADD COLUMN worker_id uuid;
ALTER TABLE birbcrew_ts.job_execution_slots ADD CONSTRAINT slot_worker_assignment
  CHECK ((job_id IS NULL) = (worker_id IS NULL));

CREATE TABLE birbcrew_ts.job_executions (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  worker_id uuid NOT NULL UNIQUE,
  adoption_id uuid NOT NULL UNIQUE,
  slot integer NOT NULL REFERENCES birbcrew_ts.job_execution_slots(slot),
  state jsonb NOT NULL CHECK (state->>'kind' IN ('active','released')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,generation),
  UNIQUE(job_id,generation,worker_id),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE UNIQUE INDEX one_active_execution_per_job ON birbcrew_ts.job_executions(job_id)
  WHERE state->>'kind'='active';
CREATE UNIQUE INDEX one_active_execution_per_slot ON birbcrew_ts.job_executions(slot)
  WHERE state->>'kind'='active';
ALTER TABLE birbcrew_ts.job_execution_slots ADD CONSTRAINT assigned_execution
  FOREIGN KEY(job_id,generation,worker_id) REFERENCES birbcrew_ts.job_executions(job_id,generation,worker_id);

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_executions
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
