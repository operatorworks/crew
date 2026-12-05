-- Root compares the actual copy request with the immutable SQL preparation.
-- Shape-valid caller metadata alone cannot supply tracked files or a workspace.
CREATE FUNCTION birbcrew_ts.claim_job_candidate_start(target jsonb,expected_catalog text,capture jsonb,workspace jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'candidate start target is unproven' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid
    AND owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid
    AND kind='freeze_candidate' AND backend='allocator' AND physical_start_protocol='sql_nonce_v1'
    AND attempt_id=(target->>'attemptId')::uuid AND generation=(target->>'generation')::bigint
    AND input_digest=target->>'inputDigest' AND prepared_digest=target->>'preparedDigest' FOR UPDATE;
  IF NOT FOUND OR target->>'backend' IS DISTINCT FROM 'allocator'
    OR operation.prepared_json::jsonb->'capture' IS DISTINCT FROM capture
    OR operation.prepared_json::jsonb->'source'->'installation'->'workspaceIdentity' IS DISTINCT FROM workspace
    OR operation.prepared_json::jsonb->'source'->'source'->'read'->'expectedIdentity'->>'instanceId' IS DISTINCT FROM target->>'instanceId'
    OR operation.prepared_json::jsonb->'source'->'installation'->>'installationId' IS DISTINCT FROM target->>'installationId' THEN
    RAISE EXCEPTION 'candidate copy differs from prepared source' USING ERRCODE='55000';
  END IF;
  RETURN birbcrew_ts.claim_job_physical_start(target,expected_catalog);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.claim_job_candidate_start(jsonb,text,jsonb,jsonb) FROM PUBLIC;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('freeze_candidate',
'{"version":1,"name":"freeze_candidate","backend":"allocator","capability":"candidate_capture","reconciliation":"candidate_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"6927211bebcb847142c64b9e75ee87046ab8c51c3666588f1518144e691ab7e8"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

CREATE FUNCTION birbcrew_ts.require_candidate_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; selected jsonb; manifest jsonb; capture jsonb; facts jsonb; tracked jsonb;
  checkout birbcrew_ts.job_operations; projection birbcrew_ts.job_operations; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; selected := body->'source'; manifest := body->'manifest'; capture := body->'capture';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='freeze_candidate';
  SELECT * INTO checkout FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=selected->'installation'->'plan'->'target'->>'operationId' AND kind='checkout_repository';
  facts := selected->'source'->'read'->'completion'->'evidence'->'worker'->'facts'->'sourceTree';
  SELECT coalesce(jsonb_agg(entry->'path' ORDER BY position),'[]'::jsonb) INTO tracked
    FROM jsonb_array_elements(manifest->'entries') WITH ORDINALITY AS entries(entry,position);
  IF NOT COALESCE(operation.kind='freeze_candidate' AND operation.backend='allocator' AND operation.capability='candidate_capture'
    AND operation.physical_start_protocol='sql_nonce_v1'
    AND operation.input ?& ARRAY['kind','newPaths'] AND operation.input - ARRAY['kind','newPaths']='{}'::jsonb
    AND operation.input->>'kind'='freeze_candidate' AND jsonb_typeof(operation.input->'newPaths')='array'
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','source','manifest','capture']
    AND body - ARRAY['version','backend','kind','descriptorDigest','source','manifest','capture']='{}'::jsonb
    AND body->'version'='1'::jsonb AND body->>'backend'='allocator' AND body->>'kind'='freeze_candidate'
    AND body->>'descriptorDigest'=descriptor.descriptor_digest AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND selected ?& ARRAY['version','installation','completionDigest','retirementDigest','source']
    AND selected - ARRAY['version','installation','completionDigest','retirementDigest','source']='{}'::jsonb AND selected->'version'='1'::jsonb
    AND checkout.operation_id IS NOT NULL AND checkout.generation<=operation.generation
    AND checkout.state->>'kind'='completed' AND checkout.state->'version'='2'::jsonb AND checkout.delivered_at IS NOT NULL
    AND checkout.state->'evidence'->'outcome'->>'kind'='installed' AND checkout.state->'result'->'isError'='false'::jsonb
    AND checkout.physical_start_nonce IS NOT NULL AND checkout.state->'evidence'->'start'=birbcrew_ts.job_physical_start_receipt(checkout)
    AND checkout.effect_result_receipt IS NOT NULL AND checkout.runtime_result_receipt IS NULL
    AND selected->'installation'=checkout.state->'evidence'->'outcome'->'installation'
    AND selected->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(checkout.state))
    AND selected->>'retirementDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(checkout.effect_result_receipt))
    AND selected->'source'->>'bindingRevision'=checkout.prepared_json::jsonb->'source'->>'bindingRevision'
    AND selected->'source'->>'authorizationDigest'=checkout.prepared_json::jsonb->'source'->>'authorizationDigest'
    AND selected->'installation'->'plan'->'imported'->'source'=facts
    AND selected->'source'->'read'->'completion'->'target'->>'operationId'=checkout.input->>'fetchOperationId'
    AND selected->'source'->'read'->'completion'->'evidence'->'start'->>'instanceId'=checkout.state->'evidence'->'start'->>'instanceId'
    AND (SELECT count(*)=1 FROM birbcrew_ts.job_operations other WHERE other.owner_id=operation.owner_id AND other.job_id=operation.job_id
      AND other.kind='checkout_repository' AND (other.state->>'kind' IN ('reserved','dispatched','uncertain') OR other.state->'evidence'->'outcome'->>'kind'='installed'))
    AND manifest ?& ARRAY['version','commit','gitTree','treeDigest','entries','bytes']
    AND manifest - ARRAY['version','commit','gitTree','treeDigest','entries','bytes']='{}'::jsonb AND manifest->'version'='1'::jsonb
    AND birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(manifest))=facts->>'manifestDigest'
    AND octet_length(birbcrew_ts.job_preparation_canonical(manifest))::text=facts->>'metadataBytes'
    AND manifest->'commit'=facts->'commit' AND manifest->'gitTree'=facts->'gitTree' AND manifest->'treeDigest'=facts->'treeDigest'
    AND jsonb_array_length(manifest->'entries')::text=facts->>'entries' AND manifest->'bytes'=facts->'bytes'
    AND capture ?& ARRAY['jobId','generation','candidateId','operationId','attemptId','bindingRevision','parentTreeDigest','parentGitTree','format','tracked','newPaths']
    AND capture - ARRAY['jobId','generation','candidateId','operationId','attemptId','bindingRevision','parentTreeDigest','parentGitTree','format','tracked','newPaths']='{}'::jsonb
    AND capture->>'jobId'=operation.job_id::text AND capture->>'generation'=operation.generation::text
    AND capture->>'operationId'=operation.operation_id::text AND capture->>'attemptId'=operation.attempt_id::text
    AND (capture->>'candidateId')::uuid IS NOT NULL AND capture->'tracked'=tracked AND capture->'newPaths'=operation.input->'newPaths'
    AND capture->'bindingRevision'=selected->'source'->'bindingRevision' AND capture->'parentTreeDigest'=manifest->'treeDigest'
    AND capture->'parentGitTree'=manifest->'gitTree' AND capture->'format'=manifest->'commit'->'format',false) THEN
    RAISE EXCEPTION 'candidate requires exact retired checkout, retained source and current authority' USING ERRCODE='23514';
  END IF;
  -- Validate the original fetch at the new generation through the same source
  -- boundary as checkout. This projection is a local validation argument.
  projection := checkout; projection.generation := operation.generation;
  projection.prepared_json := birbcrew_ts.job_preparation_canonical(jsonb_build_object('version',1,'backend','runtime','kind','checkout_repository',
    'descriptorDigest',(SELECT descriptor_digest FROM birbcrew_ts.job_operation_catalog WHERE kind='checkout_repository'),'source',selected->'source'));
  PERFORM birbcrew_ts.require_checkout_preparation(projection);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_candidate_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.check_job_candidate_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE evidence jsonb; receipt jsonb; capture jsonb; retired jsonb;
