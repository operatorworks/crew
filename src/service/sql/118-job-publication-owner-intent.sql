-- Consent creates generation-free journal intent. Root permission and the
-- existing named execution/start boundaries remain separate requirements.
CREATE FUNCTION birbcrew_ts.require_job_publication_owner_consent(child birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; command birbcrew_ts.job_commands; artifact birbcrew_ts.job_artifacts;
  card birbcrew_ts.job_cards; job birbcrew_ts.coding_jobs; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=child.owner_id AND job_id=child.job_id FOR UPDATE;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=child.parent_operation_id;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=child.owner_id AND job_id=child.job_id AND command_id=child.owner_command_id;
  SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=child.owner_id AND job_id=child.job_id AND artifact_id=child.scope_artifact_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=child.owner_id AND job_id=child.job_id AND card_id::text=command.payload->>'cardId';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=child.kind;
  IF NOT COALESCE(child.generation IS NULL AND child.state='{"kind":"authorized"}'::jsonb AND child.linked_permission IS NULL
    AND child.physical_start_nonce IS NULL AND child.delivered_at IS NULL AND original.delivered_at IS NULL
    AND descriptor.descriptor->>'ownerLinkedRecovery'='same_scope'
    AND child.prepared_json::jsonb->>'descriptorDigest'=descriptor.descriptor_digest
    AND birbcrew_ts.job_publication_consent_matches(original,artifact,command,card)
    AND birbcrew_ts.job_publication_child_material_matches(original,child,artifact.body,command)
    AND job.state->>'desired'<>'stopped' AND job.state->>'work' NOT IN ('merged','closed_unmerged')
    AND job.state#>>'{execution,kind}'='recovery_required' AND job.state#>>'{execution,operationId}'=original.operation_id::text
    AND (job.state->>'revision')::bigint=(card.body->>'jobRevision')::bigint+1
    AND original.episode_id::text=job.state->>'activeEpisode'
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation WHERE operation.parent_operation_id=original.operation_id)
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands pending WHERE pending.owner_id=child.owner_id AND pending.job_id=child.job_id
      AND pending.payload->>'kind'='stop' AND pending.receipt#>>'{outcome,kind}'='admitted')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority authority JOIN birbcrew_ts.job_executions execution
      ON execution.owner_id=authority.owner_id AND execution.job_id=authority.job_id AND execution.generation=authority.generation
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE authority.owner_id=original.owner_id AND authority.job_id=original.job_id AND authority.generation=original.generation
        AND authority.phase='quiesced' AND authority.read_sealed AND execution.state->>'kind'='released'
        AND execution.broker_workspace->'identity'=artifact.body#>'{root,identity}' AND control.phase='active'
        AND control.installation_id::text=artifact.body#>>'{root,identity,installationId}'
        AND control.instance_id::text=artifact.body#>>'{root,identity,instanceId}'),false) THEN
    RAISE EXCEPTION 'publication intent requires the exact current applied owner consent' USING ERRCODE='23514';
  END IF;
  IF birbcrew_ts.job_publication_closed_reads(original) IS DISTINCT FROM artifact.body->'closed'
    OR birbcrew_ts.job_publication_renewal_source(original.owner_id,original.operation_id) IS DISTINCT FROM original.prepared_json::jsonb->'source' THEN
    RAISE EXCEPTION 'publication consent source or closure changed' USING ERRCODE='23514';
  END IF;
  IF original.kind<>'push_commit' THEN PERFORM birbcrew_ts.job_publication_renewal_context(original.owner_id,original.operation_id); END IF;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_job_publication_owner_consent(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_operation_origin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent birbcrew_ts.job_operations; command birbcrew_ts.job_commands; artifact birbcrew_ts.job_artifacts;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.owner_id,NEW.job_id,NEW.episode_id,NEW.native_call_id,NEW.kind,NEW.operation_id,
      NEW.attempt_id,NEW.input,NEW.input_digest,NEW.origin_kind,NEW.owner_command_id,NEW.parent_operation_id,
      NEW.scope_artifact_id,NEW.scope_digest,NEW.cleanup_digest)
    IS DISTINCT FROM ROW(OLD.owner_id,OLD.job_id,OLD.episode_id,OLD.native_call_id,OLD.kind,OLD.operation_id,
      OLD.attempt_id,OLD.input,OLD.input_digest,OLD.origin_kind,OLD.owner_command_id,OLD.parent_operation_id,
      OLD.scope_artifact_id,OLD.scope_digest,OLD.cleanup_digest) THEN
    RAISE EXCEPTION 'immutable operation identity' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND NEW.generation IS DISTINCT FROM OLD.generation AND NOT
    (OLD.origin_kind='owner_linked' AND OLD.generation IS NULL AND OLD.state->>'kind'='authorized'
      AND NEW.generation IS NOT NULL AND NEW.state->>'kind'='dispatched') THEN
    RAISE EXCEPTION 'immutable assigned generation' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND NEW.state IS DISTINCT FROM OLD.state AND EXISTS
    (SELECT 1 FROM birbcrew_ts.job_operations WHERE parent_operation_id=OLD.operation_id) THEN
    RAISE EXCEPTION 'linked predecessor remains unknown' USING ERRCODE='23514';
  END IF;
  IF NEW.origin_kind='owner_linked' AND TG_OP='INSERT' THEN
    IF NEW.backend='broker' THEN
      PERFORM birbcrew_ts.require_job_publication_owner_consent(NEW);
      RETURN NEW;
    END IF;
    SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND operation_id=NEW.parent_operation_id;
    SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND command_id=NEW.owner_command_id;
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND artifact_id=NEW.scope_artifact_id;
    IF NOT COALESCE(parent.state->>'kind'='uncertain' AND parent.episode_id=NEW.episode_id
      AND parent.kind=NEW.kind AND parent.input=NEW.input AND parent.input_digest=NEW.input_digest
      AND NEW.generation IS NULL AND NEW.state='{"kind":"authorized"}'::jsonb
      AND command.payload->>'kind'='resolveRecovery' AND command.payload->>'disposition'='authorize_linked_operation'
      AND command.payload->'acknowledgePossibleDuplication'='true'::jsonb
      AND command.payload->>'operationId'=parent.operation_id::text
      AND command.payload->>'scopeArtifactId'=NEW.scope_artifact_id::text AND command.payload->>'scopeDigest'=NEW.scope_digest
      AND command.receipt->'outcome'->>'kind'='applied'
      AND artifact.body->>'kind'='linked_operation_scope' AND artifact.body->>'inputDigest'=NEW.input_digest
      AND artifact.body->'request'=NEW.input AND artifact.body->>'cleanupDigest'=NEW.cleanup_digest
      AND artifact.body->>'predecessorOperationId'=parent.operation_id::text,false) THEN
      RAISE EXCEPTION 'linked operation requires exact applied owner consent and scope' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_operation_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE body jsonb; descriptor birbcrew_ts.job_operation_catalog; bind boolean; first_start boolean;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.backend,NEW.capability) IS DISTINCT FROM ROW(OLD.backend,OLD.capability)
      OR (OLD.prepared_json IS NOT NULL AND NEW.prepared_json IS DISTINCT FROM OLD.prepared_json) THEN
      RAISE EXCEPTION 'immutable operation preparation' USING ERRCODE='23514';
    END IF;
    bind := OLD.prepared_json IS NULL AND NEW.prepared_json IS NOT NULL;
    first_start := OLD.state->>'kind' IN ('reserved','authorized') AND NEW.state->>'kind'='dispatched';
    IF bind AND OLD.state->>'kind' NOT IN ('reserved','authorized') THEN
      RAISE EXCEPTION 'historical execution cannot acquire invented preparation' USING ERRCODE='23514';
    END IF;
  ELSE
    bind := true; first_start := false;
  END IF;
  IF TG_OP='UPDATE' AND OLD.state->>'kind'='cancelled' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'cancelled proposals cannot dispatch' USING ERRCODE='23514';
  END IF;
  IF NEW.origin_kind='owner_linked' AND NEW.backend='broker' AND bind AND NOT first_start THEN
    PERFORM birbcrew_ts.require_job_publication_owner_consent(NEW);
    RETURN NEW;
  END IF;
  IF NEW.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_metadata_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='push_commit' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_push_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='commit_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_commit_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='qualify_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_qualification_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='freeze_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_candidate_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='checkout_repository' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_checkout_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.backend='broker' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start THEN
      SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=NEW.kind;
      body := NEW.prepared_json::jsonb;
      IF NOT COALESCE(NEW.kind IN ('read_github_issue','fetch_repository') AND NEW.capability='github_read' AND NEW.physical_start_protocol='sql_nonce_v1'
        AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']
        AND body - ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']='{}'::jsonb
        AND body->'version'='1'::jsonb AND body->>'backend'='broker' AND body->>'kind'=NEW.kind
        AND body->>'descriptorDigest'=descriptor.descriptor_digest
        AND (body->'recipe') - ARRAY['kind','plan']='{}'::jsonb AND NEW.input->>'kind'=NEW.kind
        AND ((NEW.kind='read_github_issue' AND body->'recipe'->>'kind'='read_issue'
          AND body->'recipe'->'plan'=(NEW.input - 'kind'))
          OR (NEW.kind='fetch_repository' AND body->'recipe'->>'kind'='fetch'
          AND NEW.input - ARRAY['kind','repository','branch','transport']='{}'::jsonb
          AND body->'recipe'->'plan'=jsonb_build_object('jobId',NEW.job_id,'operationId',NEW.operation_id,
            'repository',NEW.input->'repository','branch',NEW.input->'branch','transport',NEW.input->'transport')))
        AND NEW.prepared_json=birbcrew_ts.job_preparation_canonical(body)
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings b WHERE b.owner_id=NEW.owner_id AND b.job_id=NEW.job_id
          AND b.revision::text=body->>'bindingRevision' AND b.record->>'scopeDigest'=body->>'authorizationDigest'
          AND b.record->'repository'=body->'recipe'->'plan'->'repository'
          AND (NEW.kind<>'fetch_repository' OR b.record->'transport'=body->'recipe'->'plan'->'transport')
          AND b.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE job_id=NEW.job_id))
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions e WHERE e.owner_id=NEW.owner_id AND e.job_id=NEW.job_id
          AND e.generation=NEW.generation AND e.state->>'kind'='active' AND e.broker_workspace->>'workspaceLeaseDigest'=body->>'workspaceLeaseDigest'),false) THEN
        RAISE EXCEPTION 'broker preparation requires exact repository authority, recipe and workspace' USING ERRCODE='23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF bind OR first_start THEN
    SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=NEW.kind;
    body := NEW.prepared_json::jsonb;
    IF NOT COALESCE(NEW.prepared_json IS NOT NULL AND jsonb_typeof(body)='object'
      AND body ?& ARRAY['version','backend','kind','descriptorDigest']
      AND body - ARRAY['version','backend','kind','descriptorDigest']='{}'::jsonb
      AND body->'version'='1'::jsonb AND body->>'backend'=NEW.backend AND body->>'kind'=NEW.kind
      AND NEW.backend=descriptor.backend AND NEW.capability=descriptor.capability
      AND body->>'descriptorDigest'=descriptor.descriptor_digest
      AND birbcrew_ts.job_prepared_digest(NEW.prepared_json)=birbcrew_ts.job_descriptor_digest(body),false) THEN
      RAISE EXCEPTION 'first dispatch requires exact committed operation preparation' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Delivery permission records the earlier unknown without granting a slot.
