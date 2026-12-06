-- Historical owner provenance is independent of current capacity. A released
-- named execution remains a fact; it never grants a new physical launch.
CREATE FUNCTION birbcrew_ts.job_publication_owner_origin(operation birbcrew_ts.job_operations) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE saved birbcrew_ts.job_operations; parent birbcrew_ts.job_operations; artifact birbcrew_ts.job_artifacts;
  command birbcrew_ts.job_commands; card birbcrew_ts.job_cards;
BEGIN
  SELECT * INTO saved FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND operation_id=operation.operation_id;
  IF NOT COALESCE(operation.origin_kind='owner_linked' AND operation.backend='broker'
    AND operation.kind IN ('push_commit','create_draft_pr','reply_to_pr') AND operation.generation IS NOT NULL
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.physical_start_nonce IS NOT NULL
    AND ROW(operation.episode_id,operation.attempt_id,operation.kind,operation.generation,operation.input,operation.input_digest,operation.backend,
      operation.capability,operation.prepared_json,operation.origin_kind,operation.owner_command_id,operation.parent_operation_id,
      operation.scope_artifact_id,operation.scope_digest,operation.cleanup_digest,operation.linked_permission,operation.physical_start_nonce)
      IS NOT DISTINCT FROM ROW(saved.episode_id,saved.attempt_id,saved.kind,saved.generation,saved.input,saved.input_digest,saved.backend,
        saved.capability,saved.prepared_json,saved.origin_kind,saved.owner_command_id,saved.parent_operation_id,
        saved.scope_artifact_id,saved.scope_digest,saved.cleanup_digest,saved.linked_permission,saved.physical_start_nonce),false) THEN RETURN false; END IF;
  SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE owner_id=saved.owner_id AND job_id=saved.job_id AND operation_id=saved.parent_operation_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=saved.owner_id AND job_id=saved.job_id AND artifact_id=saved.scope_artifact_id;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=saved.owner_id AND job_id=saved.job_id AND command_id=saved.owner_command_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=saved.owner_id AND job_id=saved.job_id AND card_id::text=command.payload->>'cardId';
  RETURN COALESCE(parent.delivered_at IS NOT NULL AND parent.linked_successor_id=saved.operation_id
    AND saved.linked_permission=birbcrew_ts.job_publication_expected_grant(parent,saved,artifact,command)
    AND birbcrew_ts.job_publication_consent_matches(parent,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(parent,saved,artifact.body,command)
    AND saved.physical_start_installation_id::text=saved.linked_permission#>>'{identity,installationId}'
    AND saved.physical_start_instance_id::text=saved.linked_permission#>>'{identity,instanceId}'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions execution WHERE execution.owner_id=saved.owner_id AND execution.job_id=saved.job_id
      AND execution.generation=saved.generation AND execution.owner_operation_id=saved.operation_id
      AND execution.broker_workspace->'identity'=saved.linked_permission->'identity'
      AND execution.broker_workspace->'workspaceLeaseDigest'=saved.prepared_json::jsonb->'workspaceLeaseDigest'),false);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_owner_origin(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_base_authority(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_publication_read_version(operation) IS NOT NULL AND (operation.origin_kind='native' OR birbcrew_ts.job_publication_owner_origin(operation)) AND operation.backend='broker'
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
  IF NOT COALESCE(birbcrew_ts.job_publication_read_version(operation) IS NOT NULL AND (operation.origin_kind='native' OR birbcrew_ts.job_publication_owner_origin(operation)) AND operation.backend='broker'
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

CREATE OR REPLACE FUNCTION birbcrew_ts.job_reconciled_push_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE window_data jsonb; probe jsonb; evidence jsonb; facts jsonb;
BEGIN
  window_data:=operation.push_readback; evidence:=completion->'evidence';
  IF NOT COALESCE(operation.kind='push_commit' AND (operation.origin_kind='native' OR birbcrew_ts.job_publication_owner_origin(operation)) AND operation.backend='broker'
    AND operation.prepared_json::jsonb->'version'='3'::jsonb AND operation.physical_start_nonce IS NOT NULL
    AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence'])
    AND completion->>'kind'='completed' AND completion->'version'='3'::jsonb
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','kind','original','read'])
    AND evidence->>'backend'='broker' AND evidence->>'kind'='push_readback'
    AND birbcrew_ts.job_push_read_window(window_data,operation) AND window_data->'verified'<>'null'::jsonb
    AND evidence->'original'=window_data->'original',false) THEN RETURN false; END IF;
  SELECT item INTO probe FROM jsonb_array_elements(window_data->'probes') item
    WHERE item->'permission'->'probeId'=window_data->'verified'->'probeId';
  IF NOT COALESCE(probe->>'kind'='settled' AND probe->'terminal'->>'kind'='read'
    AND probe->'terminal'->'receipt'=evidence->'read' AND evidence->'read'->'observation'->>'kind'='verified'
    AND birbcrew_ts.job_push_read_receipt(evidence->'read',probe->'permission',window_data),false) THEN RETURN false; END IF;
  facts:=jsonb_build_object('kind','push','target',evidence->'read'->'observation'->'target','ref',evidence->'read'->'observation'->'ref',
    'readback',evidence->'read'->'observation');
  RETURN COALESCE(birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError'])
    AND completion->'result'->'isError'='false'::jsonb AND jsonb_typeof(completion->'result'->'text')='string'
    AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_reconciled_publication_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE window_data jsonb; probe jsonb; evidence jsonb; facts jsonb;
BEGIN
  window_data:=operation.push_readback; evidence:=completion->'evidence';
  IF NOT COALESCE(birbcrew_ts.job_publication_read_version(operation)='2'::jsonb AND (operation.origin_kind='native' OR birbcrew_ts.job_publication_owner_origin(operation)) AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence'])
    AND completion->>'kind'='completed' AND completion->'version'='4'::jsonb
    AND octet_length(completion::text)<=114688 AND octet_length(birbcrew_ts.job_preparation_canonical(completion))<=114688
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','kind','original','read']) AND evidence->>'backend'='broker' AND evidence->>'kind'='publication_readback'
    AND window_data->'version'='2'::jsonb AND birbcrew_ts.job_push_read_window(window_data,operation) AND window_data->'verified'<>'null'::jsonb
    AND evidence->'original'=window_data->'original',false) THEN RETURN false; END IF;
  SELECT item INTO probe FROM jsonb_array_elements(window_data->'probes') item
    WHERE item->'permission'->'probeId'=window_data->'verified'->'probeId';
  IF NOT COALESCE(probe->>'kind'='settled' AND probe->'terminal'->>'kind'='read'
    AND probe->'terminal'->'receipt'=evidence->'read' AND evidence->'read'->'version'='2'::jsonb
    AND evidence->'read'->'observation'->>'kind'='verified'
    AND birbcrew_ts.job_push_read_receipt(evidence->'read',probe->'permission',window_data),false) THEN RETURN false; END IF;
  facts:=evidence->'read'->'observation'->'facts';
  RETURN COALESCE(birbcrew_ts.job_metadata_facts_match(operation.prepared_json::jsonb,facts)
    AND facts->>'kind'=CASE operation.kind WHEN 'create_draft_pr' THEN 'publication_draft' ELSE 'publication_reply' END
    AND birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError']) AND completion->'result'->'isError'='false'::jsonb
    AND octet_length((completion->'result')::text)<=16384 AND octet_length(birbcrew_ts.job_preparation_canonical(completion->'result'))<=16384
    AND jsonb_typeof(completion->'result'->'text')='string' AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;
