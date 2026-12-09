ALTER TABLE birbcrew_ts.job_commands ADD CONSTRAINT job_command_scope UNIQUE(owner_id,job_id,command_id);
CREATE TABLE birbcrew_ts.job_stop_proofs (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  generation bigint NOT NULL,
  worker_id uuid NOT NULL,
  resolution_command_id uuid NOT NULL,
  record jsonb NOT NULL CHECK(octet_length(record::text)<=8192),
  PRIMARY KEY(job_id,generation),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(job_id,generation,worker_id) REFERENCES birbcrew_ts.job_executions(job_id,generation,worker_id),
  FOREIGN KEY(owner_id,job_id,resolution_command_id) REFERENCES birbcrew_ts.job_commands(owner_id,job_id,command_id),
  CHECK(COALESCE(record->>'ownerId'=owner_id AND record->>'jobId'=job_id::text AND record->>'generation'=generation::text
    AND record->>'workerId'=worker_id::text AND record->>'commandId'=resolution_command_id::text
    AND record->'noDescendants'='true'::jsonb,false))
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_stop_proofs
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

-- This proof authorizes terminal release of repository-container resources.
-- It never settles an unknown result or grants a successor generation.
CREATE FUNCTION birbcrew_ts.repository_stopped_for_owner(job uuid, execution_generation bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_stop_proofs p
   JOIN birbcrew_ts.coding_jobs j ON j.owner_id=p.owner_id AND j.job_id=p.job_id
   JOIN birbcrew_ts.job_commands c ON c.owner_id=p.owner_id AND c.job_id=p.job_id AND c.command_id=p.resolution_command_id
   WHERE p.job_id=job AND p.generation=execution_generation AND p.record->'noDescendants'='true'::jsonb
     AND j.state->>'desired'='stopped' AND c.payload->>'kind'='resolveRecovery'
     AND c.payload->>'disposition'='retain_uncertainty_and_stop' AND c.receipt->'outcome'->>'kind'='applied')
$$;
