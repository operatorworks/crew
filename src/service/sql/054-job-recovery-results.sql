ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_operation_scope UNIQUE(owner_id,job_id,operation_id);
CREATE TABLE birbcrew_ts.job_recovery_results (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  operation_id uuid PRIMARY KEY,
  observation jsonb NOT NULL CHECK(octet_length(observation::text)<=262144),
  FOREIGN KEY(owner_id,job_id,operation_id) REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id),
  CHECK(COALESCE(observation->>'jobId'=job_id::text AND observation->>'operationId'=operation_id::text
    AND observation->'phase'->>'kind'='completed' AND observation->'phase'->'exit'->'noDescendants'='true'::jsonb,false))
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_recovery_results
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
