ALTER TABLE birbcrew_ts.job_operations ADD COLUMN push_readback jsonb
  CHECK(push_readback IS NULL OR octet_length(push_readback::text)<=524288);

CREATE FUNCTION birbcrew_ts.job_read_keys(value jsonb, names text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_typeof(value)='object' AND value ?& names AND value-names='{}'::jsonb,false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_uint(value jsonb, minimum bigint, maximum bigint) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN jsonb_typeof(value)='number' AND value::text ~ '^(0|[1-9][0-9]{0,15})$'
    THEN value::text::numeric BETWEEN minimum AND maximum ELSE false END
$$;
CREATE FUNCTION birbcrew_ts.job_read_uuid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_typeof(value)='string' AND ((value#>>'{}') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR value#>>'{}' IN ('00000000-0000-0000-0000-000000000000','ffffffff-ffff-ffff-ffff-ffffffffffff')),false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_digest(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_typeof(value)='string' AND value#>>'{}' ~ '^[a-f0-9]{64}$',false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_inode(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_typeof(value)='string' AND value#>>'{}' ~ '^[1-9][0-9]{0,19}$',false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_time(value jsonb) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE text_value text; parsed timestamptz;
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'string' THEN RETURN NULL; END IF;
  text_value:=value#>>'{}';
  IF text_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' THEN RETURN NULL; END IF;
  parsed:=text_value::timestamptz;
  IF to_char(parsed AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>text_value THEN RETURN NULL; END IF;
  RETURN parsed;
EXCEPTION WHEN data_exception THEN RETURN NULL;
END $$;

CREATE FUNCTION birbcrew_ts.job_push_read_base_authority(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(operation.kind='push_commit' AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.state->>'kind' IN ('dispatched','uncertain') AND operation.delivered_at IS NULL AND operation.linked_successor_id IS NULL
    AND operation.physical_start_nonce IS NOT NULL AND operation.prepared_json::jsonb->'version'='3'::jsonb AND EXISTS(
      SELECT 1 FROM birbcrew_ts.coding_jobs job JOIN birbcrew_ts.job_execution_authority authority
        ON authority.owner_id=job.owner_id AND authority.job_id=job.job_id
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      JOIN birbcrew_ts.job_repository_bindings binding ON binding.owner_id=job.owner_id AND binding.job_id=job.job_id
      JOIN birbcrew_ts.job_executions execution ON execution.owner_id=job.owner_id AND execution.job_id=job.job_id AND execution.generation=authority.generation
      JOIN birbcrew_ts.job_recovery_cleanups cleanup ON cleanup.owner_id=execution.owner_id AND cleanup.job_id=execution.job_id
        AND cleanup.generation=execution.generation AND cleanup.worker_id=execution.worker_id
      WHERE job.owner_id=operation.owner_id AND job.job_id=operation.job_id AND job.state->>'desired'='running'
        AND job.state->'execution'->>'kind'='recovery_required' AND job.state->'execution'->>'operationId'=operation.operation_id::text
        AND authority.generation=operation.generation AND authority.phase='quiesced' AND NOT authority.read_sealed
        AND authority.read_installation_epoch=control.read_epoch AND control.phase='active'
        AND control.installation_id=operation.physical_start_installation_id AND control.instance_id=operation.physical_start_instance_id
        AND execution.state->>'kind'='released' AND execution.state->'cleanup'=cleanup.record
        AND binding.revision::text=operation.prepared_json::jsonb->>'bindingRevision' AND binding.revision=authority.read_binding_revision
        AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=job.job_id AND newer.revision>binding.revision)
        AND binding.record->'scopeDigest'=operation.prepared_json::jsonb->'authorizationDigest'
        AND binding.record->'repository'=operation.prepared_json::jsonb->'recipe'->'plan'->'repository'
        AND binding.record->'transport'=operation.prepared_json::jsonb->'recipe'->'plan'->'transport'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_timestamp(value timestamptz) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT to_jsonb(to_char(value AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
$$;
CREATE FUNCTION birbcrew_ts.job_read_actor(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['bootId','pid','birth']) AND birbcrew_ts.job_read_uuid(value->'bootId')
    AND birbcrew_ts.job_read_uint(value->'pid',1,4194304) AND jsonb_typeof(value->'birth')='string'
    AND value->>'birth' ~ '^[0-9]{1,20}$',false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_handle(value jsonb, mode text, lease text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE views jsonb; name text;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','attemptId','nonce','resourcePolicyDigest','workspaceLeaseDigest','views',
    'deadlineNs','supervisor','worker','credentialUid','cgroupInode']) AND value->'version'='1'::jsonb
    AND birbcrew_ts.job_read_uuid(value->'attemptId') AND birbcrew_ts.job_read_digest(value->'nonce')
    AND birbcrew_ts.job_read_digest(value->'resourcePolicyDigest') AND birbcrew_ts.job_read_digest(value->'workspaceLeaseDigest')
    AND value->>'workspaceLeaseDigest'=lease AND birbcrew_ts.job_read_inode(value->'deadlineNs')
    AND birbcrew_ts.job_read_inode(value->'cgroupInode') AND birbcrew_ts.job_read_uint(value->'credentialUid',1000,60000)
    AND birbcrew_ts.job_read_actor(value->'supervisor') AND birbcrew_ts.job_read_actor(value->'worker')
    AND value->'supervisor'->'bootId'=value->'worker'->'bootId' AND value->'supervisor'->'pid'<>value->'worker'->'pid',false) THEN RETURN false; END IF;
  views:=value->'views';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(views,ARRAY['layout','mode','device','projectId','hardBytes','hardInodes','rootInode','workInode','homeInode','tmpInode','outputInode'])
    AND views->>'layout'='private_quota_v1' AND views->>'mode'=mode
    AND birbcrew_ts.job_read_uint(views->'projectId',1000000,2147483647) AND birbcrew_ts.job_read_uint(views->'hardBytes',1048576,5368709120)
    AND birbcrew_ts.job_read_uint(views->'hardInodes',16,1000000),false) THEN RETURN false; END IF;
  FOREACH name IN ARRAY ARRAY['device','rootInode','workInode','homeInode','tmpInode','outputInode'] LOOP
    IF NOT birbcrew_ts.job_read_inode(views->name) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
CREATE FUNCTION birbcrew_ts.job_read_scope_death(value jsonb, identity jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE actor jsonb; processes jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','attemptId','bootId','cgroupInode','observedBy','observedAt','procsEmpty','populated',
    'observedProcesses','observedProcessesGone','evidenceDigest']) AND value->'version'='1'::jsonb
    AND value->'attemptId'=identity->'attemptId' AND value->'bootId'=identity->'bootId'
    AND value->'cgroupInode'=identity->'cgroupInode' AND birbcrew_ts.job_read_actor(value->'observedBy')
    AND value->'observedBy'->'bootId'=value->'bootId' AND birbcrew_ts.job_read_time(value->'observedAt') IS NOT NULL
    AND value->'procsEmpty'='true'::jsonb AND value->'populated'='false'::jsonb AND value->'observedProcessesGone'='true'::jsonb
    AND birbcrew_ts.job_read_digest(value->'evidenceDigest') AND value->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(
      birbcrew_ts.job_preparation_canonical(value-'evidenceDigest')) AND jsonb_typeof(value->'observedProcesses')='array',false) THEN RETURN false; END IF;
  processes:=value->'observedProcesses';
  IF jsonb_array_length(processes)>128 THEN RETURN false; END IF;
  IF (SELECT count(DISTINCT item->'pid') FROM jsonb_array_elements(processes) item)<>jsonb_array_length(processes) THEN RETURN false; END IF;
  FOR actor IN SELECT * FROM jsonb_array_elements(processes) LOOP
    IF NOT COALESCE(birbcrew_ts.job_read_actor(actor) AND actor->'bootId'=value->'bootId',false) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
CREATE FUNCTION birbcrew_ts.job_read_death(value jsonb, handle jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_read_scope_death(value,jsonb_build_object('attemptId',handle->'attemptId',
    'bootId',handle->'supervisor'->'bootId','cgroupInode',handle->'cgroupInode'))
    AND value->'observedProcesses' @> jsonb_build_array(handle->'supervisor',handle->'worker'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_exit(value jsonb, allow_unobserved boolean) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(CASE value->>'kind'
    WHEN 'exit' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','code']) AND birbcrew_ts.job_read_uint(value->'code',0,255)
    WHEN 'signal' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','signal']) AND birbcrew_ts.job_read_uint(value->'signal',1,64)
    WHEN 'unobserved' THEN allow_unobserved AND value='{"kind":"unobserved"}'::jsonb ELSE false END,false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_original_target(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT birbcrew_ts.job_physical_start_receipt(operation)-ARRAY['version','nonce','installationId','instanceId','catalogDigest','claimedAt']
$$;

-- Derive original history from the immutable, already joined cleanup record.
-- An application-supplied remote answer can never replace this physical input.
CREATE FUNCTION birbcrew_ts.job_push_original_history(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE entries jsonb; attempt jsonb; phase jsonb; proof jsonb; prepared jsonb;
BEGIN
  IF NOT COALESCE(operation.kind='push_commit' AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND operation.prepared_json IS NOT NULL,false) THEN RETURN NULL; END IF;
  prepared:=operation.prepared_json::jsonb;
  IF prepared->'version' IS DISTINCT FROM '3'::jsonb THEN RETURN NULL; END IF;
  SELECT jsonb_agg(entry) INTO entries FROM birbcrew_ts.job_recovery_cleanups cleanup
    JOIN birbcrew_ts.job_executions execution ON execution.owner_id=cleanup.owner_id AND execution.job_id=cleanup.job_id
      AND execution.generation=cleanup.generation AND execution.worker_id=cleanup.worker_id
    JOIN birbcrew_ts.job_artifacts artifact ON artifact.owner_id=cleanup.owner_id AND artifact.job_id=cleanup.job_id
      AND artifact.artifact_id::text=cleanup.record->>'attemptsArtifactId'
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(artifact.body->'effects'->'coverage'->'broker'->'registry'->'attempts')='array'
      THEN artifact.body->'effects'->'coverage'->'broker'->'registry'->'attempts' ELSE '[]'::jsonb END) entry
    WHERE cleanup.owner_id=operation.owner_id AND cleanup.job_id=operation.job_id AND cleanup.generation=operation.generation
      AND execution.state->>'kind'='released' AND execution.state->'cleanup'=cleanup.record
      AND artifact.body->>'kind'='recovery_cleanup_effects'
      AND entry->>'operationId'=operation.operation_id::text;
  IF entries IS NULL OR jsonb_array_length(entries)<>1 THEN RETURN NULL; END IF;
  attempt:=entries->0; phase:=attempt->'phase';
  IF NOT COALESCE(attempt-ARRAY['phase','prepared']=birbcrew_ts.job_read_original_target(operation) AND attempt->'prepared'=prepared
    AND phase->>'kind'='uncertain' AND phase->'launch'->>'kind'='spent'
    AND phase->'launch'->'start'=birbcrew_ts.job_physical_start_receipt(operation)
    AND birbcrew_ts.job_read_handle(phase->'launch'->'handle','mutation',prepared->>'workspaceLeaseDigest')
    AND phase->'launch'->'handle'->'attemptId'=to_jsonb(operation.attempt_id)
    AND phase->'launch'->'handle'->'nonce'=to_jsonb(operation.physical_start_nonce)
    AND birbcrew_ts.job_read_death(phase->'death',phase->'launch'->'handle')
    AND (NOT phase ? 'closeObservation' OR birbcrew_ts.job_read_exit(phase->'closeObservation',false)),false) THEN RETURN NULL; END IF;
  proof:=jsonb_build_object('target',birbcrew_ts.job_read_original_target(operation),'handle',phase->'launch'->'handle',
    'start',phase->'launch'->'start','exit',CASE WHEN phase ? 'closeObservation' THEN phase->'closeObservation' ELSE '{"kind":"unobserved"}'::jsonb END,
    'death',phase->'death');
  RETURN proof;
END $$;

CREATE FUNCTION birbcrew_ts.job_push_read_permission(value jsonb, operation birbcrew_ts.job_operations, window_data jsonb) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','kind','probeId','ordinal','original','originalEvidenceDigest','plan','bindingRevision',
    'authorizationDigest','workspaceLeaseDigest','installationId','instanceId','readEpoch','installationReadEpoch','reservedAt','claimBy','windowDeadline'])
    AND value->'version'='1'::jsonb AND value->>'kind'='push_readback' AND birbcrew_ts.job_read_uuid(value->'probeId')
    AND value->'probeId'<>to_jsonb(operation.attempt_id) AND birbcrew_ts.job_read_uint(value->'ordinal',1,4)
    AND value->'original'=birbcrew_ts.job_read_original_target(operation)
    AND value->>'originalEvidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data->'original'))
    AND value->'plan'=operation.prepared_json::jsonb->'recipe'->'plan'
    AND value->'bindingRevision'=operation.prepared_json::jsonb->'bindingRevision'
    AND value->'authorizationDigest'=operation.prepared_json::jsonb->'authorizationDigest'
    AND value->'workspaceLeaseDigest'=operation.prepared_json::jsonb->'workspaceLeaseDigest'
    AND value->'installationId'=to_jsonb(operation.physical_start_installation_id)
    AND value->'instanceId'=to_jsonb(operation.physical_start_instance_id)
    AND value->'readEpoch'=window_data->'readEpoch' AND value->'installationReadEpoch'=window_data->'installationReadEpoch'
    AND value->'windowDeadline'=window_data->'deadline'
    AND birbcrew_ts.job_read_time(value->'reservedAt')>=birbcrew_ts.job_read_time(window_data->'openedAt')
    AND birbcrew_ts.job_read_time(value->'claimBy')>birbcrew_ts.job_read_time(value->'reservedAt')
    AND birbcrew_ts.job_read_time(value->'claimBy')<=birbcrew_ts.job_read_time(value->'reservedAt')+interval '150 seconds'
    AND birbcrew_ts.job_read_time(value->'claimBy')+interval '150 seconds'<=birbcrew_ts.job_read_time(window_data->'deadline'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_push_read_start(value jsonb, permission jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['original','probeId','permissionDigest','installationId','instanceId','nonce','version','claimedAt','readEpoch','installationReadEpoch'])
    AND value->'version'='1'::jsonb AND value->'original'=permission->'original' AND value->'probeId'=permission->'probeId'
    AND value->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(permission))
    AND value->'installationId'=permission->'installationId' AND value->'instanceId'=permission->'instanceId'
    AND value->'readEpoch'=permission->'readEpoch' AND value->'installationReadEpoch'=permission->'installationReadEpoch'
    AND birbcrew_ts.job_read_digest(value->'nonce') AND birbcrew_ts.job_read_time(value->'claimedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt')
    AND birbcrew_ts.job_read_time(value->'claimedAt')<birbcrew_ts.job_read_time(permission->'claimBy'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_read_oid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['format','hex']) AND jsonb_typeof(value->'hex')='string'
    AND ((value->>'format'='sha1' AND value->>'hex' ~ '^[a-f0-9]{40}$') OR (value->>'format'='sha256' AND value->>'hex' ~ '^[a-f0-9]{64}$')),false)
$$;
CREATE FUNCTION birbcrew_ts.job_push_read_observation(value jsonb, plan jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(value->>'ref'='refs/heads/codex/crew-'||(plan->>'jobId') AND CASE value->>'kind'
    WHEN 'verified' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','target','ref']) AND value->'target'=plan->'target'
    WHEN 'absent' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','ref'])
    WHEN 'unavailable' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','ref','reason'])
      AND value->>'reason' IN ('transport_unproven','authentication_unproven','workspace_unavailable','malformed_response')
    WHEN 'unchanged' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','observed','ref']) AND birbcrew_ts.job_read_oid(value->'observed')
      AND plan->'expectedOld'<>'null'::jsonb AND value->'observed'=plan->'expectedOld' AND value->'observed'<>plan->'target'
    WHEN 'conflict' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','observed','ref']) AND birbcrew_ts.job_read_oid(value->'observed')
      AND value->'observed'->'format'=plan->'target'->'format' AND value->'observed'<>plan->'target'
      AND (plan->'expectedOld'='null'::jsonb OR value->'observed'<>plan->'expectedOld') ELSE false END,false)
$$;
CREATE FUNCTION birbcrew_ts.job_push_read_receipt(value jsonb, permission jsonb, window_data jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','permission','handle','start','exit','death','outputDigest','observation'])
    AND octet_length(value::text)<=65536 AND value->'version'='1'::jsonb AND value->'permission'=permission
    AND birbcrew_ts.job_push_read_start(value->'start',permission)
    AND birbcrew_ts.job_read_handle(value->'handle','read_only',permission->>'workspaceLeaseDigest')
    AND value->'handle'->'attemptId'=permission->'probeId' AND value->'handle'->'nonce'=value->'start'->'nonce'
    AND value->'handle'->'resourcePolicyDigest'=window_data->'original'->'handle'->'resourcePolicyDigest'
    AND value->'handle'->'credentialUid'=window_data->'original'->'handle'->'credentialUid'
    AND value->'handle'->'supervisor'->'bootId'=window_data->'original'->'handle'->'supervisor'->'bootId'
    AND value->'exit'='{"kind":"exit","code":0}'::jsonb AND birbcrew_ts.job_read_death(value->'death',value->'handle')
    AND birbcrew_ts.job_read_digest(value->'outputDigest') AND birbcrew_ts.job_push_read_observation(value->'observation',permission->'plan'),false)
$$;

CREATE FUNCTION birbcrew_ts.job_push_read_terminal(value jsonb, permission jsonb, window_data jsonb, saved_start jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE receipt jsonb; launch jsonb; handle jsonb; scope jsonb;
BEGIN
  IF NOT birbcrew_ts.job_read_keys(value,ARRAY['kind','receipt']) THEN RETURN false; END IF;
  receipt:=value->'receipt';
  IF value->>'kind'='read' THEN
    RETURN COALESCE(birbcrew_ts.job_push_read_receipt(receipt,permission,window_data) AND saved_start=receipt->'start',false);
  ELSIF value->>'kind'='never_launched' THEN
    RETURN COALESCE(birbcrew_ts.job_read_keys(receipt,ARRAY['version','permission','observedAt','proofDigest']) AND receipt->'version'='1'::jsonb
      AND receipt->'permission'=permission AND birbcrew_ts.job_read_time(receipt->'observedAt') IS NOT NULL AND saved_start='null'::jsonb
      AND receipt->>'proofDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(receipt-'proofDigest')),false);
  ELSIF value->>'kind' IS DISTINCT FROM 'interrupted' THEN RETURN false; END IF;
  IF NOT COALESCE(birbcrew_ts.job_read_keys(receipt,ARRAY['version','permission','launch','exit','death','reason']) AND octet_length(receipt::text)<=65536
    AND receipt->'version'='1'::jsonb AND receipt->'permission'=permission AND birbcrew_ts.job_read_exit(receipt->'exit',true)
    AND receipt->>'reason' IN ('launch_unproven','result_unproven','cancelled','service_restarted'),false) THEN RETURN false; END IF;
  launch:=receipt->'launch';
  IF launch->>'kind'='scoped' THEN
    scope:=launch->'scope';
    RETURN COALESCE(birbcrew_ts.job_read_keys(launch,ARRAY['kind','scope']) AND birbcrew_ts.job_read_keys(scope,ARRAY['attemptId','bootId','credentialUid','cgroupInode'])
      AND scope->'attemptId'=permission->'probeId' AND scope->'bootId'=window_data->'original'->'handle'->'supervisor'->'bootId'
      AND scope->'credentialUid'=window_data->'original'->'handle'->'credentialUid' AND birbcrew_ts.job_read_inode(scope->'cgroupInode')
      AND birbcrew_ts.job_read_scope_death(receipt->'death',scope) AND saved_start='null'::jsonb,false);
  END IF;
  handle:=launch->'handle';
  IF NOT COALESCE(birbcrew_ts.job_read_handle(handle,'read_only',permission->>'workspaceLeaseDigest') AND handle->'attemptId'=permission->'probeId'
    AND handle->'resourcePolicyDigest'=window_data->'original'->'handle'->'resourcePolicyDigest'
    AND handle->'credentialUid'=window_data->'original'->'handle'->'credentialUid'
    AND handle->'supervisor'->'bootId'=window_data->'original'->'handle'->'supervisor'->'bootId'
    AND birbcrew_ts.job_read_death(receipt->'death',handle),false) THEN RETURN false; END IF;
  RETURN COALESCE(CASE launch->>'kind'
    WHEN 'gated' THEN birbcrew_ts.job_read_keys(launch,ARRAY['kind','handle']) AND (saved_start='null'::jsonb OR saved_start->'nonce'=handle->'nonce')
    WHEN 'spent' THEN birbcrew_ts.job_read_keys(launch,ARRAY['kind','handle','start']) AND saved_start=launch->'start'
      AND birbcrew_ts.job_push_read_start(launch->'start',permission) AND launch->'start'->'nonce'=handle->'nonce' ELSE false END,false);
END $$;

CREATE FUNCTION birbcrew_ts.job_push_read_window(value jsonb, operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE probe jsonb; permission jsonb; count integer; ordinal integer:=0; pending integer:=0; selected jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','revision','openedAt','deadline','original','readEpoch','installationReadEpoch','probes','closure','verified'])
    AND value->'version'='1'::jsonb AND birbcrew_ts.job_read_uint(value->'revision',1,9007199254740991)
    AND birbcrew_ts.job_read_uint(value->'readEpoch',1,9007199254740991) AND birbcrew_ts.job_read_uint(value->'installationReadEpoch',1,9007199254740991)
    AND birbcrew_ts.job_read_time(value->'openedAt') IS NOT NULL
    AND birbcrew_ts.job_read_time(value->'deadline')=birbcrew_ts.job_read_time(value->'openedAt')+interval '600 seconds'
    AND value->'original'=birbcrew_ts.job_push_original_history(operation) AND jsonb_typeof(value->'probes')='array',false) THEN RETURN false; END IF;
  count:=jsonb_array_length(value->'probes');
  IF count>4 OR (SELECT count(DISTINCT item->'permission'->'probeId') FROM jsonb_array_elements(value->'probes') item)<>count THEN RETURN false; END IF;
  FOR probe IN SELECT * FROM jsonb_array_elements(value->'probes') LOOP
    ordinal:=ordinal+1; permission:=probe->'permission';
    IF NOT COALESCE(birbcrew_ts.job_push_read_permission(permission,operation,value) AND permission->'ordinal'=to_jsonb(ordinal),false) THEN RETURN false; END IF;
    CASE probe->>'kind'
      WHEN 'reserved' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start']) AND probe->'start'='null'::jsonb,false) THEN RETURN false; END IF;
      WHEN 'revoked' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start','revokedAt','reason']) AND probe->'start'='null'::jsonb
          AND probe->>'reason' IN ('expired','control') AND birbcrew_ts.job_read_time(probe->'revokedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt'),false) THEN RETURN false; END IF;
      WHEN 'claimed' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start']) AND birbcrew_ts.job_push_read_start(probe->'start',permission),false) THEN RETURN false; END IF;
      WHEN 'settled' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start','recordedAt','terminal'])
          AND (probe->'start'='null'::jsonb OR birbcrew_ts.job_push_read_start(probe->'start',permission))
          AND birbcrew_ts.job_read_time(probe->'recordedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt')
          AND (probe->'start'='null'::jsonb OR birbcrew_ts.job_read_time(probe->'recordedAt')>=birbcrew_ts.job_read_time(probe->'start'->'claimedAt'))
          AND birbcrew_ts.job_push_read_terminal(probe->'terminal',permission,value,probe->'start'),false) THEN RETURN false; END IF;
      ELSE RETURN false;
    END CASE;
    IF probe->>'kind'<>'settled' THEN pending:=pending+1; IF ordinal<>count THEN RETURN false; END IF; END IF;
    IF value->'verified'<>'null'::jsonb AND probe->'permission'->'probeId'=value->'verified'->'probeId' THEN selected:=probe; END IF;
  END LOOP;
  IF pending>1 THEN RETURN false; END IF;
  IF value->'closure'<>'null'::jsonb AND NOT COALESCE(birbcrew_ts.job_read_keys(value->'closure',ARRAY['reason','closedAt'])
    AND value->'closure'->>'reason' IN ('exhausted','deadline','conflict','paused','stopped','binding_changed','installation_changed','authority_changed')
    AND birbcrew_ts.job_read_time(value->'closure'->'closedAt')>=birbcrew_ts.job_read_time(value->'openedAt'),false) THEN RETURN false; END IF;
  IF value->'verified'<>'null'::jsonb AND NOT COALESCE(birbcrew_ts.job_read_keys(value->'verified',ARRAY['probeId','acceptedAt'])
    AND selected->>'kind'='settled' AND selected->'terminal'->>'kind'='read'
    AND selected->'terminal'->'receipt'->'observation'->>'kind'='verified' AND pending=0
    AND value->'verified'->'acceptedAt'=selected->'recordedAt' AND birbcrew_ts.job_read_time(value->'verified'->'acceptedAt')<birbcrew_ts.job_read_time(value->'deadline')
    AND (value->'closure'='null'::jsonb OR birbcrew_ts.job_read_time(value->'verified'->'acceptedAt')<=birbcrew_ts.job_read_time(value->'closure'->'closedAt')),false) THEN RETURN false; END IF;
  RETURN true;
END $$;

CREATE FUNCTION birbcrew_ts.job_push_read_authority(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT birbcrew_ts.job_push_read_base_authority(operation)
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands WHERE owner_id=operation.owner_id AND job_id=operation.job_id
      AND payload->>'kind'<>'create' AND receipt->'outcome'->>'kind'='admitted')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=operation.job_id AND state->>'kind' IN ('reserved','started'))
$$;
CREATE FUNCTION birbcrew_ts.job_push_read_hold_reason(operation birbcrew_ts.job_operations) RETURNS text LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE desired text; pending text;
BEGIN
  SELECT state->>'desired' INTO desired FROM birbcrew_ts.coding_jobs WHERE owner_id=operation.owner_id AND job_id=operation.job_id;
  SELECT payload->>'kind' INTO pending FROM birbcrew_ts.job_commands WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND payload->>'kind' IN ('pause','stop') AND receipt->'outcome'->>'kind'='admitted'
    ORDER BY CASE payload->>'kind' WHEN 'stop' THEN 0 ELSE 1 END,admission_sequence LIMIT 1;
  IF desired='stopped' OR pending='stop' THEN RETURN 'stopped'; END IF;
  IF desired='paused' OR pending='pause' THEN RETURN 'paused'; END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control control JOIN birbcrew_ts.job_execution_authority authority
    ON authority.owner_id=operation.owner_id AND authority.job_id=operation.job_id
    WHERE control.singleton AND control.phase='active' AND control.installation_id=operation.physical_start_installation_id
      AND control.instance_id=operation.physical_start_instance_id AND control.read_epoch=authority.read_installation_epoch) THEN RETURN 'installation_changed'; END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings binding WHERE binding.owner_id=operation.owner_id AND binding.job_id=operation.job_id
    AND binding.revision::text=operation.prepared_json::jsonb->>'bindingRevision' AND binding.record->'scopeDigest'=operation.prepared_json::jsonb->'authorizationDigest'
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings newer WHERE newer.job_id=operation.job_id AND newer.revision>binding.revision)) THEN RETURN 'binding_changed'; END IF;
  IF NOT birbcrew_ts.job_push_read_base_authority(operation) THEN RETURN 'authority_changed'; END IF;
  RETURN NULL;
END $$;
CREATE FUNCTION birbcrew_ts.job_push_read_due(window_data jsonb) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE count integer; last_probe jsonb; seconds integer;
BEGIN
  IF window_data->'closure' IS DISTINCT FROM 'null'::jsonb OR window_data->'verified' IS DISTINCT FROM 'null'::jsonb THEN RETURN NULL; END IF;
  count:=jsonb_array_length(window_data->'probes');
  IF count=0 THEN RETURN birbcrew_ts.job_read_time(window_data->'openedAt'); END IF;
  last_probe:=window_data->'probes'->(count-1);
  IF last_probe->>'kind' IS DISTINCT FROM 'settled' THEN RETURN NULL; END IF;
  seconds:=CASE count WHEN 1 THEN 10 WHEN 2 THEN 30 WHEN 3 THEN 60 ELSE NULL END;
  RETURN birbcrew_ts.job_read_time(last_probe->'recordedAt')+make_interval(secs=>seconds);
END $$;

CREATE FUNCTION birbcrew_ts.check_job_push_readback() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prior jsonb; value jsonb; old_count integer; new_count integer; old_probe jsonb; probe jsonb; permission jsonb;
  position integer; action text; authority birbcrew_ts.job_execution_authority; at timestamptz; lower_time timestamptz;
  held text; closure_reason text; selected jsonb;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.push_readback IS NOT NULL THEN RAISE EXCEPTION 'readback requires retained original death' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.push_readback IS NOT DISTINCT FROM OLD.push_readback THEN RETURN NEW; END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  at:=clock_timestamp(); lower_time:=date_trunc('milliseconds',statement_timestamp());
  value:=NEW.push_readback; prior:=OLD.push_readback;
  -- NEW's stored generated prepared_digest is not computed in BEFORE triggers.
  -- Identity/preparation are immutable; validate against the retained OLD row.
  IF value IS NULL OR NOT birbcrew_ts.job_push_read_window(value,OLD) THEN
    RAISE EXCEPTION 'invalid bounded push readback journal' USING ERRCODE='23514';
  END IF;
  SELECT * INTO authority FROM birbcrew_ts.job_execution_authority WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id;
  IF prior IS NULL THEN
    IF NOT COALESCE(NEW.state->>'kind'='uncertain' AND OLD.state->>'kind' IN ('dispatched','uncertain')
      AND birbcrew_ts.job_push_read_authority(NEW) AND value->'revision'='1'::jsonb AND value->'probes'='[]'::jsonb
      AND value->'closure'='null'::jsonb AND value->'verified'='null'::jsonb
      AND value->'readEpoch'=to_jsonb(authority.read_epoch) AND value->'installationReadEpoch'=to_jsonb(authority.read_installation_epoch)
      AND birbcrew_ts.job_read_time(value->'openedAt') BETWEEN lower_time AND at,false) THEN
      RAISE EXCEPTION 'readback opening requires current sealed push cleanup' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF value-ARRAY['revision','probes','closure','verified'] IS DISTINCT FROM prior-ARRAY['revision','probes','closure','verified']
    OR (value->>'revision')::bigint<>(prior->>'revision')::bigint+1
    OR value->'closure' IS DISTINCT FROM prior->'closure' OR value->'verified' IS DISTINCT FROM prior->'verified' THEN
    RAISE EXCEPTION 'immutable readback identity, window and accepted history' USING ERRCODE='23514';
  END IF;
  old_count:=jsonb_array_length(prior->'probes'); new_count:=jsonb_array_length(value->'probes');
  held:=birbcrew_ts.job_push_read_hold_reason(NEW);
  selected:=prior->'verified';
  IF new_count<old_count OR new_count>old_count+1 THEN RAISE EXCEPTION 'readback probes are append only' USING ERRCODE='23514'; END IF;
  IF old_count>0 THEN
    FOR position IN 0..old_count-1 LOOP
      IF position<old_count-1 OR new_count>old_count THEN
        IF prior->'probes'->position IS DISTINCT FROM value->'probes'->position THEN
          RAISE EXCEPTION 'immutable prior readback probe' USING ERRCODE='23514';
        END IF;
      END IF;
    END LOOP;
    old_probe:=prior->'probes'->(old_count-1);
  END IF;
  IF new_count>old_count THEN
    action:='reserve'; probe:=value->'probes'->old_count; permission:=probe->'permission';
    IF NOT COALESCE(prior->'closure'='null'::jsonb AND prior->'verified'='null'::jsonb
      AND birbcrew_ts.job_push_read_authority(NEW) AND prior->'readEpoch'=to_jsonb(authority.read_epoch)
      AND birbcrew_ts.job_push_read_due(prior)<=at AND at+interval '150 seconds'<birbcrew_ts.job_read_time(prior->'deadline')
      AND probe->>'kind'='reserved' AND birbcrew_ts.job_read_time(permission->'reservedAt') BETWEEN lower_time AND at
      AND birbcrew_ts.job_read_time(permission->'claimBy')=least(birbcrew_ts.job_read_time(permission->'reservedAt')+interval '150 seconds',
        birbcrew_ts.job_read_time(value->'deadline')-interval '150 seconds'),false) THEN
      RAISE EXCEPTION 'readback reservation is held, early or exhausted' USING ERRCODE='23514';
    END IF;
    -- Stable physical IDs are never another original or another saved probe.
    PERFORM pg_advisory_xact_lock(hashtextextended('crew.push-read:'||(permission->>'probeId'),0));
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE attempt_id=(permission->>'probeId')::uuid)
      OR EXISTS(SELECT 1 FROM birbcrew_ts.job_operations other WHERE other.operation_id<>NEW.operation_id AND other.push_readback @>
        jsonb_build_object('probes',jsonb_build_array(jsonb_build_object('permission',jsonb_build_object('probeId',permission->'probeId'))))) THEN
      RAISE EXCEPTION 'readback physical identity already exists' USING ERRCODE='23514';
    END IF;
  ELSIF old_count>0 AND old_probe IS DISTINCT FROM value->'probes'->(new_count-1) THEN
    probe:=value->'probes'->(new_count-1); permission:=probe->'permission';
    IF permission IS DISTINCT FROM old_probe->'permission' THEN RAISE EXCEPTION 'immutable readback permission' USING ERRCODE='23514'; END IF;
    IF old_probe->>'kind'='reserved' AND probe->>'kind'='claimed' THEN
      action:='claim';
      IF NOT COALESCE(prior->'closure'='null'::jsonb AND prior->'verified'='null'::jsonb AND birbcrew_ts.job_push_read_authority(NEW)
        AND prior->'readEpoch'=to_jsonb(authority.read_epoch) AND at<birbcrew_ts.job_read_time(permission->'claimBy')
        AND at+interval '150 seconds'<=birbcrew_ts.job_read_time(prior->'deadline')
        AND birbcrew_ts.job_read_time(probe->'start'->'claimedAt') BETWEEN lower_time AND at,false) THEN
        RAISE EXCEPTION 'readback gate is sealed, stale or expired' USING ERRCODE='23514';
      END IF;
    ELSIF old_probe->>'kind'='reserved' AND probe->>'kind'='revoked' THEN
      action:='revoke';
      IF NOT COALESCE((held IS NOT NULL OR prior->'closure'<>'null'::jsonb OR at>=birbcrew_ts.job_read_time(permission->'claimBy'))
        AND probe->>'reason'=CASE WHEN at>=birbcrew_ts.job_read_time(permission->'claimBy') THEN 'expired' ELSE 'control' END
        AND birbcrew_ts.job_read_time(probe->'revokedAt') BETWEEN lower_time AND at,false) THEN
        RAISE EXCEPTION 'readback gate must be revoked before negative launch proof' USING ERRCODE='23514';
      END IF;
    ELSIF old_probe->>'kind' IN ('reserved','claimed','revoked') AND probe->>'kind'='settled' THEN
      action:='record';
      IF NOT COALESCE(probe->'start'=old_probe->'start' AND birbcrew_ts.job_read_time(probe->'recordedAt') BETWEEN lower_time AND at
        AND (probe->'terminal'->>'kind'<>'never_launched' OR old_probe->>'kind'='revoked')
        AND (probe->'terminal'->>'kind'<>'read' OR old_probe->>'kind'='claimed'),false) THEN
        RAISE EXCEPTION 'readback settlement requires its original gate and terminal proof' USING ERRCODE='23514';
      END IF;
      IF selected='null'::jsonb AND prior->'closure'='null'::jsonb AND held IS NULL
        AND at<birbcrew_ts.job_read_time(prior->'deadline') AND probe->'terminal'->>'kind'='read'
        AND probe->'terminal'->'receipt'->'observation'->>'kind'='verified' THEN
        selected:=jsonb_build_object('probeId',permission->'probeId','acceptedAt',probe->'recordedAt');
      END IF;
    ELSE RAISE EXCEPTION 'invalid or repeated readback transition' USING ERRCODE='23514'; END IF;
  ELSE action:='refresh'; END IF;
  IF prior->'closure'='null'::jsonb THEN
    closure_reason:=held;
    IF closure_reason IS NULL AND selected='null'::jsonb THEN
      IF at>=birbcrew_ts.job_read_time(prior->'deadline') THEN closure_reason:='deadline';
      ELSIF new_count>0 AND value->'probes'->(new_count-1)->>'kind'='settled' THEN
        IF value->'probes'->(new_count-1)->'terminal'->>'kind'='read'
          AND value->'probes'->(new_count-1)->'terminal'->'receipt'->'observation'->>'kind'='conflict' THEN closure_reason:='conflict';
        ELSIF new_count=4 THEN closure_reason:='exhausted';
        ELSIF greatest(at,birbcrew_ts.job_push_read_due(value))+interval '150 seconds'>=birbcrew_ts.job_read_time(value->'deadline') THEN closure_reason:='deadline'; END IF;
      ELSIF new_count=0 AND at+interval '150 seconds'>=birbcrew_ts.job_read_time(value->'deadline') THEN closure_reason:='deadline'; END IF;
    END IF;
    IF closure_reason IS NOT NULL THEN value:=jsonb_set(value,'{closure}',jsonb_build_object('reason',closure_reason,'closedAt',
      birbcrew_ts.job_read_timestamp(greatest(at,birbcrew_ts.job_read_time(value->'openedAt'),birbcrew_ts.job_read_time(selected->'acceptedAt'))))); END IF;
  END IF;
  value:=jsonb_set(value,'{verified}',selected);
  IF action='refresh' AND value->'closure'=prior->'closure' THEN
    RAISE EXCEPTION 'readback mutation has no progress' USING ERRCODE='23514';
  END IF;
  IF NOT birbcrew_ts.job_push_read_window(value,OLD) THEN RAISE EXCEPTION 'derived readback state is invalid' USING ERRCODE='23514'; END IF;
  NEW.push_readback:=value;
  RETURN NEW;
