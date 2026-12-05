-- Freeze tracks the last fully acknowledged broker commit, with the original checkout retained as authorization provenance.
CREATE OR REPLACE FUNCTION birbcrew_ts.require_candidate_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; selected jsonb; manifest jsonb; capture jsonb; facts jsonb; original_facts jsonb; tracked jsonb; basis jsonb; parent jsonb;
  checkout birbcrew_ts.job_operations; projection birbcrew_ts.job_operations; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body := operation.prepared_json::jsonb; selected := body->'source'; manifest := body->'manifest'; capture := body->'capture';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='freeze_candidate';
  SELECT * INTO checkout FROM birbcrew_ts.job_operations WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND operation_id::text=selected->'installation'->'plan'->'target'->>'operationId' AND kind='checkout_repository';
  original_facts := selected->'source'->'read'->'completion'->'evidence'->'worker'->'facts'->'sourceTree';
  IF selected->'version'='2'::jsonb THEN
    basis := selected->'basis'; parent := basis->'parent';
    IF NOT COALESCE(EXISTS(SELECT 1 FROM birbcrew_ts.job_operations committed WHERE committed.owner_id=operation.owner_id AND committed.job_id=operation.job_id
      AND committed.operation_id::text=parent->'producer'->>'operationId' AND committed.kind='commit_candidate'
      AND basis=jsonb_build_object('parent',parent,'read',jsonb_build_object('version',2,'expectedIdentity',selected->'source'->'read'->'expectedIdentity',
        'scope',selected->'source'->'read'->'scope','completion',committed.state,'artifact','source','candidate',committed.prepared_json::jsonb->'qualification'->'candidate'))),false) THEN
      RAISE EXCEPTION 'candidate requires exact committed source read' USING ERRCODE='23514';
    END IF;
    facts := basis->'read'->'completion'->'evidence'->'worker'->'facts'->'sourceTree';
  ELSE
    parent := jsonb_build_object('version',1,'kind','fetch','producer',selected->'source'->'read'->'completion'->'target',
      'completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(selected->'source'->'read'->'completion')),
      'retirementDigest',selected->'source'->'retirementDigest','commit',original_facts->'commit');
    facts := original_facts;
  END IF;
  PERFORM birbcrew_ts.require_commit_parent(operation,parent,selected->'source'->'read'->'completion',
    selected->'source'->'bindingRevision',selected->'source'->'authorizationDigest');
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
    AND ((selected->'version'='1'::jsonb AND selected-ARRAY['version','installation','completionDigest','retirementDigest','source']='{}'::jsonb)
      OR (selected->'version'='2'::jsonb AND selected ? 'basis' AND selected-ARRAY['version','installation','completionDigest','retirementDigest','source','basis']='{}'::jsonb))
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
    AND selected->'installation'->'plan'->'imported'->'source'=original_facts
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
