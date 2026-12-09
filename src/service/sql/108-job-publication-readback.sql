-- One operation journal: existing push v1 and compact publication v2.
-- The original write, independently committed reader, and selected result stay
-- separate. Negative remote observations never authorize another write.
CREATE FUNCTION birbcrew_ts.job_publication_read_version(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE WHEN operation.kind='push_commit' AND operation.prepared_json::jsonb->'version'='3'::jsonb THEN '1'::jsonb
    WHEN operation.kind IN ('create_draft_pr','reply_to_pr') AND operation.prepared_json::jsonb->'version'='4'::jsonb
      AND operation.prepared_json::jsonb->>'kind'=operation.kind
      AND operation.prepared_json::jsonb->'recipe'->>'kind'=CASE operation.kind WHEN 'create_draft_pr' THEN 'publication_draft' ELSE 'publication_reply' END
    THEN '2'::jsonb END
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_base_authority(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_publication_read_version(operation) IS NOT NULL AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.state->>'kind' IN ('dispatched','uncertain') AND operation.delivered_at IS NULL AND operation.linked_successor_id IS NULL
    AND operation.physical_start_nonce IS NOT NULL AND EXISTS(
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
        AND binding.record->'transport'=COALESCE(operation.prepared_json::jsonb->'recipe'->'plan'->'transport',operation.prepared_json::jsonb->'source'->'transport')),false)
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_original_history(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE entries jsonb; attempt jsonb; phase jsonb; proof jsonb; prepared jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_publication_read_version(operation) IS NOT NULL AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND operation.prepared_json IS NOT NULL,false) THEN RETURN NULL; END IF;
  prepared:=operation.prepared_json::jsonb;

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
  IF birbcrew_ts.job_publication_read_version(operation)='2'::jsonb AND
    (octet_length(birbcrew_ts.job_preparation_canonical(proof))>24576 OR octet_length(proof::text)>24576) THEN RETURN NULL; END IF;
  RETURN proof;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_metadata_read_permission(value jsonb, operation birbcrew_ts.job_operations, window_data jsonb) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(octet_length(value::text)<=4096 AND octet_length(birbcrew_ts.job_preparation_canonical(value))<=4096 AND birbcrew_ts.job_read_keys(value,ARRAY['version','kind','probeId','ordinal','original','originalEvidenceDigest','planDigest','bindingRevision',
    'authorizationDigest','workspaceLeaseDigest','installationId','instanceId','readEpoch','installationReadEpoch','reservedAt','claimBy','windowDeadline'])
    AND value->'version'='2'::jsonb AND birbcrew_ts.job_publication_read_version(operation)='2'::jsonb AND value->>'kind'=CASE operation.kind WHEN 'create_draft_pr' THEN 'draft_readback' ELSE 'reply_readback' END AND birbcrew_ts.job_read_uuid(value->'probeId')
    AND value->'probeId'<>to_jsonb(operation.attempt_id) AND birbcrew_ts.job_read_uint(value->'ordinal',1,4)
    AND value->'original'=birbcrew_ts.job_read_original_target(operation)
    AND value->>'originalEvidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data->'original'))
    AND value->>'planDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.prepared_json::jsonb->'recipe'->'plan'))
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

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_permission(value jsonb, operation birbcrew_ts.job_operations, window_data jsonb) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE birbcrew_ts.job_publication_read_version(operation)
    WHEN '2'::jsonb THEN birbcrew_ts.job_metadata_read_permission(value,operation,window_data)
    WHEN '1'::jsonb THEN COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','kind','probeId','ordinal','original','originalEvidenceDigest','plan','bindingRevision',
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
    AND birbcrew_ts.job_read_time(value->'claimBy')+interval '150 seconds'<=birbcrew_ts.job_read_time(window_data->'deadline'),false) ELSE false END
$$;

CREATE FUNCTION birbcrew_ts.job_metadata_read_observation(value jsonb, permission jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; expected text;
BEGIN
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id::text=permission->'original'->>'operationId';
  IF NOT COALESCE(FOUND AND birbcrew_ts.job_publication_read_version(operation)='2'::jsonb
    AND permission->'version'='2'::jsonb AND permission->'original'=birbcrew_ts.job_read_original_target(operation)
    AND permission->>'planDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.prepared_json::jsonb->'recipe'->'plan'))
    AND octet_length(value::text)<=7168 AND octet_length(birbcrew_ts.job_preparation_canonical(value))<=7168,false) THEN RETURN false; END IF;
  expected:=CASE operation.kind WHEN 'create_draft_pr' THEN 'publication_draft' ELSE 'publication_reply' END;
  IF permission->>'kind' IS DISTINCT FROM (CASE operation.kind WHEN 'create_draft_pr' THEN 'draft_readback' ELSE 'reply_readback' END) THEN RETURN false; END IF;
  RETURN COALESCE(CASE value->>'kind'
    WHEN 'verified' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','facts']) AND value->'facts'->>'kind'=expected
      AND birbcrew_ts.job_metadata_facts_match(operation.prepared_json::jsonb,value->'facts')
    WHEN 'absent' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind'])
    WHEN 'conflict' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind'])
    WHEN 'unavailable' THEN birbcrew_ts.job_read_keys(value,ARRAY['kind','reason'])
      AND value->>'reason' IN ('transport_unproven','authentication_unproven','malformed_response') ELSE false END,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_receipt(value jsonb, permission jsonb, window_data jsonb) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','permission','handle','start','exit','death','outputDigest','observation'])
    AND octet_length(value::text)<=65536 AND value->'version'=permission->'version' AND permission->'version' IN ('1'::jsonb,'2'::jsonb) AND value->'permission'=permission
    AND birbcrew_ts.job_push_read_start(value->'start',permission)
    AND birbcrew_ts.job_read_handle(value->'handle','read_only',permission->>'workspaceLeaseDigest')
    AND value->'handle'->'attemptId'=permission->'probeId' AND value->'handle'->'nonce'=value->'start'->'nonce'
    AND value->'handle'->'resourcePolicyDigest'=window_data->'original'->'handle'->'resourcePolicyDigest'
    AND value->'handle'->'credentialUid'=window_data->'original'->'handle'->'credentialUid'
    AND value->'handle'->'supervisor'->'bootId'=window_data->'original'->'handle'->'supervisor'->'bootId'
    AND value->'exit'='{"kind":"exit","code":0}'::jsonb AND birbcrew_ts.job_read_death(value->'death',value->'handle')
    AND birbcrew_ts.job_read_digest(value->'outputDigest') AND CASE permission->'version' WHEN '1'::jsonb THEN birbcrew_ts.job_push_read_observation(value->'observation',permission->'plan') ELSE
      octet_length(birbcrew_ts.job_preparation_canonical(value))<=65536 AND birbcrew_ts.job_metadata_read_observation(value->'observation',permission) END,false)
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_terminal(value jsonb, permission jsonb, window_data jsonb, saved_start jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE receipt jsonb; launch jsonb; handle jsonb; scope jsonb;
BEGIN
  IF NOT birbcrew_ts.job_read_keys(value,ARRAY['kind','receipt']) THEN RETURN false; END IF;
  receipt:=value->'receipt';
  IF permission->'version'='2'::jsonb AND octet_length(birbcrew_ts.job_preparation_canonical(receipt))>65536 THEN RETURN false; END IF;
  IF value->>'kind'='read' THEN
    RETURN COALESCE(birbcrew_ts.job_push_read_receipt(receipt,permission,window_data) AND saved_start=receipt->'start',false);
  ELSIF value->>'kind'='never_launched' THEN
    RETURN COALESCE(birbcrew_ts.job_read_keys(receipt,ARRAY['version','permission','observedAt','proofDigest']) AND receipt->'version'=permission->'version' AND permission->'version' IN ('1'::jsonb,'2'::jsonb)
      AND receipt->'permission'=permission AND birbcrew_ts.job_read_time(receipt->'observedAt') IS NOT NULL AND saved_start='null'::jsonb
      AND receipt->>'proofDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(receipt-'proofDigest')),false);
  ELSIF value->>'kind' IS DISTINCT FROM 'interrupted' THEN RETURN false; END IF;
  IF NOT COALESCE(birbcrew_ts.job_read_keys(receipt,ARRAY['version','permission','launch','exit','death','reason']) AND octet_length(receipt::text)<=65536
    AND receipt->'version'=permission->'version' AND permission->'version' IN ('1'::jsonb,'2'::jsonb) AND receipt->'permission'=permission AND birbcrew_ts.job_read_exit(receipt->'exit',true)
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

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_window(value jsonb, operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE probe jsonb; permission jsonb; count integer; ordinal integer:=0; pending integer:=0; selected jsonb;
BEGIN
  IF value->'version'='2'::jsonb AND (octet_length(value::text)>524288 OR octet_length(birbcrew_ts.job_preparation_canonical(value))>524288) THEN RETURN false; END IF;
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','revision','openedAt','deadline','original','readEpoch','installationReadEpoch','probes','closure','verified'])
    AND value->'version'=birbcrew_ts.job_publication_read_version(operation) AND birbcrew_ts.job_read_uint(value->'revision',1,9007199254740991)
    AND birbcrew_ts.job_read_uint(value->'readEpoch',1,9007199254740991) AND birbcrew_ts.job_read_uint(value->'installationReadEpoch',1,9007199254740991)
    AND birbcrew_ts.job_read_time(value->'openedAt') IS NOT NULL
    AND birbcrew_ts.job_read_time(value->'deadline')=birbcrew_ts.job_read_time(value->'openedAt')+interval '600 seconds'
    AND value->'original'=birbcrew_ts.job_push_original_history(operation) AND jsonb_typeof(value->'probes')='array',false) THEN RETURN false; END IF;
  count:=jsonb_array_length(value->'probes');
  IF count>4 OR (SELECT count(DISTINCT item->'permission'->'probeId') FROM jsonb_array_elements(value->'probes') item)<>count THEN RETURN false; END IF;
  FOR probe IN SELECT * FROM jsonb_array_elements(value->'probes') LOOP
    ordinal:=ordinal+1; permission:=probe->'permission';
    IF value->'version'='2'::jsonb AND (octet_length(birbcrew_ts.job_preparation_canonical(probe))>81920 OR octet_length(probe::text)>81920) THEN RETURN false; END IF;
    IF NOT COALESCE(birbcrew_ts.job_push_read_permission(permission,operation,value) AND permission->'ordinal'=to_jsonb(ordinal),false) THEN RETURN false; END IF;
    CASE probe->>'kind'
      WHEN 'reserved' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start']) AND probe->'start'='null'::jsonb,false) THEN RETURN false; END IF;
      WHEN 'revoked' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start','revokedAt','reason']) AND probe->'start'='null'::jsonb
          AND probe->>'reason' IN ('expired','control','withdrawn') AND birbcrew_ts.job_read_time(probe->'revokedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt'),false) THEN RETURN false; END IF;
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

CREATE OR REPLACE FUNCTION birbcrew_ts.lock_job_push_readback(key jsonb) RETURNS birbcrew_ts.job_operations LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(key,ARRAY['ownerId','jobId','operationId']) AND jsonb_typeof(key->'ownerId')='string'
    AND birbcrew_ts.job_read_uuid(key->'jobId') AND birbcrew_ts.job_read_uuid(key->'operationId'),false) THEN
    RAISE EXCEPTION 'readback operation key is invalid' USING ERRCODE='55000';
  END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=key->>'ownerId' AND job_id=(key->>'jobId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'readback operation is unavailable' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations candidate WHERE owner_id=key->>'ownerId' AND job_id=(key->>'jobId')::uuid
    AND operation_id=(key->>'operationId')::uuid AND birbcrew_ts.job_publication_read_version(candidate) IS NOT NULL AND backend='broker' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'readback operation is unavailable' USING ERRCODE='55000'; END IF;
  RETURN operation;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.advance_job_push_readback(key jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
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
    value:=jsonb_build_object('version',birbcrew_ts.job_publication_read_version(operation),'revision',1,'openedAt',opened,'deadline',birbcrew_ts.job_read_timestamp(birbcrew_ts.job_read_time(opened)+interval '600 seconds'),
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
  permission:=jsonb_build_object('version',birbcrew_ts.job_publication_read_version(operation),'kind',CASE operation.kind WHEN 'push_commit' THEN 'push_readback' WHEN 'create_draft_pr' THEN 'draft_readback' ELSE 'reply_readback' END,'probeId',gen_random_uuid(),'ordinal',count+1,
    'original',birbcrew_ts.job_read_original_target(operation),'originalEvidenceDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(value->'original')),
    'bindingRevision',operation.prepared_json::jsonb->'bindingRevision',
    'authorizationDigest',operation.prepared_json::jsonb->'authorizationDigest','workspaceLeaseDigest',operation.prepared_json::jsonb->'workspaceLeaseDigest',
    'installationId',operation.physical_start_installation_id,'instanceId',operation.physical_start_instance_id,
    'readEpoch',authority.read_epoch,'installationReadEpoch',authority.read_installation_epoch,'reservedAt',birbcrew_ts.job_read_timestamp(at),
    'claimBy',birbcrew_ts.job_read_timestamp(least(at+interval '150 seconds',birbcrew_ts.job_read_time(value->'deadline')-interval '150 seconds')),
    'windowDeadline',value->'deadline');
  permission:=permission||CASE birbcrew_ts.job_publication_read_version(operation) WHEN '1'::jsonb THEN
    jsonb_build_object('plan',operation.prepared_json::jsonb->'recipe'->'plan') ELSE
    jsonb_build_object('planDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.prepared_json::jsonb->'recipe'->'plan'))) END;
  probe:=jsonb_build_object('kind','reserved','permission',permission,'start','null'::jsonb);
  value:=jsonb_set(value,'{probes}',(value->'probes')||jsonb_build_array(probe));
  value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
  UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN operation.push_readback;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_push_read(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; original jsonb; probe jsonb;
BEGIN
  original:=target->'original';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['original','probeId','permissionDigest'])
    AND birbcrew_ts.job_read_uuid(target->'probeId') AND birbcrew_ts.job_read_digest(target->'permissionDigest')
    AND birbcrew_ts.job_read_keys(original,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    AND jsonb_typeof(original->'ownerId')='string' AND length(original->>'ownerId') BETWEEN 1 AND 256
    AND birbcrew_ts.job_read_uuid(original->'jobId') AND birbcrew_ts.job_read_uuid(original->'operationId')
    AND birbcrew_ts.job_read_uuid(original->'attemptId') AND birbcrew_ts.job_read_uint(original->'generation',1,9007199254740991)
    AND original->>'backend'='broker' AND birbcrew_ts.job_read_digest(original->'inputDigest')
    AND birbcrew_ts.job_read_digest(original->'preparedDigest'),false) THEN
    RAISE EXCEPTION 'readback inspection target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations candidate WHERE owner_id=original->>'ownerId' AND job_id=(original->>'jobId')::uuid
    AND operation_id=(original->>'operationId')::uuid AND birbcrew_ts.job_publication_read_version(candidate) IS NOT NULL AND backend='broker';
  IF NOT FOUND OR operation.push_readback IS NULL OR original IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'readback inspection target is unavailable' USING ERRCODE='55000';
  END IF;
  SELECT item INTO probe FROM jsonb_array_elements(operation.push_readback->'probes') item
    WHERE item->'permission'->'probeId'=target->'probeId';
  IF NOT COALESCE(target->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')),false) THEN
    RAISE EXCEPTION 'readback inspection permission is unproven' USING ERRCODE='55000';
  END IF;
  RETURN probe;
END $$;

-- Claims, withdrawal, recording and seal triggers keep their existing names,
-- real COMMIT boundary and append-only checks. They consume the validators above.
REVOKE ALL ON FUNCTION birbcrew_ts.job_metadata_read_observation(jsonb,jsonb),
  birbcrew_ts.job_metadata_read_permission(jsonb,birbcrew_ts.job_operations,jsonb) FROM PUBLIC;