END $$;
CREATE TRIGGER job_push_readback BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_push_readback();

CREATE FUNCTION birbcrew_ts.close_sealed_job_readbacks() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  UPDATE birbcrew_ts.job_operations operation SET push_readback=jsonb_set(push_readback,'{revision}',to_jsonb((push_readback->>'revision')::bigint+1))
    WHERE operation.owner_id=NEW.owner_id AND operation.job_id=NEW.job_id AND operation.push_readback IS NOT NULL
      AND operation.push_readback->'closure'='null'::jsonb AND birbcrew_ts.job_push_read_hold_reason(operation) IS NOT NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER job_readback_control_closure AFTER UPDATE ON birbcrew_ts.job_execution_authority
  FOR EACH ROW WHEN (OLD.read_epoch IS DISTINCT FROM NEW.read_epoch OR OLD.read_sealed IS DISTINCT FROM NEW.read_sealed)
  EXECUTE FUNCTION birbcrew_ts.close_sealed_job_readbacks();

CREATE FUNCTION birbcrew_ts.lock_job_push_readback(key jsonb) RETURNS birbcrew_ts.job_operations LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(key,ARRAY['ownerId','jobId','operationId']) AND jsonb_typeof(key->'ownerId')='string'
    AND birbcrew_ts.job_read_uuid(key->'jobId') AND birbcrew_ts.job_read_uuid(key->'operationId'),false) THEN
    RAISE EXCEPTION 'readback operation key is invalid' USING ERRCODE='55000';
  END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=key->>'ownerId' AND job_id=(key->>'jobId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'readback operation is unavailable' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE owner_id=key->>'ownerId' AND job_id=(key->>'jobId')::uuid
    AND operation_id=(key->>'operationId')::uuid AND kind='push_commit' AND backend='broker' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'readback operation is unavailable' USING ERRCODE='55000'; END IF;
  RETURN operation;
END $$;

-- One bounded logical tick: open once, refresh a seal, revoke an expired gate,
-- or reserve one due probe. It performs no physical IO and holds no model slot.
CREATE FUNCTION birbcrew_ts.advance_job_push_readback(key jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; authority birbcrew_ts.job_execution_authority; value jsonb; probe jsonb; permission jsonb;
  count integer; at timestamptz; opened jsonb; held text; due timestamptz;
BEGIN
  operation:=birbcrew_ts.lock_job_push_readback(key);
  value:=operation.push_readback;
  at:=clock_timestamp();
  IF value IS NULL THEN
    IF NOT birbcrew_ts.job_push_read_authority(operation) OR birbcrew_ts.job_push_original_history(operation) IS NULL THEN
      RAISE EXCEPTION 'push readback has no current quiesced authority' USING ERRCODE='55000';
    END IF;
    IF operation.state->>'kind'='dispatched' THEN
      UPDATE birbcrew_ts.job_operations SET state='{"kind":"uncertain","reason":"result_unproven"}'::jsonb
        WHERE operation_id=operation.operation_id RETURNING * INTO operation;
    END IF;
    SELECT * INTO authority FROM birbcrew_ts.job_execution_authority WHERE owner_id=operation.owner_id AND job_id=operation.job_id;
    opened:=birbcrew_ts.job_read_timestamp(at);
    value:=jsonb_build_object('version',1,'revision',1,'openedAt',opened,'deadline',birbcrew_ts.job_read_timestamp(birbcrew_ts.job_read_time(opened)+interval '600 seconds'),
      'original',birbcrew_ts.job_push_original_history(operation),'readEpoch',authority.read_epoch,'installationReadEpoch',authority.read_installation_epoch,
      'probes','[]'::jsonb,'closure','null'::jsonb,'verified','null'::jsonb);
    UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
    value:=operation.push_readback;
  END IF;
  count:=jsonb_array_length(value->'probes'); held:=birbcrew_ts.job_push_read_hold_reason(operation);
  IF count>0 THEN
    probe:=value->'probes'->(count-1);
    IF probe->>'kind'='reserved' AND (held IS NOT NULL OR value->'closure'<>'null'::jsonb
      OR at>=birbcrew_ts.job_read_time(probe->'permission'->'claimBy')) THEN
      probe:=jsonb_build_object('kind','revoked','permission',probe->'permission','start','null'::jsonb,'revokedAt',birbcrew_ts.job_read_timestamp(at),
        'reason',CASE WHEN at>=birbcrew_ts.job_read_time(probe->'permission'->'claimBy') THEN 'expired' ELSE 'control' END);
      value:=jsonb_set(value,ARRAY['probes',(count-1)::text],probe);
      value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
      UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
      RETURN operation.push_readback;
    END IF;
  END IF;
  due:=birbcrew_ts.job_push_read_due(value);
  IF value->'closure'='null'::jsonb AND (held IS NOT NULL OR (value->'verified'='null'::jsonb AND
    (at>=birbcrew_ts.job_read_time(value->'deadline') OR (due IS NOT NULL AND greatest(at,due)+interval '150 seconds'>=birbcrew_ts.job_read_time(value->'deadline'))))) THEN
    value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
    UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
    RETURN operation.push_readback;
  END IF;
  IF due IS NULL OR due>at OR NOT birbcrew_ts.job_push_read_authority(operation) THEN RETURN value; END IF;
  SELECT * INTO authority FROM birbcrew_ts.job_execution_authority WHERE owner_id=operation.owner_id AND job_id=operation.job_id;
  permission:=jsonb_build_object('version',1,'kind','push_readback','probeId',gen_random_uuid(),'ordinal',count+1,
    'original',birbcrew_ts.job_read_original_target(operation),'originalEvidenceDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(value->'original')),
    'plan',operation.prepared_json::jsonb->'recipe'->'plan','bindingRevision',operation.prepared_json::jsonb->'bindingRevision',
    'authorizationDigest',operation.prepared_json::jsonb->'authorizationDigest','workspaceLeaseDigest',operation.prepared_json::jsonb->'workspaceLeaseDigest',
    'installationId',operation.physical_start_installation_id,'instanceId',operation.physical_start_instance_id,
    'readEpoch',authority.read_epoch,'installationReadEpoch',authority.read_installation_epoch,'reservedAt',birbcrew_ts.job_read_timestamp(at),
    'claimBy',birbcrew_ts.job_read_timestamp(least(at+interval '150 seconds',birbcrew_ts.job_read_time(value->'deadline')-interval '150 seconds')),
    'windowDeadline',value->'deadline');
  probe:=jsonb_build_object('kind','reserved','permission',permission,'start','null'::jsonb);
  value:=jsonb_set(value,'{probes}',(value->'probes')||jsonb_build_array(probe));
  value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
  UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN operation.push_readback;
END $$;

CREATE FUNCTION birbcrew_ts.claim_job_push_read(request jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; value jsonb; count integer; probe jsonb; permission jsonb; receipt jsonb; at timestamptz;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(request,ARRAY['original','probeId','permissionDigest','installationId','instanceId','nonce'])
    AND birbcrew_ts.job_read_digest(request->'nonce'),false) THEN
    RAISE EXCEPTION 'readback start request is invalid' USING ERRCODE='55000';
  END IF;
  operation:=birbcrew_ts.lock_job_push_readback(jsonb_build_object('ownerId',request->'original'->'ownerId','jobId',request->'original'->'jobId',
    'operationId',request->'original'->'operationId'));
  value:=operation.push_readback;
  IF value IS NULL OR request->'original' IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'readback permission is unavailable' USING ERRCODE='55000';
  END IF;
  SELECT item INTO probe FROM jsonb_array_elements(value->'probes') item WHERE item->'permission'->'probeId'=request->'probeId';
  permission:=probe->'permission';
  IF NOT COALESCE(request->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(permission))
    AND request->'installationId'=permission->'installationId' AND request->'instanceId'=permission->'instanceId',false) THEN
    RAISE EXCEPTION 'readback permission is unproven' USING ERRCODE='55000';
  END IF;
  IF probe->'start'<>'null'::jsonb THEN RETURN jsonb_build_object('kind','spent','receipt',probe->'start'); END IF;
  IF probe->>'kind' IS DISTINCT FROM 'reserved' OR NOT birbcrew_ts.job_push_read_authority(operation) THEN
    RAISE EXCEPTION 'readback gate is unavailable' USING ERRCODE='55000';
  END IF;
  at:=clock_timestamp();
  receipt:=request||jsonb_build_object('version',1,'claimedAt',birbcrew_ts.job_read_timestamp(at),'readEpoch',permission->'readEpoch',
    'installationReadEpoch',permission->'installationReadEpoch');
  probe:=jsonb_build_object('kind','claimed','permission',permission,'start',receipt);
  count:=jsonb_array_length(value->'probes');
  IF probe->'permission'->'probeId' IS DISTINCT FROM value->'probes'->(count-1)->'permission'->'probeId' THEN
    RAISE EXCEPTION 'readback gate is not current' USING ERRCODE='55000';
  END IF;
  value:=jsonb_set(value,ARRAY['probes',(count-1)::text],probe);
  value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
  UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN jsonb_build_object('kind','claimed','receipt',operation.push_readback->'probes'->(count-1)->'start');
END $$;

CREATE FUNCTION birbcrew_ts.record_job_push_readback(key jsonb, terminal jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; value jsonb; probe jsonb; count integer; permission jsonb;
BEGIN
  operation:=birbcrew_ts.lock_job_push_readback(key); value:=operation.push_readback;
  IF value IS NULL THEN RAISE EXCEPTION 'readback journal is unavailable' USING ERRCODE='55000'; END IF;
  count:=jsonb_array_length(value->'probes');
  SELECT item INTO probe FROM jsonb_array_elements(value->'probes') item WHERE item->'permission'->'probeId'=terminal->'receipt'->'permission'->'probeId';
  permission:=probe->'permission';
  IF terminal->'receipt'->'permission' IS DISTINCT FROM permission THEN
    RAISE EXCEPTION 'readback observation has another permission' USING ERRCODE='23514';
  END IF;
  IF probe->>'kind'='settled' THEN
    IF probe->'terminal' IS DISTINCT FROM terminal THEN RAISE EXCEPTION 'immutable readback observation' USING ERRCODE='23514'; END IF;
    RETURN value;
  END IF;
  IF permission IS NULL OR permission->'probeId' IS DISTINCT FROM value->'probes'->(count-1)->'permission'->'probeId' THEN
    RAISE EXCEPTION 'readback observation is not current' USING ERRCODE='23514';
  END IF;
  probe:=jsonb_build_object('kind','settled','permission',permission,'start',probe->'start','recordedAt',birbcrew_ts.job_read_timestamp(clock_timestamp()),'terminal',terminal);
  value:=jsonb_set(value,ARRAY['probes',(count-1)::text],probe);
  value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
  UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN operation.push_readback;
END $$;

DO $$ DECLARE function record;
BEGIN
  FOR function IN SELECT procedure.oid::regprocedure AS signature FROM pg_proc procedure JOIN pg_namespace namespace ON namespace.oid=procedure.pronamespace
    WHERE namespace.nspname='birbcrew_ts' AND (procedure.proname ~ '^(job_read_|job_push_read_)' OR procedure.proname IN
      ('job_push_original_history','lock_job_push_readback','advance_job_push_readback','claim_job_push_read','record_job_push_readback',
       'check_job_push_readback','close_sealed_job_readbacks'))
  LOOP EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',function.signature); END LOOP;
END $$;
