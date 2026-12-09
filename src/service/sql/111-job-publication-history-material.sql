-- Material validates immutable journal provenance. Ordinary preparation also
-- requires current execution authority; recovery never manufactures an active
-- execution or rewrites the saved producer's generation to pass those checks.
CREATE FUNCTION birbcrew_ts.require_checkout_material(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; source jsonb; producer birbcrew_ts.job_operations;
  binding birbcrew_ts.job_repository_bindings; control birbcrew_ts.recovery_control; catalog birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; source := body->'source';
  SELECT * INTO producer FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=operation.input->>'fetchOperationId';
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
    AND producer.state->'evidence'->'worker'->'facts'->'jobBranch'->>'ref'='refs/heads/codex/crew-'||operation.job_id::text,false) THEN
    RAISE EXCEPTION 'checkout requires exact retired source and current repository authority' USING ERRCODE='23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.require_checkout_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE source jsonb:=operation.prepared_json::jsonb->'source'; execution birbcrew_ts.job_executions;
  producer birbcrew_ts.job_operations; binding birbcrew_ts.job_repository_bindings; control birbcrew_ts.recovery_control;
BEGIN
  PERFORM birbcrew_ts.require_checkout_material(operation);
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  SELECT * INTO producer FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=operation.input->>'fetchOperationId';
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=operation.owner_id AND job_id=operation.job_id ORDER BY revision DESC LIMIT 1;
  SELECT * INTO control FROM birbcrew_ts.recovery_control WHERE singleton;
  IF NOT COALESCE(true
    AND source->'read'->'expectedIdentity'=execution.broker_workspace->'identity'
    AND source->'read'->'scope'=jsonb_build_object('jobId',operation.job_id,'generation',operation.generation,'adoptionId',execution.adoption_id)
    AND execution.broker_workspace->>'jobId'=operation.job_id::text AND execution.broker_workspace->>'generation'=operation.generation::text
    AND execution.broker_workspace->>'adoptionId'=execution.adoption_id::text
    AND execution.broker_workspace->'identity'->>'installationId'=control.installation_id::text
    AND execution.broker_workspace->'identity'->>'instanceId'=control.instance_id::text
    AND execution.broker_workspace->>'workspaceLeaseDigest'=producer.prepared_json::jsonb->>'workspaceLeaseDigest'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority a WHERE a.owner_id=operation.owner_id AND a.job_id=operation.job_id
      AND a.generation=operation.generation AND a.adoption_id=execution.adoption_id AND a.phase='active')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.coding_jobs j WHERE j.owner_id=operation.owner_id AND j.job_id=operation.job_id AND j.state->>'desired'='running'
      AND j.state->>'work' NOT IN ('merged','closed_unmerged')
      AND j.state->>'repository'=(binding.record->'repository'->>'owner')||'/'||(binding.record->'repository'->>'name')),false) THEN
    RAISE EXCEPTION 'checkout requires exact retired source and current repository authority' USING ERRCODE='23514';
  END IF;
END $$;