BEGIN
  IF NEW.kind<>'freeze_candidate' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'candidate requires full effect retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'candidate completion requires its original start' USING ERRCODE='23514'; END IF;
    evidence := NEW.state->'evidence'; receipt := evidence->'receipt'; capture := NEW.prepared_json::jsonb->'capture';
    IF NOT COALESCE(NEW.state->'version'='2'::jsonb AND NEW.state->'result'->'isError'='false'::jsonb
      AND evidence ?& ARRAY['backend','kind','start','receipt','settlement'] AND evidence - ARRAY['backend','kind','start','receipt','settlement']='{}'::jsonb
      AND evidence->>'backend'='allocator' AND evidence->>'kind'='freeze_candidate' AND OLD.physical_start_nonce IS NOT NULL
      AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
      AND receipt->'version'='1'::jsonb AND receipt->>'jobId'=NEW.job_id::text AND receipt->>'generation'=NEW.generation::text
      AND receipt->>'operationId'=NEW.operation_id::text AND receipt->>'attemptId'=NEW.attempt_id::text
      AND receipt->'candidateId'=capture->'candidateId' AND receipt->'bindingRevision'=capture->'bindingRevision'
      AND receipt->'installationId'=evidence->'start'->'installationId'
      AND receipt->>'requestDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(capture))
      AND receipt->>'manifestDigest' ~ '^[a-f0-9]{64}$' AND receipt->>'treeDigest' ~ '^[a-f0-9]{64}$'
      AND evidence->'settlement'->'noActiveCopy'='true'::jsonb
      AND evidence->'settlement'->'actor'->'bootId'=evidence->'settlement'->'observedBy'->'bootId'
      AND evidence->'settlement'->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical((evidence->'settlement') - 'evidenceDigest'))
      AND (NEW.state->'result'->>'text')::jsonb=jsonb_build_object('kind','frozen_candidate','receipt',receipt),false) THEN
      RAISE EXCEPTION 'candidate result requires original physical start and retained copy settlement' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.effect_result_receipt IS NOT NULL THEN
    retired := NEW.effect_result_receipt->'retired'->'receipt';
    IF NOT COALESCE(NEW.state->>'kind'='completed' AND NEW.effect_result_receipt->'target'=NEW.state->'target'
      AND NEW.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state))
      AND NEW.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state->'result'))
      AND retired->'version'='2'::jsonb AND (retired->'authority') - ARRAY['workspace','instanceId']=NEW.state->'target'
      AND retired->'authority'->'instanceId'=NEW.state->'evidence'->'start'->'instanceId'
      AND retired->'authority'->'workspace'=NEW.prepared_json::jsonb->'source'->'installation'->'workspaceIdentity'
      AND retired->'nonce'=NEW.state->'evidence'->'start'->'nonce' AND retired->'phase'->'start'=NEW.state->'evidence'->'start'
      AND retired->'actor'=NEW.state->'evidence'->'settlement'->'actor'
      AND retired->'phase'->>'receiptDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state->'evidence'->'receipt'))
      AND retired->'phase'->'settlement'=NEW.state->'evidence'->'settlement',false) THEN
      RAISE EXCEPTION 'candidate retirement requires exact full copy evidence' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_candidate_result_guard BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_candidate_result();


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
