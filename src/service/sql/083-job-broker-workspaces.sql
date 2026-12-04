ALTER TABLE birbcrew_ts.job_executions ADD COLUMN broker_workspace jsonb;
ALTER TABLE birbcrew_ts.job_executions ADD CONSTRAINT job_broker_workspace_scope CHECK (broker_workspace IS NULL OR COALESCE(
  jsonb_typeof(broker_workspace)='object' AND octet_length(broker_workspace::text)<=4096
  AND broker_workspace->'version'='1'::jsonb AND broker_workspace->>'jobId'=job_id::text
  AND broker_workspace->'generation'=to_jsonb(generation) AND broker_workspace->>'adoptionId'=adoption_id::text
  AND broker_workspace->>'workspaceLeaseDigest' ~ '^[a-f0-9]{64}$'
  AND broker_workspace->'identity'->>'installationId' ~ '^[a-f0-9-]{36}$'
  AND broker_workspace->'identity'->>'instanceId' ~ '^[a-f0-9-]{36}$'
  AND broker_workspace->'identity'->>'policyDigest' ~ '^[a-f0-9]{64}$'
  AND jsonb_typeof(broker_workspace->'preparedAt')='string',false));
CREATE FUNCTION birbcrew_ts.protect_broker_workspace() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.broker_workspace IS NOT NULL AND NEW.broker_workspace IS DISTINCT FROM OLD.broker_workspace THEN
    RAISE EXCEPTION 'immutable broker workspace preparation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_broker_workspace BEFORE UPDATE ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_broker_workspace();
