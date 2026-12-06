-- Revalidate the saved intent before allocating another owner generation.
-- A parked child keeps its frozen IDs/grant; current authority may have moved
-- beyond the original, so this is neither preview nor applied-grant admission.
CREATE FUNCTION birbcrew_ts.require_job_publication_pending_child(owner_key text,operation_key uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE child birbcrew_ts.job_operations; original birbcrew_ts.job_operations; artifact birbcrew_ts.job_artifacts;
  command birbcrew_ts.job_commands; card birbcrew_ts.job_cards; job birbcrew_ts.coding_jobs;
BEGIN
  SELECT * INTO child FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND operation_id=operation_key;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=child.parent_operation_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=child.owner_id AND job_id=child.job_id AND card_id::text=command.payload->>'cardId';
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=child.owner_id AND job_id=child.job_id FOR UPDATE;
  IF NOT COALESCE(child.backend='broker' AND child.origin_kind='owner_linked' AND child.generation IS NULL AND child.state->>'kind'='authorized'
    AND original.delivered_at IS NOT NULL AND original.linked_successor_id=child.operation_id
    AND child.linked_permission=birbcrew_ts.job_publication_expected_grant(original,child,artifact,command)
    AND birbcrew_ts.job_publication_consent_matches(original,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(original,child,artifact.body,command)
    AND job.state->>'desired'='running' AND job.state#>>'{execution,kind}'='idle'
    AND job.state->>'work' NOT IN ('waiting_owner','watching_pr','merged','closed_unmerged')
    AND child.episode_id::text=job.state->>'activeEpisode'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operation_catalog descriptor WHERE descriptor.kind=child.kind
      AND descriptor.descriptor->>'ownerLinkedRecovery'='same_scope' AND descriptor.descriptor_digest=child.prepared_json::jsonb->>'descriptorDigest')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority authority JOIN birbcrew_ts.job_executions execution
      ON execution.owner_id=authority.owner_id AND execution.job_id=authority.job_id AND execution.generation=authority.generation
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE authority.owner_id=child.owner_id AND authority.job_id=child.job_id AND authority.phase='quiesced' AND execution.state->>'kind'='released'
        AND control.phase='active' AND control.installation_id::text=child.linked_permission#>>'{identity,installationId}'
        AND control.instance_id::text=child.linked_permission#>>'{identity,instanceId}')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands pending WHERE pending.owner_id=child.owner_id AND pending.job_id=child.job_id
      AND pending.payload->>'kind' IN ('pause','interrupt','stop') AND pending.receipt#>>'{outcome,kind}'='admitted'),false) THEN
    RAISE EXCEPTION 'pending publication is held by current owner control or consent' USING ERRCODE='55000';
  END IF;
  IF birbcrew_ts.job_publication_has_unrelated_hold(child.owner_id,child.job_id,child.operation_id)
    OR birbcrew_ts.job_publication_closed_reads(original) IS DISTINCT FROM artifact.body->'closed'
    OR birbcrew_ts.job_publication_renewal_source(original.owner_id,original.operation_id) IS DISTINCT FROM original.prepared_json::jsonb->'source' THEN
    RAISE EXCEPTION 'pending publication source, closure or holding chain changed' USING ERRCODE='55000';
  END IF;
  IF original.kind<>'push_commit' THEN PERFORM birbcrew_ts.job_publication_renewal_context(original.owner_id,original.operation_id); END IF;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_job_publication_pending_child(text,uuid) FROM PUBLIC;
