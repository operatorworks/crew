-- A grant is not an execution claim. Root independently reads the actual
-- committed named execution and its live slot before adopting this generation.
CREATE FUNCTION birbcrew_ts.inspect_job_publication_owner(request jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE child birbcrew_ts.job_operations; original birbcrew_ts.job_operations; command birbcrew_ts.job_commands;
  artifact birbcrew_ts.job_artifacts; card birbcrew_ts.job_cards; job birbcrew_ts.coding_jobs; execution birbcrew_ts.job_executions;
  ancestor birbcrew_ts.job_operations; successor birbcrew_ts.job_operations; lineage record; ancestors jsonb:='[]'; selected uuid;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(request,ARRAY['version','kind','ownerId','jobId','previousGeneration','adoptionId','workerId','child','grantDigest'])
    AND request->'version'='2'::jsonb AND request->>'kind'='publication_owner' AND jsonb_typeof(request->'ownerId')='string'
    AND birbcrew_ts.job_read_uuid(request->'jobId') AND birbcrew_ts.job_read_uint(request->'previousGeneration',1,9007199254740990)
    AND birbcrew_ts.job_read_uuid(request->'adoptionId') AND birbcrew_ts.job_read_uuid(request->'workerId')
    AND birbcrew_ts.job_read_keys(request->'child',ARRAY['operationId','attemptId'])
    AND birbcrew_ts.job_read_uuid(request#>'{child,operationId}') AND birbcrew_ts.job_read_uuid(request#>'{child,attemptId}')
    AND birbcrew_ts.job_read_digest(request->'grantDigest'),false) THEN
    RAISE EXCEPTION 'publication owner adoption request is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO child FROM birbcrew_ts.job_operations WHERE owner_id=request->>'ownerId' AND job_id::text=request->>'jobId'
    AND operation_id::text=request#>>'{child,operationId}';
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=child.parent_operation_id;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=child.owner_id AND job_id=child.job_id AND card_id::text=command.payload->>'cardId';
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=child.owner_id AND job_id=child.job_id FOR SHARE;
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE owner_id=child.owner_id AND job_id=child.job_id
    AND generation=(request->>'previousGeneration')::bigint+1 AND worker_id::text=request->>'workerId';
  IF NOT COALESCE(request->'child'=jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id)
    AND child.origin_kind='owner_linked' AND child.backend='broker' AND original.delivered_at IS NOT NULL
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operation_catalog descriptor WHERE descriptor.kind=child.kind
      AND descriptor.descriptor->>'ownerLinkedRecovery'='same_scope' AND descriptor.descriptor_digest=child.prepared_json::jsonb->>'descriptorDigest')
    AND child.linked_permission=birbcrew_ts.job_publication_expected_grant(original,child,artifact,command)
    AND child.linked_permission->>'grantDigest'=request->>'grantDigest' AND original.linked_successor_id=child.operation_id
    AND birbcrew_ts.job_publication_consent_matches(original,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(original,child,artifact.body,command)
    AND ((child.generation IS NULL AND child.state->>'kind'='authorized') OR
      (child.generation=execution.generation AND child.state->>'kind' IN ('dispatched','uncertain','completed')))
    AND job.state->>'desired'='running' AND job.state->>'work' NOT IN ('merged','closed_unmerged')
    AND (job.state#>>'{execution,kind}'='idle' OR (job.state#>>'{execution,kind}'='running'
      AND job.state#>>'{execution,operationId}'=child.operation_id::text AND job.state#>'{execution,generation}'=to_jsonb(execution.generation)))
    AND child.episode_id::text=job.state->>'activeEpisode' AND execution.owner_operation_id=child.operation_id
    AND execution.adoption_id::text=request->>'adoptionId' AND execution.state->>'kind'='active'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_slots slot JOIN birbcrew_ts.job_execution_authority authority
      ON authority.owner_id=execution.owner_id AND authority.job_id=slot.job_id AND authority.generation=slot.generation
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE slot.job_id=execution.job_id AND slot.generation=execution.generation AND slot.worker_id=execution.worker_id
        AND slot.slot=execution.slot AND NOT slot.termination_proven AND authority.phase='active' AND authority.adoption_id=execution.adoption_id AND control.phase='active'
        AND control.installation_id::text=child.linked_permission#>>'{identity,installationId}'
        AND control.instance_id::text=child.linked_permission#>>'{identity,instanceId}')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands pending WHERE pending.owner_id=child.owner_id AND pending.job_id=child.job_id
      AND pending.payload->>'kind' IN ('pause','interrupt','stop') AND pending.receipt#>>'{outcome,kind}'='admitted'),false) THEN
    RAISE EXCEPTION 'publication adoption requires the exact committed live owner execution' USING ERRCODE='55000';
  END IF;
  SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(child.owner_id,child.operation_id);
  IF lineage.leaf_operation_id IS DISTINCT FROM child.operation_id OR birbcrew_ts.job_publication_has_unrelated_hold(child.owner_id,child.job_id,child.operation_id)
    OR birbcrew_ts.job_publication_closed_reads(original) IS DISTINCT FROM artifact.body->'closed'
    OR birbcrew_ts.job_publication_renewal_source(original.owner_id,original.operation_id) IS DISTINCT FROM original.prepared_json::jsonb->'source' THEN
    RAISE EXCEPTION 'publication owner source, closed readers or chain changed' USING ERRCODE='55000';
  END IF;
  IF original.kind<>'push_commit' THEN PERFORM birbcrew_ts.job_publication_renewal_context(original.owner_id,original.operation_id); END IF;
  FOREACH selected IN ARRAY lineage.members LOOP
    EXIT WHEN selected=child.operation_id;
    SELECT * INTO ancestor FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=selected;
    SELECT * INTO successor FROM birbcrew_ts.job_operations WHERE parent_operation_id=selected;
    IF NOT COALESCE(ancestor.state->>'kind'='uncertain' AND ancestor.delivered_at IS NOT NULL AND ancestor.linked_successor_id=successor.operation_id
      AND successor.linked_permission->>'kind'='publication_recovery_grant',false) THEN
      RAISE EXCEPTION 'publication owner has an incomplete ancestor grant' USING ERRCODE='55000';
    END IF;
    ancestors:=ancestors||jsonb_build_array(jsonb_build_object('target',birbcrew_ts.job_read_original_target(ancestor),
      'grantDigest',successor.linked_permission->'grantDigest'));
  END LOOP;
  RETURN jsonb_build_object('version',2,'adoption',request,'identity',child.linked_permission->'identity','grant',child.linked_permission,'ancestors',ancestors);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_publication_owner(jsonb) FROM PUBLIC;
