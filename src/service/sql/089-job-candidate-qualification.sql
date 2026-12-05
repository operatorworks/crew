ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('qualify_candidate',
'{"version":1,"name":"qualify_candidate","backend":"runtime","capability":"candidate_qualification","reconciliation":"qualification_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"db4c2690148f3ebe20e4c6de61e4ea00c12246aa2994d564080e6cc960120548"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

CREATE UNIQUE INDEX job_frozen_candidate_identity ON birbcrew_ts.job_operations(owner_id,job_id,((prepared_json::jsonb->'capture'->>'candidateId')::uuid))
  WHERE kind='freeze_candidate' AND prepared_json IS NOT NULL;
CREATE UNIQUE INDEX job_qualification_report_identity ON birbcrew_ts.job_operations(owner_id,job_id,((prepared_json::jsonb->>'reportId')::uuid))
  WHERE kind='qualify_candidate' AND prepared_json IS NOT NULL;

CREATE FUNCTION birbcrew_ts.require_qualification_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; selected jsonb; request jsonb; original_source jsonb;
  producer birbcrew_ts.job_operations; checkout birbcrew_ts.job_operations; projection birbcrew_ts.job_operations;
  descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; selected := body->'source'; request := operation.input->'check';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='qualify_candidate';
  SELECT * INTO producer FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=selected->'producer'->>'operationId' AND kind='freeze_candidate';
  SELECT * INTO checkout FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=producer.prepared_json::jsonb->'source'->'installation'->'plan'->'target'->>'operationId'
    AND kind='checkout_repository';
  IF NOT COALESCE(operation.kind='qualify_candidate' AND operation.backend='runtime' AND operation.capability='candidate_qualification'
    AND operation.physical_start_protocol='sql_nonce_v1'
    AND operation.input ?& ARRAY['kind','candidateId','check'] AND operation.input-ARRAY['kind','candidateId','check']='{}'::jsonb
    AND operation.input->>'kind'='qualify_candidate'
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','reportId','source']
    AND body-ARRAY['version','backend','kind','descriptorDigest','reportId','source']='{}'::jsonb
    AND body->'version'='1'::jsonb AND body->>'backend'='runtime' AND body->>'kind'='qualify_candidate'
    AND (body->>'reportId')::uuid IS NOT NULL AND body->>'descriptorDigest'=descriptor.descriptor_digest
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND jsonb_typeof(request->'name')='string' AND octet_length(request->>'name') BETWEEN 1 AND 200
    AND ((request->>'kind'='not_run' AND request ?& ARRAY['kind','name','reason'] AND request-ARRAY['kind','name','reason']='{}'::jsonb
      AND jsonb_typeof(request->'reason')='string' AND octet_length(request->>'reason') BETWEEN 1 AND 4096)
      OR (request->>'kind'='run' AND request ?& ARRAY['kind','name','command','cwd','timeoutMs','outputAdapter']
        AND request-ARRAY['kind','name','command','cwd','timeoutMs','outputAdapter']='{}'::jsonb
        AND jsonb_typeof(request->'command')='string' AND octet_length(request->>'command') BETWEEN 1 AND 32768
        AND jsonb_typeof(request->'cwd')='string' AND octet_length(request->>'cwd') BETWEEN 1 AND 4096
        AND jsonb_typeof(request->'timeoutMs')='number' AND request->>'timeoutMs' ~ '^[1-9][0-9]{0,5}$'
        AND (request->>'timeoutMs')::integer BETWEEN 1 AND 600000
        AND request->>'outputAdapter'='external_outputs'))
    AND selected ?& ARRAY['version','producer','completionDigest','retirementDigest','bindingRevision','authorizationDigest','read']
    AND selected-ARRAY['version','producer','completionDigest','retirementDigest','bindingRevision','authorizationDigest','read']='{}'::jsonb
    AND selected->'version'='1'::jsonb AND selected->'producer'=producer.state->'target' AND producer.generation<=operation.generation
    AND producer.backend='allocator' AND producer.physical_start_protocol='sql_nonce_v1' AND producer.physical_start_nonce IS NOT NULL
    AND producer.state->>'kind'='completed' AND producer.state->'version'='2'::jsonb AND producer.state->'result'->'isError'='false'::jsonb
    AND producer.state->'evidence'->>'kind'='freeze_candidate'
    AND producer.state->'evidence'->'start'=birbcrew_ts.job_physical_start_receipt(producer)
    AND producer.delivered_at IS NOT NULL AND producer.runtime_result_receipt IS NULL AND producer.effect_result_receipt IS NOT NULL
    AND producer.effect_result_receipt->'target'=producer.state->'target'
    AND producer.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.state))
    AND producer.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.state->'result'))
    AND producer.effect_result_receipt->'retired'->'receipt'->'phase'->'start'=producer.state->'evidence'->'start'
    AND producer.effect_result_receipt->'retired'->'receipt'->>'nonce'=producer.physical_start_nonce
    AND selected->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.state))
    AND selected->>'retirementDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(producer.effect_result_receipt))
    AND selected->'bindingRevision'=producer.prepared_json::jsonb->'source'->'source'->'bindingRevision'
    AND selected->'authorizationDigest'=producer.prepared_json::jsonb->'source'->'source'->'authorizationDigest'
    AND selected->'read' ?& ARRAY['version','expectedIdentity','scope','candidate']
    AND (selected->'read')-ARRAY['version','expectedIdentity','scope','candidate']='{}'::jsonb AND selected->'read'->'version'='1'::jsonb
    AND selected->'read'->'candidate'=producer.state->'evidence'->'receipt'
    AND selected->'read'->'candidate'->>'candidateId'=operation.input->>'candidateId'
    AND selected->'read'->'expectedIdentity'=producer.prepared_json::jsonb->'source'->'source'->'read'->'expectedIdentity'
    AND checkout.state->'evidence'->'outcome'->>'kind'='installed'
    AND checkout.state->'evidence'->'outcome'->'installation'=producer.prepared_json::jsonb->'source'->'installation',false) THEN
    RAISE EXCEPTION 'qualification requires exact retired candidate and current repository authority' USING ERRCODE='23514';
  END IF;
  -- The frozen tree is independent of later workspace changes. Validate the
  -- original fetched source at the current generation, without selecting a
  -- replacement checkout or serializing its full graph in every report.
  original_source := producer.prepared_json::jsonb->'source'->'source';
  original_source := jsonb_set(original_source,'{read,scope}',selected->'read'->'scope');
  original_source := jsonb_set(original_source,'{read,expectedIdentity}',selected->'read'->'expectedIdentity');
  projection := checkout; projection.generation := operation.generation;
  projection.prepared_json := birbcrew_ts.job_preparation_canonical(jsonb_build_object('version',1,'backend','runtime','kind','checkout_repository',
    'descriptorDigest',(SELECT descriptor_digest FROM birbcrew_ts.job_operation_catalog WHERE kind='checkout_repository'),'source',original_source));
  PERFORM birbcrew_ts.require_checkout_preparation(projection);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_qualification_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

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


