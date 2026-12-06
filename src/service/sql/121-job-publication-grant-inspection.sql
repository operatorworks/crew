-- The selected chain is the sole additional hold allowed at an applied grant
-- boundary. Successful closed chains do not turn into lifetime SQL holds.
CREATE FUNCTION birbcrew_ts.job_publication_has_unrelated_hold(owner_key text,job_key uuid,selected_key uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE selected_chain record; operation birbcrew_ts.job_operations; other_chain record;
BEGIN
  SELECT * INTO selected_chain FROM birbcrew_ts.job_publication_lineage(owner_key,selected_key);
  FOR operation IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key
    AND state->>'kind' IN ('authorized','reserved','dispatched','uncertain')
    AND NOT (backend='broker' AND kind IN ('push_commit','create_draft_pr','reply_to_pr') AND origin_kind='owner_linked') LOOP
    IF operation.operation_id=ANY(selected_chain.members) THEN CONTINUE; END IF;
    IF operation.backend='broker' AND operation.kind IN ('push_commit','create_draft_pr','reply_to_pr') THEN
      SELECT * INTO other_chain FROM birbcrew_ts.job_publication_lineage(owner_key,operation.operation_id);
      IF other_chain.settled THEN CONTINUE; END IF;
    ELSIF operation.backend='runtime' AND operation.state->>'kind'='uncertain' AND operation.linked_successor_id IS NOT NULL THEN
      CONTINUE; -- Preserve the existing runtime-only permission boundary.
    END IF;
    RETURN true;
  END LOOP;
  RETURN EXISTS(SELECT 1 FROM birbcrew_ts.job_model_segments WHERE owner_id=owner_key AND job_id=job_key AND state->>'kind' IN ('reserved','started'));
END $$;

-- Root calls this on its own connection after owner consent commits. The
-- response is data to compare with real Root closure, never a gate decision.
CREATE FUNCTION birbcrew_ts.inspect_job_publication_grant(request jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; child birbcrew_ts.job_operations; command birbcrew_ts.job_commands;
  artifact birbcrew_ts.job_artifacts; card birbcrew_ts.job_cards; job birbcrew_ts.coding_jobs; descriptor birbcrew_ts.job_operation_catalog;
  lineage record; grant_body jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(request,ARRAY['original','child','commandId','scopeArtifactId','scopeDigest'])
    AND birbcrew_ts.job_read_keys(request->'child',ARRAY['operationId','attemptId'])
    AND birbcrew_ts.job_read_uuid(request#>'{original,operationId}') AND birbcrew_ts.job_read_uuid(request#>'{child,operationId}')
    AND birbcrew_ts.job_read_uuid(request#>'{child,attemptId}') AND birbcrew_ts.job_read_uuid(request->'commandId')
    AND birbcrew_ts.job_read_uuid(request->'scopeArtifactId') AND birbcrew_ts.job_read_digest(request->'scopeDigest'),false) THEN
    RAISE EXCEPTION 'publication grant request is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE operation_id::text=request#>>'{original,operationId}';
  SELECT * INTO child FROM birbcrew_ts.job_operations WHERE owner_id=original.owner_id AND job_id=original.job_id AND operation_id::text=request#>>'{child,operationId}';
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=child.owner_id AND job_id=child.job_id AND card_id::text=command.payload->>'cardId';
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=original.owner_id AND job_id=original.job_id FOR SHARE;
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=child.kind;
  IF NOT COALESCE(request->'original'=birbcrew_ts.job_read_original_target(original)
    AND request->'child'=jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id)
    AND request->>'commandId'=child.owner_command_id::text AND request->>'scopeArtifactId'=child.scope_artifact_id::text
    AND request->>'scopeDigest'=child.scope_digest
    AND original.delivered_at IS NOT NULL AND child.generation IS NULL AND child.state='{"kind":"authorized"}'::jsonb
    AND child.physical_start_nonce IS NULL AND child.delivered_at IS NULL
    AND descriptor.descriptor->>'ownerLinkedRecovery'='same_scope' AND child.prepared_json::jsonb->>'descriptorDigest'=descriptor.descriptor_digest
    AND birbcrew_ts.job_publication_consent_matches(original,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(original,child,artifact.body,command)
    AND job.state->>'desired'='running' AND job.state->>'work' NOT IN ('merged','closed_unmerged')
    AND job.state#>>'{execution,kind}'='idle' AND original.episode_id::text=job.state->>'activeEpisode'
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands pending WHERE pending.owner_id=child.owner_id AND pending.job_id=child.job_id
      AND pending.payload->>'kind' IN ('pause','interrupt','stop') AND pending.receipt#>>'{outcome,kind}'='admitted')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions execution JOIN birbcrew_ts.job_execution_authority authority
      ON authority.owner_id=execution.owner_id AND authority.job_id=execution.job_id AND authority.generation=execution.generation
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE execution.owner_id=original.owner_id AND execution.job_id=original.job_id AND execution.generation=original.generation
        AND execution.state->>'kind'='released' AND authority.phase='quiesced' AND authority.read_sealed
        AND execution.broker_workspace->'identity'=artifact.body#>'{root,identity}' AND control.phase='active'
        AND control.installation_id::text=artifact.body#>>'{root,identity,installationId}'
        AND control.instance_id::text=artifact.body#>>'{root,identity,instanceId}'),false) THEN
    RAISE EXCEPTION 'publication grant requires its committed applied child consent' USING ERRCODE='55000';
  END IF;
  SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(original.owner_id,original.operation_id);
  IF lineage.leaf_operation_id IS DISTINCT FROM child.operation_id
    OR birbcrew_ts.job_publication_has_unrelated_hold(original.owner_id,original.job_id,original.operation_id)
    OR birbcrew_ts.job_publication_closed_reads(original) IS DISTINCT FROM artifact.body->'closed'
    OR birbcrew_ts.job_publication_renewal_source(original.owner_id,original.operation_id) IS DISTINCT FROM original.prepared_json::jsonb->'source' THEN
    RAISE EXCEPTION 'publication grant source, closure or holding chain changed' USING ERRCODE='55000';
  END IF;
  IF original.kind<>'push_commit' THEN PERFORM birbcrew_ts.job_publication_renewal_context(original.owner_id,original.operation_id); END IF;
  grant_body:=birbcrew_ts.job_publication_expected_grant(original,child,artifact,command);
  IF octet_length(birbcrew_ts.job_preparation_canonical(grant_body))>8192 OR octet_length(grant_body::text)>8192 THEN
    RAISE EXCEPTION 'publication grant exceeds its retained bound' USING ERRCODE='55000';
  END IF;
  RETURN jsonb_build_object('version',1,'grant',grant_body,'reviewedScope',artifact.body->'root');
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_has_unrelated_hold(text,uuid,uuid),birbcrew_ts.inspect_job_publication_grant(jsonb) FROM PUBLIC;