CREATE FUNCTION birbcrew_ts.require_qualification_material(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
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
  IF NOT birbcrew_ts.job_commit_source_retired(checkout) THEN
    RAISE EXCEPTION 'qualification history requires an acknowledged checkout' USING ERRCODE='23514';
  END IF;
  PERFORM birbcrew_ts.require_checkout_material(checkout);
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.require_qualification_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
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
  PERFORM birbcrew_ts.require_qualification_material(operation);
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

CREATE FUNCTION birbcrew_ts.require_commit_material(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; qualification jsonb; plan jsonb; selected jsonb; parent jsonb; original_fetch jsonb;
  report birbcrew_ts.job_operations; frozen birbcrew_ts.job_operations; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; qualification := body->'qualification'; plan := body->'recipe'->'plan'; parent := body->'parent';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='commit_candidate';
  SELECT * INTO frozen FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='freeze_candidate'
    AND operation_id::text=qualification->'freeze'->'producer'->>'operationId';
  original_fetch := frozen.prepared_json::jsonb->'source'->'source'->'read'->'completion';
  IF NOT COALESCE(operation.kind='commit_candidate' AND operation.backend='broker' AND operation.capability='local_commit'
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.input->>'kind'='commit_candidate'
    AND operation.input ?& ARRAY['kind','candidateId','reportIds','message'] AND operation.input-ARRAY['kind','candidateId','reportIds','message']='{}'::jsonb
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND jsonb_typeof(operation.input->'message')='string' AND octet_length(operation.input->>'message') BETWEEN 1 AND 65536
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','qualification','parent','commitId','expectedCommit']
    AND body-ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','qualification','parent','commitId','expectedCommit']='{}'::jsonb
    AND body->'version'='2'::jsonb AND body->>'backend'='broker' AND body->>'kind'='commit_candidate'
    AND body->>'commitId'=operation.operation_id::text AND body->>'descriptorDigest'=descriptor.descriptor_digest
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings b WHERE b.owner_id=operation.owner_id AND b.job_id=operation.job_id
      AND b.revision::text=body->>'bindingRevision' AND b.record->>'scopeDigest'=body->>'authorizationDigest'
      AND b.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE job_id=operation.job_id))
    AND qualification ?& ARRAY['version','candidate','freeze','reports'] AND qualification-ARRAY['version','candidate','freeze','reports']='{}'::jsonb
    AND qualification->'version'='1'::jsonb AND qualification->'candidate'=frozen.state->'evidence'->'receipt'
    AND qualification->'candidate'->>'candidateId'=operation.input->>'candidateId'
    AND qualification->'candidate'->'bindingRevision'=body->'bindingRevision'
    AND qualification->'freeze'=jsonb_build_object('producer',frozen.state->'target',
      'completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(frozen.state)),
      'retirementDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(frozen.effect_result_receipt)))
    AND (SELECT jsonb_agg(value->'reportId' ORDER BY ordinal) FROM jsonb_array_elements(qualification->'reports') WITH ORDINALITY AS reports(value,ordinal))=operation.input->'reportIds'
    AND jsonb_array_length(qualification->'reports') BETWEEN 1 AND 32
    AND (SELECT count(DISTINCT value->>'reportId') FROM jsonb_array_elements(qualification->'reports'))=jsonb_array_length(qualification->'reports')
    AND body->'recipe' ?& ARRAY['kind','plan','candidate'] AND (body->'recipe')-ARRAY['kind','plan','candidate']='{}'::jsonb
    AND body->'recipe'->>'kind'='commit' AND body->'recipe'->'candidate'=qualification->'candidate'
    AND plan ?& ARRAY['format','tree','parent','author','committer','message'] AND plan-ARRAY['format','tree','parent','author','committer','message']='{}'::jsonb
    AND plan->'tree'=qualification->'candidate'->'gitTree' AND plan->'format'=plan->'tree'->'format'
    AND plan->'parent'=parent->'commit' AND plan->'format'=parent->'commit'->'format' AND plan->'message'=operation.input->'message'
    AND plan->'author'=plan->'committer' AND (plan->'author')-ARRAY['name','email','unixSeconds']='{}'::jsonb
    AND plan->'author'->>'name'='Crew' AND plan->'author'->>'email'='crew@users.noreply.github.com'
    AND jsonb_typeof(plan->'author'->'unixSeconds')='number' AND plan->'author'->>'unixSeconds' ~ '^(0|[1-9][0-9]{0,15})$'
    AND abs((plan->'author'->>'unixSeconds')::numeric-extract(epoch FROM operation.created_at))<=300
    AND body->'expectedCommit' ?& ARRAY['format','hex'] AND (body->'expectedCommit')-ARRAY['format','hex']='{}'::jsonb
    AND jsonb_typeof(body->'expectedCommit'->'hex')='string' AND body->'expectedCommit'->'format'=plan->'format'
    AND ((plan->>'format'='sha1' AND body->'expectedCommit'->>'hex' ~ '^[a-f0-9]{40}$')
      OR (plan->>'format'='sha256' AND body->'expectedCommit'->>'hex' ~ '^[a-f0-9]{64}$')),false) THEN
    RAISE EXCEPTION 'commit requires exact qualified candidate, reports and immutable metadata' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations q WHERE q.owner_id=operation.owner_id AND q.job_id=operation.job_id AND q.kind='qualify_candidate'
    AND q.prepared_json::jsonb->'source'->'read'->'candidate'->>'candidateId'=operation.input->>'candidateId'
    AND (q.generation>operation.generation OR q.state->>'kind' IN ('reserved','dispatched','uncertain')
      OR q.state->'evidence'->'report'->'postcondition'->>'kind'='unproven')) THEN
    RAISE EXCEPTION 'candidate qualification is unresolved or invalid' USING ERRCODE='23514';
  END IF;
  FOR selected IN SELECT value FROM jsonb_array_elements(qualification->'reports') LOOP
    SELECT * INTO report FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='qualify_candidate'
      AND operation_id::text=selected->'producer'->>'operationId';
    IF NOT COALESCE(birbcrew_ts.job_commit_source_retired(report) AND report.generation<=operation.generation
      AND selected ?& ARRAY['producer','reportId','report','completionDigest','retirementDigest']
      AND selected-ARRAY['producer','reportId','report','completionDigest','retirementDigest']='{}'::jsonb
      AND selected->'producer'=report.state->'target' AND selected->'reportId'=report.prepared_json::jsonb->'reportId'
      AND selected->'report'=report.state->'evidence'->'report' AND selected->'report'->'candidate'=qualification->'candidate'
      AND report.prepared_json::jsonb->'source'->'producer'=qualification->'freeze'->'producer'
      AND selected->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(report.state))
      AND selected->>'retirementDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(report.effect_result_receipt)),false) THEN
      RAISE EXCEPTION 'commit requires original delivered and retired qualification reports' USING ERRCODE='23514';
    END IF;
    PERFORM birbcrew_ts.require_qualification_material(report);
  END LOOP;
  PERFORM birbcrew_ts.require_commit_parent(operation,parent,original_fetch,body->'bindingRevision',body->'authorizationDigest');
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.require_commit_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; qualification jsonb; plan jsonb; selected jsonb; workspace jsonb; parent jsonb; original_fetch jsonb;
  report birbcrew_ts.job_operations; frozen birbcrew_ts.job_operations;
  projection birbcrew_ts.job_operations; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; qualification := body->'qualification'; plan := body->'recipe'->'plan'; parent := body->'parent';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='commit_candidate';
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  SELECT * INTO frozen FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='freeze_candidate'
    AND operation_id::text=qualification->'freeze'->'producer'->>'operationId';
  original_fetch := frozen.prepared_json::jsonb->'source'->'source'->'read'->'completion';
  PERFORM birbcrew_ts.require_commit_material(operation);
  IF NOT COALESCE(body->>'workspaceLeaseDigest'=workspace->>'workspaceLeaseDigest',false) THEN
    RAISE EXCEPTION 'commit requires the active workspace authority' USING ERRCODE='23514';
  END IF;
  FOR selected IN SELECT value FROM jsonb_array_elements(qualification->'reports') LOOP
    SELECT * INTO report FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND kind='qualify_candidate'
      AND operation_id::text=selected->'producer'->>'operationId';
    -- Revalidate the original immutable source against today's authority and
    -- execution epoch, without rewriting the historical qualification row.
    projection := report; projection.generation := operation.generation;
    projection.prepared_json := birbcrew_ts.job_preparation_canonical(jsonb_set(jsonb_set(report.prepared_json::jsonb,
      '{source,read,scope}',jsonb_build_object('jobId',operation.job_id,'generation',operation.generation,'adoptionId',workspace->'adoptionId')),
      '{source,read,expectedIdentity}',workspace->'identity'));
    PERFORM birbcrew_ts.require_qualification_preparation(projection);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION birbcrew_ts.require_checkout_material(birbcrew_ts.job_operations) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.require_checkout_preparation(birbcrew_ts.job_operations) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.require_qualification_material(birbcrew_ts.job_operations) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.require_qualification_preparation(birbcrew_ts.job_operations) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.require_commit_material(birbcrew_ts.job_operations) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.require_commit_preparation(birbcrew_ts.job_operations) FROM PUBLIC;