-- Storage qualification has no container exit; existing backend ACKs retain their exact checks.
CREATE FUNCTION birbcrew_ts.check_job_qualification_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE evidence jsonb; report jsonb; prepared jsonb; result jsonb; status text; retired jsonb; check_spec jsonb; settlement jsonb;
BEGIN
  IF NEW.kind<>'qualify_candidate' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'qualification requires full effect retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'qualification requires its original physical start' USING ERRCODE='23514'; END IF;
    evidence := NEW.state->'evidence'; report := evidence->'report'; prepared := NEW.prepared_json::jsonb; check_spec := NEW.input->'check';
    IF NOT COALESCE(NEW.state->'version'='2'::jsonb AND evidence->>'backend'='runtime' AND OLD.physical_start_nonce IS NOT NULL
      AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
      AND evidence->>'kind'=CASE check_spec->>'kind' WHEN 'run' THEN 'qualification_run' WHEN 'not_run' THEN 'qualification_not_run' END
      AND report ?& ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt']
      AND report->'version'='1'::jsonb AND report->'kind'=check_spec->'kind' AND report->'target'=NEW.state->'target'
      AND report->'reportId'=prepared->'reportId' AND report->'candidate'=prepared->'source'->'read'->'candidate'
      AND report->>'checkDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(check_spec))
      AND report->'checkName'=check_spec->'name' AND report->>'policyDigest' ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(report->'finishedAt')='string' AND octet_length(report::text)<=131072,false) THEN
      RAISE EXCEPTION 'qualification requires exact candidate, check, report and physical start' USING ERRCODE='23514';
    END IF;
    IF check_spec->>'kind'='not_run' THEN
      settlement := evidence->'settlement';
      IF NOT COALESCE(evidence ?& ARRAY['backend','kind','start','report','settlement']
        AND evidence - ARRAY['backend','kind','start','report','settlement']='{}'::jsonb
        AND report ?& ARRAY['reason','witness'] AND report - ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt','reason','witness']='{}'::jsonb
        AND report->'reason'=check_spec->'reason' AND report->'witness'->'version'='1'::jsonb
        AND report->'witness'->'scope'=jsonb_build_object('jobId',NEW.job_id,'generation',NEW.generation)
        AND report->'witness'->'policyDigest'=report->'policyDigest' AND report->'witness'->>'coverageDigest' ~ '^[a-f0-9]{64}$'
        AND report->'witness'->'noRepositoryWriters'='true'::jsonb
        AND report->'witness'->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical((report->'witness') - 'evidenceDigest'))
        AND settlement ?& ARRAY['actor','observedBy','settledAt','noActiveStorageWork','evidenceDigest']
        AND settlement - ARRAY['actor','observedBy','settledAt','noActiveStorageWork','evidenceDigest']='{}'::jsonb
        AND settlement->'actor'=report->'witness'->'observer' AND settlement->'actor'->'bootId'=settlement->'observedBy'->'bootId'
        AND settlement->'noActiveStorageWork'='true'::jsonb
        AND settlement->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(settlement - 'evidenceDigest')),false) THEN
        RAISE EXCEPTION 'Not run requires honest storage settlement without a container claim' USING ERRCODE='23514';
      END IF;
      status := 'not_run';
    ELSE
      IF NOT COALESCE(evidence ?& ARRAY['backend','kind','start','report'] AND evidence - ARRAY['backend','kind','start','report']='{}'::jsonb
        AND report ?& ARRAY['imageId','source','sourceMountDigest','execution','postcondition']
        AND report - ARRAY['version','kind','reportId','target','candidate','checkDigest','checkName','policyDigest','finishedAt','imageId','source','sourceMountDigest','execution','postcondition']='{}'::jsonb
        AND report->>'imageId' ~ '^sha256:[a-f0-9]{64}$' AND report->>'sourceMountDigest' ~ '^[a-f0-9]{64}$'
        AND report->'source'->'version'='1'::jsonb AND report->'source'->'candidate'=report->'candidate'
        AND report->'source'->>'policyDigest' ~ '^[a-f0-9]{64}$' AND report->'source'->>'metadataDigest' ~ '^[a-f0-9]{64}$'
        AND ((report->'execution'->>'kind'='completed' AND report->'execution' ?& ARRAY['kind','exit','command']
            AND (report->'execution') - ARRAY['kind','exit','command']='{}'::jsonb
            AND report->'execution'->'exit'->'exitCode'='0'::jsonb AND report->'execution'->'exit'->'noDescendants'='true'::jsonb
            AND report->'execution'->'exit'->>'containerId' ~ '^[a-f0-9]{64}$' AND report->'execution'->'exit'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'
            AND report->'execution'->'command'->>'kind'='command' AND report->'execution'->'command'->>'purpose'='test'
            AND jsonb_typeof(report->'execution'->'command'->'timedOut')='boolean'
            AND ((report->'execution'->'command'->'exitCode'='null'::jsonb AND jsonb_typeof(report->'execution'->'command'->'signal')='string')
              OR ((report->'execution'->'command'->>'exitCode') ~ '^(0|[1-9][0-9]{0,2})$'
                AND (report->'execution'->'command'->>'exitCode')::int BETWEEN 0 AND 255 AND report->'execution'->'command'->'signal'='null'::jsonb)))
          OR (report->'execution'->>'kind'='terminated' AND (report->'execution') - ARRAY['kind','termination']='{}'::jsonb
            AND report->'execution'->'termination'->'noDescendants'='true'::jsonb AND report->'execution'->'termination'->>'containerId' ~ '^[a-f0-9]{64}$'
            AND report->'execution'->'termination'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'))
        AND ((report->'postcondition'->>'kind'='unchanged' AND (report->'postcondition') - ARRAY['kind','metadataDigest']='{}'::jsonb
            AND report->'postcondition'->'metadataDigest'=report->'source'->'metadataDigest')
          OR (report->'postcondition'->>'kind'='unproven' AND (report->'postcondition') - ARRAY['kind','evidenceDigest']='{}'::jsonb
            AND report->'postcondition'->>'evidenceDigest' ~ '^[a-f0-9]{64}$')),false) THEN
        RAISE EXCEPTION 'qualification run requires exact source and real process settlement' USING ERRCODE='23514';
      END IF;
      status := CASE WHEN report->'postcondition'->>'kind'='unproven' THEN 'invalid_candidate'
        WHEN report->'execution'->>'kind'='terminated' OR report->'execution'->'command'->'timedOut'='true'::jsonb
          OR report->'execution'->'command'->'signal' IS DISTINCT FROM 'null'::jsonb THEN 'cancelled'
        WHEN report->'execution'->'command'->'exitCode'='0'::jsonb THEN 'passed' ELSE 'failed' END;
    END IF;
    result := jsonb_build_object('kind','qualification_report','reportId',report->'reportId','candidateId',report->'candidate'->'candidateId',
      'treeDigest',report->'candidate'->'treeDigest','name',report->'checkName','status',status);
    IF status='not_run' THEN result := result || jsonb_build_object('reason',report->'reason'); END IF;
    IF NOT COALESCE((NEW.state->'result'->>'text')::jsonb=result AND NEW.state->'result'->'isError'=to_jsonb(status NOT IN ('passed','not_run')),false) THEN
      RAISE EXCEPTION 'qualification result must report the derived check status' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.effect_result_receipt IS NOT NULL THEN
    retired := NEW.effect_result_receipt->'retired'->'receipt'; evidence := NEW.state->'evidence';
    IF NOT COALESCE(NEW.effect_result_receipt->'target'=NEW.state->'target'
      AND NEW.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state))
      AND NEW.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.state->'result'))
      AND retired->'version'=CASE WHEN evidence->>'kind'='qualification_run' THEN '4'::jsonb ELSE '5'::jsonb END
      AND retired->>'toolKind'='qualify_candidate' AND retired->'prepared'=NEW.prepared_json::jsonb AND retired->'request'=NEW.input
      AND (retired - ARRAY['version','request','prepared','toolKind','nonce','containerName','phase','actor','witness'])=NEW.state->'target'
      AND retired->'nonce'=evidence->'start'->'nonce' AND retired->'phase'->'start'=evidence->'start'
      AND retired->'phase'->'report'=evidence->'report' AND NOT (retired->'phase' ? 'exit')
      AND (evidence->>'kind'<>'qualification_not_run' OR (retired->'phase'->'settlement'=evidence->'settlement'
        AND retired->'actor'=evidence->'settlement'->'actor' AND retired->'witness'=evidence->'report'->'witness')),false) THEN
      RAISE EXCEPTION 'qualification retirement requires the exact report and settlement' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_qualification_result_guard BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_qualification_result();

ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_effect_result_acknowledgment;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_effect_result_acknowledgment CHECK (effect_result_receipt IS NULL OR COALESCE(
  octet_length(effect_result_receipt::text)<=1048576 AND state->>'kind'='completed' AND state->'version'='2'::jsonb
  AND effect_result_receipt->'version'='2'::jsonb AND effect_result_receipt->'target'=state->'target'
  AND effect_result_receipt->>'resultDigest' ~ '^[a-f0-9]{64}$' AND effect_result_receipt->>'completionDigest' ~ '^[a-f0-9]{64}$'
  AND effect_result_receipt->'retired'->>'backend'=backend
  AND effect_result_receipt->'retired'->'receipt'->>'jobId'=job_id::text
  AND effect_result_receipt->'retired'->'receipt'->>'generation'=generation::text
  AND effect_result_receipt->'retired'->'receipt'->>'operationId'=operation_id::text
  AND effect_result_receipt->'retired'->'receipt'->>'attemptId'=attempt_id::text
  AND effect_result_receipt->'retired'->'receipt'->'phase'->>'kind'='retired'
  AND CASE backend
    WHEN 'runtime' THEN
      effect_result_receipt->'retired'->'receipt'->>'inputDigest'=input_digest
      AND effect_result_receipt->'retired'->'receipt'->>'toolKind'=kind
      AND effect_result_receipt->'retired'->'receipt'->>'containerName'='crew-attempt-' || attempt_id::text
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=effect_result_receipt->>'resultDigest'
      AND CASE WHEN kind='qualify_candidate' THEN
        NOT (effect_result_receipt->'retired'->'receipt'->'phase' ? 'exit')
        AND effect_result_receipt->'retired'->'receipt'->'phase'->'report'=state->'evidence'->'report'
        AND effect_result_receipt->'retired'->'receipt'->'phase'->'start'=state->'evidence'->'start'
      ELSE effect_result_receipt->'retired'->'receipt'->'phase'->'exit'=state->'evidence'->'exit' END
    WHEN 'broker' THEN
      ((effect_result_receipt->'retired'->'receipt') - ARRAY['phase','prepared'])=state->'target'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=effect_result_receipt->>'resultDigest'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'evidenceDigest' ~ '^[a-f0-9]{64}$'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'handle'=state->'evidence'->'handle'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'start'=state->'evidence'->'start'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'death'=state->'evidence'->'death'
    WHEN 'allocator' THEN
      effect_result_receipt->'retired'->'receipt'->>'candidateId'=state->'evidence'->'receipt'->>'candidateId'
      AND effect_result_receipt->'retired'->'receipt'->>'requestDigest'=state->'evidence'->'receipt'->>'requestDigest'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->>'receiptDigest' ~ '^[a-f0-9]{64}$'
      AND effect_result_receipt->'retired'->'receipt'->'phase'->'settlement'=state->'evidence'->'settlement'
      AND effect_result_receipt->'retired'->'receipt'->'actor'=state->'evidence'->'settlement'->'actor'
    ELSE false END,false));
