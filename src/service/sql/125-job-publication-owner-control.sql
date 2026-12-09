-- A partial physical adoption must remain stoppable. This purpose never
-- grants active authority and deliberately does not require runnable material.
CREATE FUNCTION birbcrew_ts.inspect_job_publication_control(scope jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE execution birbcrew_ts.job_executions; child birbcrew_ts.job_operations; original birbcrew_ts.job_operations;
  artifact birbcrew_ts.job_artifacts; command birbcrew_ts.job_commands; adoption jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(scope,ARRAY['jobId','generation']) AND birbcrew_ts.job_read_uuid(scope->'jobId')
    AND birbcrew_ts.job_read_uint(scope->'generation',2,9007199254740991),false) THEN
    RAISE EXCEPTION 'publication control scope is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE job_id::text=scope->>'jobId'
    AND generation::text=scope->>'generation' AND owner_operation_id IS NOT NULL;
  SELECT * INTO child FROM birbcrew_ts.job_operations WHERE owner_id=execution.owner_id AND job_id=execution.job_id AND operation_id=execution.owner_operation_id;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=child.parent_operation_id;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=execution.owner_id AND job_id=execution.job_id FOR SHARE;
  IF NOT COALESCE(execution.state->>'kind' IN ('active','releasing') AND child.origin_kind='owner_linked' AND child.backend='broker'
    AND child.parent_operation_id=original.operation_id AND original.delivered_at IS NOT NULL AND original.state->>'kind'='uncertain'
    AND original.linked_successor_id=child.operation_id AND child.linked_permission->>'kind'='publication_recovery_grant'
    AND child.linked_permission=birbcrew_ts.job_publication_expected_grant(original,child,artifact,command)
    AND ((child.generation IS NULL AND child.state->>'kind' IN ('authorized','cancelled_unstarted'))
      OR (child.generation=execution.generation AND child.state->>'kind' IN ('dispatched','uncertain','completed')))
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_slots slot JOIN birbcrew_ts.job_execution_authority authority
      ON authority.owner_id=execution.owner_id AND authority.job_id=slot.job_id AND authority.generation=slot.generation
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE slot.slot=execution.slot AND slot.job_id=execution.job_id AND slot.generation=execution.generation
        AND slot.worker_id=execution.worker_id AND NOT slot.termination_proven AND authority.adoption_id=execution.adoption_id
        AND control.installation_id::text=child.linked_permission#>>'{identity,installationId}'
        AND control.instance_id::text=child.linked_permission#>>'{identity,instanceId}'),false) THEN
    RAISE EXCEPTION 'publication control requires the exact current committed owner slot' USING ERRCODE='55000';
  END IF;
  adoption:=jsonb_build_object('version',2,'kind','publication_owner','ownerId',execution.owner_id,'jobId',execution.job_id,
    'previousGeneration',execution.generation-1,'adoptionId',execution.adoption_id,'workerId',execution.worker_id,
    'child',jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id),'grantDigest',child.linked_permission->'grantDigest');
  RETURN jsonb_build_object('version',2,'kind','publication_owner_control','scope',scope,'adoption',adoption,
    'identity',child.linked_permission->'identity','grant',child.linked_permission);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_publication_control(jsonb) FROM PUBLIC;
