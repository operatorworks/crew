-- Checkout is an independent runtime operation with an original SQL nonce.
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('checkout_repository',
'{"version":1,"name":"checkout_repository","backend":"runtime","capability":"workspace_write","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"b9fbd9eea80433bda8a3cb4c4cfaefcb838e20e557e63aa3fbd14fca5ef4fea3"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

-- Called again by the physical nonce transition. That claim already holds the
-- job lock, so owner control/binding changes cannot race the original grant.
CREATE FUNCTION birbcrew_ts.require_checkout_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; source jsonb; producer birbcrew_ts.job_operations; execution birbcrew_ts.job_executions;
  binding birbcrew_ts.job_repository_bindings; control birbcrew_ts.recovery_control; catalog birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; source := body->'source';
  SELECT * INTO producer FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=operation.input->>'fetchOperationId';
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=operation.owner_id AND job_id=operation.job_id ORDER BY revision DESC LIMIT 1;
  SELECT * INTO control FROM birbcrew_ts.recovery_control WHERE singleton;
  SELECT * INTO catalog FROM birbcrew_ts.job_operation_catalog WHERE kind='checkout_repository';
  IF NOT COALESCE(operation.kind='checkout_repository' AND operation.backend='runtime' AND operation.capability='workspace_write'
    AND operation.physical_start_protocol='sql_nonce_v1'
    AND operation.input ?& ARRAY['kind','fetchOperationId'] AND operation.input - ARRAY['kind','fetchOperationId']='{}'::jsonb
    AND operation.input->>'kind'='checkout_repository'
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','source'] AND body - ARRAY['version','backend','kind','descriptorDigest','source']='{}'::jsonb
    AND body->'version'='1'::jsonb AND body->>'backend'='runtime' AND body->>'kind'='checkout_repository' AND body->>'descriptorDigest'=catalog.descriptor_digest
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND source ?& ARRAY['version','bindingRevision','authorizationDigest','retirementDigest','read']
    AND source - ARRAY['version','bindingRevision','authorizationDigest','retirementDigest','read']='{}'::jsonb AND source->'version'='1'::jsonb
    AND producer.operation_id<>operation.operation_id AND producer.kind='fetch_repository' AND producer.backend='broker'
    AND producer.delivered_at IS NOT NULL AND producer.state->>'kind'='completed' AND producer.state->'version'='2'::jsonb
    AND producer.physical_start_nonce IS NOT NULL AND producer.state->'evidence'->'start'=birbcrew_ts.job_physical_start_receipt(producer)
    AND producer.state->'result'->'isError'='false'::jsonb AND producer.effect_result_receipt IS NOT NULL AND producer.runtime_result_receipt IS NULL
    AND producer.effect_result_receipt->'target'=producer.state->'target'
    AND producer.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.state))
    AND producer.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.state->'result'))
    AND source->>'retirementDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.effect_result_receipt))
    AND (source->'read') ?& ARRAY['version','expectedIdentity','scope','completion','artifact']
    AND (source->'read') - ARRAY['version','expectedIdentity','scope','completion','artifact']='{}'::jsonb
    AND source->'read'->'version'='1'::jsonb AND source->'read'->>'artifact'='bundle'
    AND source->'read'->'completion'=producer.state
    AND source->'read'->'expectedIdentity'=execution.broker_workspace->'identity'
    AND source->'read'->'scope'=jsonb_build_object('jobId',operation.job_id,'generation',operation.generation,'adoptionId',execution.adoption_id)
    AND execution.broker_workspace->>'jobId'=operation.job_id::text AND execution.broker_workspace->>'generation'=operation.generation::text
    AND execution.broker_workspace->>'adoptionId'=execution.adoption_id::text
    AND execution.broker_workspace->'identity'->>'installationId'=control.installation_id::text
    AND execution.broker_workspace->'identity'->>'instanceId'=control.instance_id::text
    AND execution.broker_workspace->>'workspaceLeaseDigest'=producer.prepared_json::jsonb->>'workspaceLeaseDigest'
    AND producer.state->'evidence'->'start'->>'installationId'=control.installation_id::text
    AND producer.state->'evidence'->'start'->>'instanceId'=control.instance_id::text
    AND source->>'bindingRevision'=binding.revision::text AND source->>'authorizationDigest'=binding.record->>'scopeDigest'
    AND source->>'bindingRevision'=producer.prepared_json::jsonb->>'bindingRevision'
    AND source->>'authorizationDigest'=producer.prepared_json::jsonb->>'authorizationDigest'
    AND binding.record->'repository'=producer.input->'repository' AND binding.record->'transport'=producer.input->'transport'
    AND producer.state->'evidence'->'worker'->'facts'->>'kind'='fetch'
    AND producer.state->'evidence'->'worker'->'facts'->'sourceTree'->>'sourceId'=producer.operation_id::text
    AND producer.state->'evidence'->'worker'->'facts'->'bundle'->>'bundleId'=producer.operation_id::text
    AND producer.state->'evidence'->'worker'->'facts'->>'ref'='refs/crew/fetch/'||producer.operation_id::text
    AND producer.state->'evidence'->'worker'->'facts'->'jobBranch'->>'ref'='refs/heads/codex/crew-'||operation.job_id::text
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority a WHERE a.owner_id=operation.owner_id AND a.job_id=operation.job_id
      AND a.generation=operation.generation AND a.adoption_id=execution.adoption_id AND a.phase='active')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.coding_jobs j WHERE j.owner_id=operation.owner_id AND j.job_id=operation.job_id AND j.state->>'desired'='running'
      AND j.state->>'work' NOT IN ('merged','closed_unmerged')
      AND j.state->>'repository'=(binding.record->'repository'->>'owner')||'/'||(binding.record->'repository'->>'name')) ,false) THEN
    RAISE EXCEPTION 'checkout requires exact retired source and current repository authority' USING ERRCODE='23514';
  END IF;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_checkout_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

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

