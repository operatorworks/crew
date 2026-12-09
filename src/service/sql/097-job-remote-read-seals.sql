-- Retain only the strongest reduction for each physical resource generation.
-- Root must not confuse a later Resume epoch with the earlier Pause boundary.
CREATE TABLE birbcrew_ts.job_remote_read_seals (
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  generation bigint NOT NULL CHECK(generation BETWEEN 1 AND 9007199254740991),
  installation_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  sealed_through bigint NOT NULL CHECK(sealed_through BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY(job_id,generation,installation_id,instance_id),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_remote_read_seals
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.record_job_remote_read_seal() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  SELECT * INTO control FROM birbcrew_ts.recovery_control WHERE singleton;
  INSERT INTO birbcrew_ts.job_remote_read_seals(owner_id,job_id,generation,installation_id,instance_id,sealed_through)
    VALUES(NEW.owner_id,NEW.job_id,NEW.generation,control.installation_id,control.instance_id,OLD.read_epoch)
    ON CONFLICT(job_id,generation,installation_id,instance_id) DO UPDATE
      SET sealed_through=greatest(job_remote_read_seals.sealed_through,excluded.sealed_through);
  RETURN NEW;
END $$;
CREATE TRIGGER job_remote_read_seal AFTER UPDATE ON birbcrew_ts.job_execution_authority
  FOR EACH ROW WHEN (OLD.generation=NEW.generation AND (
    (NOT OLD.read_sealed AND NEW.read_sealed) OR OLD.read_binding_revision<>NEW.read_binding_revision
    OR (OLD.read_desired<>NEW.read_desired AND NEW.read_desired IN ('paused','stopped'))))
  EXECUTE FUNCTION birbcrew_ts.record_job_remote_read_seal();

CREATE FUNCTION birbcrew_ts.protect_job_remote_read_seal() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'retained read seal cannot be erased' USING ERRCODE='23514'; END IF;
  IF TG_OP='UPDATE' AND (ROW(NEW.owner_id,NEW.job_id,NEW.generation,NEW.installation_id,NEW.instance_id)
    IS DISTINCT FROM ROW(OLD.owner_id,OLD.job_id,OLD.generation,OLD.installation_id,OLD.instance_id)
    OR NEW.sealed_through<OLD.sealed_through) THEN
    RAISE EXCEPTION 'read seal is monotone' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority authority JOIN birbcrew_ts.recovery_control control ON control.singleton
    WHERE authority.owner_id=NEW.owner_id AND authority.job_id=NEW.job_id AND authority.generation=NEW.generation
      AND NEW.sealed_through<authority.read_epoch AND control.installation_id=NEW.installation_id AND control.instance_id=NEW.instance_id) THEN
    RAISE EXCEPTION 'read seal has no recorded authority transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_remote_read_seal_protect BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_remote_read_seals
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_remote_read_seal();
CREATE TRIGGER job_remote_read_seal_truncate BEFORE TRUNCATE ON birbcrew_ts.job_remote_read_seals
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_remote_read_seal();

-- Earlier fence epochs have already lost admission. Preserve that fact when
-- upgrading an installation whose most recent transition was a Resume.
INSERT INTO birbcrew_ts.job_remote_read_seals(owner_id,job_id,generation,installation_id,instance_id,sealed_through)
  SELECT authority.owner_id,authority.job_id,authority.generation,control.installation_id,control.instance_id,authority.read_epoch-1
  FROM birbcrew_ts.job_execution_authority authority JOIN birbcrew_ts.recovery_control control ON control.singleton
  WHERE authority.read_epoch>1;

CREATE FUNCTION birbcrew_ts.inspect_job_remote_read_seal(scope jsonb, identity jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE sealed bigint;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(scope,ARRAY['jobId','generation']) AND birbcrew_ts.job_read_uuid(scope->'jobId')
    AND birbcrew_ts.job_read_uint(scope->'generation',1,9007199254740991)
    AND birbcrew_ts.job_read_keys(identity,ARRAY['installationId','instanceId','policyDigest'])
    AND birbcrew_ts.job_read_uuid(identity->'installationId') AND birbcrew_ts.job_read_uuid(identity->'instanceId')
    AND birbcrew_ts.job_read_digest(identity->'policyDigest'),false) THEN
    RAISE EXCEPTION 'read seal scope is invalid' USING ERRCODE='55000';
  END IF;
  SELECT sealed_through INTO sealed FROM birbcrew_ts.job_remote_read_seals WHERE job_id=(scope->>'jobId')::uuid
    AND generation=(scope->>'generation')::bigint AND installation_id=(identity->>'installationId')::uuid AND instance_id=(identity->>'instanceId')::uuid;
  RETURN jsonb_build_object('version',1,'scope',scope,'identity',identity,'sealedThrough',COALESCE(sealed,0));
END $$;
REVOKE ALL ON birbcrew_ts.job_remote_read_seals FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.record_job_remote_read_seal(),birbcrew_ts.protect_job_remote_read_seal(),
  birbcrew_ts.inspect_job_remote_read_seal(jsonb,jsonb) FROM PUBLIC;
