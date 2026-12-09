ALTER TABLE birbcrew_ts.job_operations
  ADD COLUMN origin_kind text NOT NULL DEFAULT 'native',
  ADD COLUMN owner_command_id uuid,
  ADD COLUMN parent_operation_id uuid,
  ADD COLUMN scope_artifact_id uuid,
  ADD COLUMN scope_digest text,
  ADD COLUMN cleanup_digest text,
  ALTER COLUMN native_call_id DROP NOT NULL,
  ALTER COLUMN generation DROP NOT NULL,
  DROP CONSTRAINT job_operations_state_check;
ALTER TABLE birbcrew_ts.job_artifacts ADD CONSTRAINT job_artifact_scope UNIQUE(owner_id,job_id,artifact_id);
ALTER TABLE birbcrew_ts.job_operations
  ADD CONSTRAINT job_operation_origin CHECK (
    (origin_kind='native' AND native_call_id IS NOT NULL AND owner_command_id IS NULL
      AND parent_operation_id IS NULL AND scope_artifact_id IS NULL AND scope_digest IS NULL AND cleanup_digest IS NULL)
    OR (origin_kind='owner_linked' AND native_call_id IS NULL AND owner_command_id IS NOT NULL
      AND parent_operation_id IS NOT NULL AND parent_operation_id<>operation_id AND scope_artifact_id IS NOT NULL
      AND scope_digest IS NOT NULL AND scope_digest ~ '^[a-f0-9]{64}$'
      AND cleanup_digest IS NOT NULL AND cleanup_digest ~ '^[a-f0-9]{64}$')),
  ADD CONSTRAINT job_operation_lifecycle CHECK (COALESCE(
    (origin_kind='native' AND generation IS NOT NULL AND state->>'kind' IN ('reserved','dispatched','uncertain','completed','cancelled'))
    OR (origin_kind='owner_linked' AND (
      (generation IS NULL AND state->>'kind' IN ('authorized','cancelled_unstarted'))
      OR (generation IS NOT NULL AND state->>'kind' IN ('dispatched','uncertain','completed')))),false)),
  ADD FOREIGN KEY(owner_id,job_id,owner_command_id) REFERENCES birbcrew_ts.job_commands(owner_id,job_id,command_id),
  ADD FOREIGN KEY(owner_id,job_id,parent_operation_id) REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id),
  ADD FOREIGN KEY(owner_id,job_id,scope_artifact_id) REFERENCES birbcrew_ts.job_artifacts(owner_id,job_id,artifact_id);
CREATE UNIQUE INDEX job_linked_command ON birbcrew_ts.job_operations(owner_id,job_id,owner_command_id) WHERE origin_kind='owner_linked';
CREATE UNIQUE INDEX job_linked_parent ON birbcrew_ts.job_operations(parent_operation_id) WHERE origin_kind='owner_linked';
CREATE UNIQUE INDEX job_one_authorized_owner_operation ON birbcrew_ts.job_operations(job_id) WHERE state->>'kind'='authorized';

CREATE FUNCTION birbcrew_ts.check_job_operation_origin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent birbcrew_ts.job_operations; command birbcrew_ts.job_commands; artifact birbcrew_ts.job_artifacts;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.owner_id,NEW.job_id,NEW.episode_id,NEW.native_call_id,NEW.kind,NEW.operation_id,
      NEW.attempt_id,NEW.input,NEW.input_digest,NEW.origin_kind,NEW.owner_command_id,NEW.parent_operation_id,
      NEW.scope_artifact_id,NEW.scope_digest,NEW.cleanup_digest)
    IS DISTINCT FROM ROW(OLD.owner_id,OLD.job_id,OLD.episode_id,OLD.native_call_id,OLD.kind,OLD.operation_id,
      OLD.attempt_id,OLD.input,OLD.input_digest,OLD.origin_kind,OLD.owner_command_id,OLD.parent_operation_id,
      OLD.scope_artifact_id,OLD.scope_digest,OLD.cleanup_digest) THEN
    RAISE EXCEPTION 'immutable operation identity' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND NEW.generation IS DISTINCT FROM OLD.generation AND NOT
    (OLD.origin_kind='owner_linked' AND OLD.generation IS NULL AND OLD.state->>'kind'='authorized'
      AND NEW.generation IS NOT NULL AND NEW.state->>'kind'='dispatched') THEN
    RAISE EXCEPTION 'immutable assigned generation' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND NEW.state IS DISTINCT FROM OLD.state AND EXISTS
    (SELECT 1 FROM birbcrew_ts.job_operations WHERE parent_operation_id=OLD.operation_id) THEN
    RAISE EXCEPTION 'linked predecessor remains unknown' USING ERRCODE='23514';
  END IF;
  IF NEW.origin_kind='owner_linked' AND TG_OP='INSERT' THEN
    SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND operation_id=NEW.parent_operation_id;
    SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND command_id=NEW.owner_command_id;
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND artifact_id=NEW.scope_artifact_id;
    IF NOT COALESCE(parent.state->>'kind'='uncertain' AND parent.episode_id=NEW.episode_id
      AND parent.kind=NEW.kind AND parent.input=NEW.input AND parent.input_digest=NEW.input_digest
      AND NEW.generation IS NULL AND NEW.state='{"kind":"authorized"}'::jsonb
      AND command.payload->>'kind'='resolveRecovery' AND command.payload->>'disposition'='authorize_linked_operation'
      AND command.payload->'acknowledgePossibleDuplication'='true'::jsonb
      AND command.payload->>'operationId'=parent.operation_id::text
      AND command.payload->>'scopeArtifactId'=NEW.scope_artifact_id::text AND command.payload->>'scopeDigest'=NEW.scope_digest
      AND command.receipt->'outcome'->>'kind'='applied'
      AND artifact.body->>'kind'='linked_operation_scope' AND artifact.body->>'inputDigest'=NEW.input_digest
      AND artifact.body->'request'=NEW.input AND artifact.body->>'cleanupDigest'=NEW.cleanup_digest
      AND artifact.body->>'predecessorOperationId'=parent.operation_id::text,false) THEN
      RAISE EXCEPTION 'linked operation requires exact applied owner consent and scope' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_operation_origin BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_operation_origin();

CREATE FUNCTION birbcrew_ts.protect_job_linked_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='job_artifacts' THEN
    IF NEW IS DISTINCT FROM OLD AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE scope_artifact_id=OLD.artifact_id) THEN
      RAISE EXCEPTION 'immutable linked scope' USING ERRCODE='23514';
    END IF;
  ELSE
    IF NEW IS DISTINCT FROM OLD AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE owner_id=OLD.owner_id AND owner_command_id=OLD.command_id) THEN
      RAISE EXCEPTION 'immutable linked consent' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_linked_scope BEFORE UPDATE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_linked_scope();
CREATE TRIGGER job_linked_consent BEFORE UPDATE ON birbcrew_ts.job_commands
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_linked_scope();

-- Authorization is queued intent, not an execution claim. Until the physical
-- permission/certificate path is connected, it blocks all ordinary admission.
-- In particular, a parent link alone never exempts an uncertain operation.
CREATE FUNCTION birbcrew_ts.job_has_holding_operation(job uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job
    AND state->>'kind' IN ('authorized','reserved','dispatched','uncertain'))
$$;
