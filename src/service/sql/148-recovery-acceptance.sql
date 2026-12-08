-- Capture metadata and accepted transfer metadata have different meanings.
-- These existing operator tables are excluded from ordinary snapshot inventory.
ALTER TABLE birbcrew_ts.recovery_runs ADD COLUMN accepted_restores jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE birbcrew_ts.recovery_control ADD COLUMN accepted_restore_key text;

CREATE FUNCTION birbcrew_ts.recovery_acceptance_key(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT value#>>'{transfer,targetInstance}' || ':' || (value#>>'{transfer,epoch}');
$$;

CREATE FUNCTION birbcrew_ts.recovery_authority_floors_match(value jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE floor jsonb;
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(value)>1024 THEN RETURN false; END IF;
  FOR floor IN SELECT item FROM jsonb_array_elements(value) item LOOP
    IF NOT COALESCE(jsonb_typeof(floor)='object' AND floor ?& ARRAY['jobId','generation','adoptionId']
      AND floor-ARRAY['jobId','generation','adoptionId']='{}'::jsonb
      AND birbcrew_ts.job_read_uuid(floor->'jobId') AND birbcrew_ts.job_read_uuid(floor->'adoptionId')
      AND jsonb_typeof(floor->'generation')='number' AND floor->>'generation' ~ '^[1-9][0-9]*$',false) THEN RETURN false; END IF;
    IF (floor->>'generation')::numeric>9007199254740991 THEN RETURN false; END IF;
  END LOOP;
  RETURN (SELECT count(DISTINCT item->>'jobId')=count(*) FROM jsonb_array_elements(value) item);
END $$;

CREATE FUNCTION birbcrew_ts.recovery_history_binding_matches(value jsonb,transfer jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE imported jsonb:=value->'imported'; selector jsonb:=value->'selector'; identity jsonb;
BEGIN
  IF NOT COALESCE(jsonb_typeof(value)='object' AND value ?& ARRAY['selector','imported','importDigest']
    AND value-ARRAY['selector','imported','importDigest']='{}'::jsonb
    AND birbcrew_ts.job_read_digest(value->'importDigest')
    AND value->>'importDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(imported))
    AND jsonb_typeof(selector)='object' AND selector ?& ARRAY['restoreOperationId','brokerRootId','runtimeRootId']
    AND selector-ARRAY['restoreOperationId','brokerRootId','runtimeRootId']='{}'::jsonb
    AND birbcrew_ts.job_read_uuid(selector->'restoreOperationId')
    AND jsonb_typeof(selector->'brokerRootId')='string' AND selector->>'brokerRootId' ~ '^[a-z][a-z0-9_-]{0,63}$'
    AND jsonb_typeof(selector->'runtimeRootId')='string' AND selector->>'runtimeRootId' ~ '^[a-z][a-z0-9_-]{0,63}$'
    AND selector->>'brokerRootId'<>selector->>'runtimeRootId'
    AND jsonb_typeof(imported)='object' AND imported ?& ARRAY['version','installationId','generation','manifestSha256','epoch',
      'sourceBroker','targetBroker','sourceRuntimePolicyDigest','targetRuntimePolicyDigest','floors']
    AND imported-ARRAY['version','installationId','generation','manifestSha256','epoch','sourceBroker','targetBroker',
      'sourceRuntimePolicyDigest','targetRuntimePolicyDigest','floors']='{}'::jsonb
    AND imported->'version'='1'::jsonb AND imported->'installationId'=transfer->'installationId'
    AND imported->'generation'=transfer->'generation' AND imported->'manifestSha256'=transfer->'manifestSha256'
    AND imported->'epoch'=transfer->'epoch'
    AND imported#>'{sourceBroker,instanceId}'=transfer->'artifactSourceInstance'
    AND imported#>'{targetBroker,instanceId}'=transfer->'targetInstance'
    AND birbcrew_ts.job_read_digest(imported->'sourceRuntimePolicyDigest')
    AND birbcrew_ts.job_read_digest(imported->'targetRuntimePolicyDigest')
    AND imported->'floors'=transfer->'sqlFloors',false) THEN RETURN false; END IF;
  FOREACH identity IN ARRAY ARRAY[imported->'sourceBroker',imported->'targetBroker'] LOOP
    IF NOT COALESCE(jsonb_typeof(identity)='object' AND identity ?& ARRAY['installationId','instanceId','policyDigest']
      AND identity-ARRAY['installationId','instanceId','policyDigest']='{}'::jsonb
      AND identity->'installationId'=transfer->'installationId' AND birbcrew_ts.job_read_uuid(identity->'instanceId')
      AND birbcrew_ts.job_read_digest(identity->'policyDigest'),false) THEN RETURN false; END IF;
  END LOOP;
  RETURN birbcrew_ts.recovery_authority_floors_match(imported->'floors');
END $$;

CREATE FUNCTION birbcrew_ts.recovery_acceptance_matches(value jsonb,capture uuid) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE transfer jsonb:=value->'transfer'; history jsonb:=value->'history'; field text;
BEGIN
  IF NOT COALESCE(jsonb_typeof(value)='object' AND value ?& ARRAY['transfer','history']
    AND value-ARRAY['transfer','history']='{}'::jsonb
    AND jsonb_typeof(transfer)='object' AND transfer ?& ARRAY['version','installationId','generation','manifestSha256',
      'artifactSourceInstance','transferredFromInstance','targetInstance','epoch','inventoryDigest','sqlFloors']
    AND transfer-ARRAY['version','installationId','generation','manifestSha256','artifactSourceInstance',
      'transferredFromInstance','targetInstance','epoch','inventoryDigest','sqlFloors']='{}'::jsonb
    AND transfer->'version'='1'::jsonb AND transfer->>'generation'=capture::text
    AND birbcrew_ts.job_read_digest(transfer->'manifestSha256') AND birbcrew_ts.job_read_digest(transfer->'inventoryDigest')
    AND transfer->>'artifactSourceInstance'<>transfer->>'targetInstance'
    AND transfer->>'transferredFromInstance'<>transfer->>'targetInstance'
    AND jsonb_typeof(transfer->'epoch')='number' AND transfer->>'epoch' ~ '^[1-9][0-9]*$'
    AND birbcrew_ts.recovery_authority_floors_match(transfer->'sqlFloors')
    AND jsonb_typeof(history)='object',false) THEN RETURN false; END IF;
  IF (transfer->>'epoch')::numeric>=524288 THEN RETURN false; END IF;
  FOREACH field IN ARRAY ARRAY['installationId','generation','artifactSourceInstance','transferredFromInstance','targetInstance'] LOOP
    IF NOT birbcrew_ts.job_read_uuid(transfer->field) THEN RETURN false; END IF;
  END LOOP;
  IF history=jsonb_build_object('kind','unbound') THEN RETURN true; END IF;
  RETURN COALESCE(history->>'kind'='bound' AND history ?& ARRAY['kind','binding']
    AND history-ARRAY['kind','binding']='{}'::jsonb
    AND birbcrew_ts.recovery_history_binding_matches(history->'binding',transfer),false);
END $$;

CREATE FUNCTION birbcrew_ts.recovery_sql_authority_floors() RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('jobId',job_id,'generation',generation,'adoptionId',adoption_id) ORDER BY job_id),'[]'::jsonb)
  FROM birbcrew_ts.job_execution_authority;
$$;

CREATE FUNCTION birbcrew_ts.guard_recovery_acceptance() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE previous jsonb:='{}'::jsonb; pair record; old_value jsonb; control birbcrew_ts.recovery_control; changes integer:=0;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.accepted_restores<>'{}'::jsonb THEN RAISE EXCEPTION 'Accepted restore history is immutable' USING ERRCODE='23514'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' THEN
    previous:=OLD.accepted_restores;
    IF NEW.generation<>OLD.generation AND previous<>'{}'::jsonb THEN
      RAISE EXCEPTION 'Accepted capture identity is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.accepted_restores=previous THEN RETURN NEW; END IF;
  -- Reference operators already connect through the protected Root peer role.
  -- Schema owners/DBAs remain trusted, as for the existing write barriers.
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Restore acceptance requires the trusted operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF control.phase='active' OR control.generation IS DISTINCT FROM NEW.generation OR jsonb_typeof(NEW.accepted_restores)<>'object' THEN
    RAISE EXCEPTION 'Restore acceptance requires its held generation' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_each(previous) saved_entry WHERE NOT NEW.accepted_restores ? saved_entry.key) THEN
    RAISE EXCEPTION 'Accepted restore history cannot be removed' USING ERRCODE='23514';
  END IF;
  FOR pair IN SELECT * FROM jsonb_each(NEW.accepted_restores) LOOP
    old_value:=previous->pair.key;
    IF old_value IS NOT DISTINCT FROM pair.value THEN CONTINUE; END IF;
    changes:=changes+1;
    IF NOT birbcrew_ts.recovery_acceptance_matches(pair.value,NEW.generation)
      OR pair.key IS DISTINCT FROM birbcrew_ts.recovery_acceptance_key(pair.value)
      OR pair.value#>>'{transfer,installationId}'<>control.installation_id::text THEN
      RAISE EXCEPTION 'Restore acceptance metadata differs' USING ERRCODE='23514';
    END IF;
    IF old_value IS NULL THEN
      IF EXISTS(SELECT 1 FROM birbcrew_ts.recovery_runs other_run WHERE other_run.generation<>NEW.generation
        AND other_run.accepted_restores ? pair.key) THEN
        RAISE EXCEPTION 'Accepted restore key already belongs to another capture' USING ERRCODE='23514';
      END IF;
      IF pair.value->'history'<>jsonb_build_object('kind','unbound')
        OR pair.value#>'{transfer,sqlFloors}' IS DISTINCT FROM birbcrew_ts.recovery_sql_authority_floors()
        OR control.instance_id::text NOT IN (pair.value#>>'{transfer,artifactSourceInstance}',pair.value#>>'{transfer,targetInstance}') THEN
        RAISE EXCEPTION 'Restore transfer must precede history binding' USING ERRCODE='23514';
      END IF;
    ELSIF old_value->'transfer' IS DISTINCT FROM pair.value->'transfer'
      OR old_value->'history'<>jsonb_build_object('kind','unbound')
      OR pair.value#>>'{history,kind}'<>'bound' OR control.phase<>'restored'
      OR control.accepted_restore_key IS DISTINCT FROM pair.key
      OR control.instance_id::text IS DISTINCT FROM pair.value#>>'{transfer,targetInstance}'
      OR pair.value#>'{history,binding,imported,floors}' IS DISTINCT FROM birbcrew_ts.recovery_sql_authority_floors() THEN
      RAISE EXCEPTION 'Accepted restore history cannot be replaced' USING ERRCODE='23514';
    END IF;
  END LOOP;
  IF changes<>1 THEN RAISE EXCEPTION 'One accepted restore changes at a time' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_acceptance BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.recovery_runs
FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_recovery_acceptance();

CREATE FUNCTION birbcrew_ts.guard_recovery_acceptance_control() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE accepted jsonb;
BEGIN
  IF NEW.accepted_restore_key IS NOT DISTINCT FROM OLD.accepted_restore_key THEN
    IF OLD.accepted_restore_key IS NOT NULL AND (NEW.instance_id<>OLD.instance_id OR NEW.installation_id<>OLD.installation_id) THEN
      RAISE EXCEPTION 'Accepted target identity cannot change without acceptance' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.accepted_restore_key IS NULL OR NEW.phase<>'restored' OR OLD.phase='active' OR NEW.installation_id<>OLD.installation_id
    OR NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Accepted target control requires the trusted held operator' USING ERRCODE='23514';
  END IF;
  SELECT accepted_restores->NEW.accepted_restore_key INTO accepted FROM birbcrew_ts.recovery_runs WHERE generation=NEW.generation;
  IF accepted IS NULL OR accepted#>>'{transfer,targetInstance}'<>NEW.instance_id::text
    OR accepted#>>'{transfer,installationId}'<>NEW.installation_id::text THEN
    RAISE EXCEPTION 'Accepted target control differs from its transfer' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_acceptance_control BEFORE UPDATE ON birbcrew_ts.recovery_control
FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_recovery_acceptance_control();

CREATE FUNCTION birbcrew_ts.retain_recovery_acceptance_history() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.recovery_runs WHERE accepted_restores<>'{}'::jsonb) THEN
    RAISE EXCEPTION 'Accepted restore history cannot be truncated or detached' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER recovery_acceptance_no_truncate BEFORE TRUNCATE ON birbcrew_ts.recovery_runs
FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.retain_recovery_acceptance_history();
CREATE TRIGGER recovery_acceptance_control_no_truncate BEFORE TRUNCATE ON birbcrew_ts.recovery_control
FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.retain_recovery_acceptance_history();
CREATE TRIGGER recovery_acceptance_control_no_delete BEFORE DELETE ON birbcrew_ts.recovery_control
FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.retain_recovery_acceptance_history();