-- Completion proves the installed original tree, or one explicit refusal. It
-- never promotes the helper's import receipt to an installation on its own.
CREATE FUNCTION birbcrew_ts.check_job_checkout_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE evidence jsonb; outcome jsonb; installation jsonb; plan jsonb; stage jsonb; facts jsonb; imported jsonb; receipt jsonb; source jsonb;
BEGIN
  IF NEW.kind<>'checkout_repository' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'checkout requires full effect retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'<>'completed' THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' THEN RAISE EXCEPTION 'checkout completion requires its original start' USING ERRCODE='23514'; END IF;
  evidence := NEW.state->'evidence'; outcome := evidence->'outcome'; source := NEW.prepared_json::jsonb->'source';
  facts := source->'read'->'completion'->'evidence'->'worker'->'facts';
  imported := jsonb_build_object('version',1,'operationId',NEW.operation_id,'bundle',facts->'bundle','source',facts->'sourceTree',
    'treeDigest',facts->'sourceTree'->'treeDigest','entries',facts->'sourceTree'->'entries','bytes',facts->'sourceTree'->'bytes');
  IF outcome->>'kind'='installed' THEN
    installation := outcome->'installation'; plan := installation->'plan'; stage := plan->'stage';
  ELSE stage := outcome->'stage'; END IF;
  IF NOT COALESCE(OLD.physical_start_nonce IS NOT NULL AND NEW.state->'version'='2'::jsonb
    AND NEW.state ?& ARRAY['kind','version','target','result','evidence'] AND NEW.state - ARRAY['kind','version','target','result','evidence']='{}'::jsonb
    AND evidence ?& ARRAY['backend','kind','exit','start','outcome'] AND evidence - ARRAY['backend','kind','exit','start','outcome']='{}'::jsonb
    AND evidence->>'backend'='runtime' AND evidence->>'kind'='checkout_repository'
    AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
    AND evidence->'exit'->'noDescendants'='true'::jsonb AND evidence->'exit'->>'containerId' ~ '^[a-f0-9]{64}$'
    AND evidence->'exit'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'
    AND stage ?& ARRAY['version','jobId','operationId','attemptId','leaseDigest','device','root','workspace','staged']
    AND stage - ARRAY['version','jobId','operationId','attemptId','leaseDigest','device','root','workspace','staged']='{}'::jsonb
    AND stage->'version'='1'::jsonb AND stage->>'jobId'=NEW.job_id::text AND stage->>'operationId'=NEW.operation_id::text AND stage->>'attemptId'=NEW.attempt_id::text
    AND stage->>'leaseDigest' ~ '^[a-f0-9]{64}$'
    AND (CASE outcome->>'kind'
      WHEN 'installed' THEN outcome - ARRAY['kind','installation']='{}'::jsonb
        AND installation ?& ARRAY['version','installationId','runtimePolicyDigest','plan','workspaceIdentity']
        AND installation - ARRAY['version','installationId','runtimePolicyDigest','plan','workspaceIdentity']='{}'::jsonb
        AND installation->'version'='1'::jsonb AND installation->>'installationId'=OLD.physical_start_installation_id::text
        AND installation->>'runtimePolicyDigest' ~ '^[a-f0-9]{64}$' AND installation->'workspaceIdentity'=stage->'staged'
        AND plan ?& ARRAY['version','target','adoptionId','bindingRevision','imported','stage']
        AND plan - ARRAY['version','target','adoptionId','bindingRevision','imported','stage']='{}'::jsonb
        AND plan->'version'='1'::jsonb AND plan->'target'=NEW.state->'target'
        AND plan->'adoptionId'=source->'read'->'scope'->'adoptionId' AND plan->'bindingRevision'=source->'bindingRevision'
        AND plan->'imported'=imported AND NEW.state->'result'->'isError'='false'::jsonb AND evidence->'exit'->'exitCode'='0'::jsonb
      WHEN 'workspace_not_empty' THEN outcome ?& ARRAY['kind','stage','imported'] AND outcome - ARRAY['kind','stage','imported']='{}'::jsonb
        AND outcome->'imported'=imported AND NEW.state->'result'->'isError'='true'::jsonb AND evidence->'exit'->'exitCode'='0'::jsonb
      WHEN 'import_refused' THEN outcome ?& ARRAY['kind','stage'] AND outcome - ARRAY['kind','stage']='{}'::jsonb
        AND NEW.state->'result'->'isError'='true'::jsonb AND evidence->'exit'->'exitCode'='1'::jsonb
      ELSE false END),false) THEN
    RAISE EXCEPTION 'checkout result requires exact started source and installation outcome' USING ERRCODE='23514';
  END IF;
  IF NEW.effect_result_receipt IS NOT NULL THEN
    receipt := NEW.effect_result_receipt->'retired'->'receipt';
    IF NOT COALESCE(receipt->'version'='3'::jsonb AND receipt->>'nonce'=OLD.physical_start_nonce
      AND receipt->'request'=NEW.input AND receipt->'prepared'=NEW.prepared_json::jsonb
      AND receipt - ARRAY['version','toolKind','nonce','containerName','phase','request','prepared']=NEW.state->'target'
      AND receipt->'phase'->'start'=evidence->'start' AND receipt->'phase'->'outcome'=outcome
      AND NEW.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state))
      AND NEW.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state->'result')),false) THEN
      RAISE EXCEPTION 'checkout retirement requires the exact installed result' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_checkout_result_guard BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_checkout_result();
