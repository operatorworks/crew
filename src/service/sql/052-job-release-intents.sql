ALTER TABLE birbcrew_ts.job_executions DROP CONSTRAINT job_executions_state_check;
ALTER TABLE birbcrew_ts.job_executions ADD CONSTRAINT job_executions_state_check CHECK (
  COALESCE(state->>'kind' IN ('active','releasing','released') AND
    (state->>'kind'='active' OR state->'termination'->>'workerId'=worker_id::text),false));
DROP INDEX birbcrew_ts.one_active_execution_per_job;
CREATE UNIQUE INDEX one_active_execution_per_job ON birbcrew_ts.job_executions(job_id)
  WHERE state->>'kind' IN ('active','releasing');
DROP INDEX birbcrew_ts.one_active_execution_per_slot;
CREATE UNIQUE INDEX one_active_execution_per_slot ON birbcrew_ts.job_executions(slot)
  WHERE state->>'kind' IN ('active','releasing');
