-- Read admission survives mutation quiescence, but never a control seal or
-- installation freeze. These epochs grant no dispatch or mutation permission.
ALTER TABLE birbcrew_ts.recovery_control ADD COLUMN read_epoch bigint NOT NULL DEFAULT 1
  CHECK(read_epoch BETWEEN 1 AND 9007199254740991);
ALTER TABLE birbcrew_ts.job_execution_authority
  ADD COLUMN read_epoch bigint NOT NULL DEFAULT 1 CHECK(read_epoch BETWEEN 1 AND 9007199254740991),
  ADD COLUMN read_sealed boolean NOT NULL DEFAULT false,
  ADD COLUMN read_installation_epoch bigint NOT NULL DEFAULT 1 CHECK(read_installation_epoch BETWEEN 1 AND 9007199254740991),
  ADD COLUMN read_binding_revision bigint NOT NULL DEFAULT 0 CHECK(read_binding_revision BETWEEN 0 AND 9007199254740991),
  ADD COLUMN read_desired text NOT NULL DEFAULT 'running' CHECK(read_desired IN ('running','paused','stopped'));
-- Existing generations have no durable historical read seal. Preserve that
-- uncertainty; only a legitimately adopted successor obtains new read rights.
UPDATE birbcrew_ts.job_execution_authority authority SET read_sealed=true,
  read_installation_epoch=(SELECT read_epoch FROM birbcrew_ts.recovery_control WHERE singleton),
  read_binding_revision=(SELECT COALESCE(max(revision),0) FROM birbcrew_ts.job_repository_bindings binding
    WHERE binding.owner_id=authority.owner_id AND binding.job_id=authority.job_id),
  read_desired=(SELECT state->>'desired' FROM birbcrew_ts.coding_jobs job
    WHERE job.owner_id=authority.owner_id AND job.job_id=authority.job_id);

CREATE FUNCTION birbcrew_ts.seal_installation_reads() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF NEW.read_epoch IS DISTINCT FROM OLD.read_epoch THEN
    RAISE EXCEPTION 'installation read epoch is derived from recovery control' USING ERRCODE='23514';
  END IF;
  IF (OLD.phase='active' AND NEW.phase<>'active') OR NEW.installation_id IS DISTINCT FROM OLD.installation_id
    OR NEW.instance_id IS DISTINCT FROM OLD.instance_id THEN
    IF OLD.read_epoch=9007199254740991 THEN RAISE EXCEPTION 'read epoch exhausted' USING ERRCODE='23514'; END IF;
    NEW.read_epoch:=OLD.read_epoch+1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER installation_read_fence BEFORE UPDATE ON birbcrew_ts.recovery_control
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.seal_installation_reads();

CREATE FUNCTION birbcrew_ts.derive_job_read_fence() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE installation_epoch bigint; binding_revision bigint; job_desired text; held boolean; changed boolean;
BEGIN
  SELECT read_epoch INTO installation_epoch FROM birbcrew_ts.recovery_control WHERE singleton;
  SELECT COALESCE(max(revision),0) INTO binding_revision FROM birbcrew_ts.job_repository_bindings
    WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id;
  SELECT state->>'desired' INTO job_desired FROM birbcrew_ts.coding_jobs
    WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id;
  held:=COALESCE(job_desired<>'running',true) OR EXISTS(SELECT 1 FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id
    AND payload->>'kind' IN ('pause','stop') AND receipt->'outcome'->>'kind'='admitted');
  IF TG_OP='INSERT' THEN
    IF NEW.read_epoch<>1 OR NEW.read_installation_epoch<>1 OR NEW.read_binding_revision<>0 OR NEW.read_desired<>'running' THEN
      RAISE EXCEPTION 'initial read fence is derived' USING ERRCODE='23514';
    END IF;
    NEW.read_installation_epoch:=installation_epoch; NEW.read_binding_revision:=binding_revision;
    NEW.read_sealed:=held; NEW.read_desired:=job_desired;
    RETURN NEW;
  END IF;
  IF NEW.read_epoch IS DISTINCT FROM OLD.read_epoch OR NEW.read_installation_epoch IS DISTINCT FROM OLD.read_installation_epoch
    OR NEW.read_binding_revision IS DISTINCT FROM OLD.read_binding_revision OR NEW.read_desired IS DISTINCT FROM OLD.read_desired THEN
    RAISE EXCEPTION 'read fence history is derived' USING ERRCODE='23514';
  END IF;
  IF NEW.generation IS DISTINCT FROM OLD.generation THEN
    changed:=true;
    NEW.read_sealed:=held; NEW.read_installation_epoch:=installation_epoch;
    NEW.read_binding_revision:=binding_revision;
  ELSE
    IF OLD.read_sealed AND NOT NEW.read_sealed THEN
      RAISE EXCEPTION 'same generation cannot reopen read admission' USING ERRCODE='23514';
    END IF;
    IF binding_revision<OLD.read_binding_revision THEN
      RAISE EXCEPTION 'read binding history cannot move backward' USING ERRCODE='23514';
    END IF;
    NEW.read_sealed:=NEW.read_sealed OR held;
    NEW.read_binding_revision:=binding_revision;
    changed:=(NOT OLD.read_sealed AND NEW.read_sealed) OR NEW.read_binding_revision<>OLD.read_binding_revision OR job_desired<>OLD.read_desired;
  END IF;
  NEW.read_desired:=job_desired;
  IF changed THEN
    IF OLD.read_epoch=9007199254740991 THEN RAISE EXCEPTION 'read epoch exhausted' USING ERRCODE='23514'; END IF;
    NEW.read_epoch:=OLD.read_epoch+1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_read_fence BEFORE INSERT OR UPDATE ON birbcrew_ts.job_execution_authority
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.derive_job_read_fence();

CREATE FUNCTION birbcrew_ts.refresh_job_read_fence() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  -- Match claim/control ordering. A pending Pause/Stop seals even when it has
  -- not yet changed desired state; Resume cannot erase that earlier seal.
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  UPDATE birbcrew_ts.job_execution_authority SET read_sealed=read_sealed
    WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id;
  RETURN NEW;
END $$;
CREATE TRIGGER job_desired_read_fence AFTER UPDATE OF state ON birbcrew_ts.coding_jobs
  FOR EACH ROW WHEN (OLD.state->>'desired' IS DISTINCT FROM NEW.state->>'desired')
  EXECUTE FUNCTION birbcrew_ts.refresh_job_read_fence();
CREATE TRIGGER job_command_read_fence AFTER INSERT OR UPDATE OF receipt ON birbcrew_ts.job_commands
  FOR EACH ROW WHEN (NEW.payload->>'kind' IN ('pause','stop') AND NEW.receipt->'outcome'->>'kind' IN ('admitted','applied'))
  EXECUTE FUNCTION birbcrew_ts.refresh_job_read_fence();
CREATE TRIGGER job_binding_read_fence AFTER INSERT ON birbcrew_ts.job_repository_bindings
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.refresh_job_read_fence();

REVOKE ALL ON FUNCTION birbcrew_ts.seal_installation_reads(),birbcrew_ts.derive_job_read_fence(),birbcrew_ts.refresh_job_read_fence() FROM PUBLIC;