CREATE OR REPLACE FUNCTION birbcrew_ts.repository_retained_for_owner(job uuid, execution_generation bigint) RETURNS boolean
LANGUAGE sql STABLE AS $$
 SELECT birbcrew_ts.repository_stopped_for_owner(job,execution_generation) OR EXISTS(
   SELECT 1 FROM birbcrew_ts.job_operations child
   JOIN birbcrew_ts.job_operations parent ON parent.owner_id=child.owner_id AND parent.job_id=child.job_id AND parent.operation_id=child.parent_operation_id
   JOIN birbcrew_ts.job_commands command ON command.owner_id=child.owner_id AND command.job_id=child.job_id AND command.command_id=child.owner_command_id
   JOIN birbcrew_ts.job_recovery_cleanups c ON c.owner_id=child.owner_id AND c.job_id=child.job_id AND c.record->>'cleanupDigest'=child.cleanup_digest
   JOIN birbcrew_ts.job_executions e ON e.owner_id=c.owner_id AND e.job_id=c.job_id AND e.generation=c.generation AND e.worker_id=c.worker_id AND e.state->'cleanup'=c.record
   WHERE parent.job_id=job AND parent.generation=execution_generation AND parent.state->>'kind'='uncertain'
     AND child.origin_kind='owner_linked' AND command.receipt->'outcome'->>'kind'='applied'
     AND command.payload->>'kind'='resolveRecovery' AND command.payload->>'disposition'='authorize_linked_operation'
     AND command.payload->>'operationId'=parent.operation_id::text
     AND command.payload->>'scopeArtifactId'=child.scope_artifact_id::text AND command.payload->>'scopeDigest'=child.scope_digest
     AND command.payload->'acknowledgePossibleDuplication'='true'::jsonb
     AND c.generation>=parent.generation AND e.state->>'kind'='released') OR EXISTS(
   SELECT 1 FROM birbcrew_ts.job_operations child
   JOIN birbcrew_ts.job_operations parent ON parent.owner_id=child.owner_id AND parent.job_id=child.job_id AND parent.operation_id=child.parent_operation_id
   JOIN birbcrew_ts.job_commands command ON command.owner_id=child.owner_id AND command.job_id=child.job_id AND command.command_id=child.owner_command_id
   JOIN birbcrew_ts.job_artifacts artifact ON artifact.owner_id=child.owner_id AND artifact.job_id=child.job_id AND artifact.artifact_id=child.scope_artifact_id
   JOIN birbcrew_ts.job_cards card ON card.owner_id=child.owner_id AND card.job_id=child.job_id AND card.card_id::text=command.payload->>'cardId'
   JOIN birbcrew_ts.job_recovery_cleanups cleanup ON cleanup.owner_id=parent.owner_id AND cleanup.job_id=parent.job_id
     AND cleanup.generation=parent.generation AND cleanup.record->>'cleanupDigest'=child.cleanup_digest
   JOIN birbcrew_ts.job_executions execution ON execution.owner_id=cleanup.owner_id AND execution.job_id=cleanup.job_id
     AND execution.generation=cleanup.generation AND execution.worker_id=cleanup.worker_id AND execution.state->'cleanup'=cleanup.record
   WHERE parent.job_id=job AND parent.generation=execution_generation AND child.backend='broker'
     AND child.origin_kind='owner_linked' AND execution.state->>'kind'='released'
     AND birbcrew_ts.job_publication_consent_matches(parent,artifact,command,card)
     AND birbcrew_ts.job_publication_child_material_matches(parent,child,artifact.body,command))
$$;
