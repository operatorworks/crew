-- Current named execution is separate from preview and applied-grant phases.
-- Historical producer generations are never rewritten to invent an active one.
CREATE FUNCTION birbcrew_ts.require_job_publication_named_preparation(child birbcrew_ts.job_operations,execution_generation bigint)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE saved birbcrew_ts.job_operations; execution birbcrew_ts.job_executions; request jsonb;
BEGIN
  SELECT * INTO saved FROM birbcrew_ts.job_operations WHERE owner_id=child.owner_id AND job_id=child.job_id AND operation_id=child.operation_id;
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE owner_id=child.owner_id AND job_id=child.job_id
    AND generation=execution_generation AND owner_operation_id=child.operation_id AND state->>'kind'='active';
  IF NOT COALESCE(child.origin_kind='owner_linked' AND child.backend='broker' AND child.capability='remote_write'
    AND child.kind IN ('push_commit','create_draft_pr','reply_to_pr') AND child.physical_start_protocol='sql_nonce_v1'
    AND saved.state->>'kind' IN ('authorized','dispatched') AND (saved.generation IS NULL OR saved.generation=execution_generation)
    AND ((child.generation IS NULL AND child.state->>'kind'='authorized') OR
      (child.generation=execution_generation AND child.state->>'kind'='dispatched'))
    AND ROW(child.episode_id,child.attempt_id,child.kind,child.input,child.input_digest,child.backend,child.capability,child.prepared_json,
      child.origin_kind,child.owner_command_id,child.parent_operation_id,child.scope_artifact_id,child.scope_digest,child.cleanup_digest,child.linked_permission)
      IS NOT DISTINCT FROM ROW(saved.episode_id,saved.attempt_id,saved.kind,saved.input,saved.input_digest,saved.backend,saved.capability,saved.prepared_json,
        saved.origin_kind,saved.owner_command_id,saved.parent_operation_id,saved.scope_artifact_id,saved.scope_digest,saved.cleanup_digest,saved.linked_permission)
    AND saved.prepared_digest=birbcrew_ts.job_prepared_digest(child.prepared_json)
    AND child.linked_permission->>'preparedDigest'=saved.prepared_digest
    AND execution.broker_workspace->'identity'=child.linked_permission->'identity'
    AND execution.broker_workspace->'workspaceLeaseDigest'=child.prepared_json::jsonb->'workspaceLeaseDigest',false) THEN
    RAISE EXCEPTION 'publication start requires its immutable preparation and named current workspace' USING ERRCODE='23514';
  END IF;
  request:=jsonb_build_object('version',2,'kind','publication_owner','ownerId',execution.owner_id,'jobId',execution.job_id,
    'previousGeneration',execution.generation-1,'adoptionId',execution.adoption_id,'workerId',execution.worker_id,
    'child',jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id),'grantDigest',child.linked_permission->'grantDigest');
  PERFORM birbcrew_ts.inspect_job_publication_owner(request);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_job_publication_named_preparation(birbcrew_ts.job_operations,bigint) FROM PUBLIC;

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
  IF NEW.origin_kind='owner_linked' AND NEW.backend='broker' THEN
    IF bind AND NOT first_start THEN
      PERFORM birbcrew_ts.require_job_publication_owner_consent(NEW);
    ELSIF first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_job_publication_named_preparation(NEW,NEW.generation);
    END IF;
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
