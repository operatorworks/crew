-- Semantic completion preserves the write's actual history. Exit zero and
-- verified remote facts belong to the independently claimed read worker.
CREATE FUNCTION birbcrew_ts.job_reconciled_publication_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE window_data jsonb; probe jsonb; evidence jsonb; facts jsonb;
BEGIN
  window_data:=operation.push_readback; evidence:=completion->'evidence';
  IF NOT COALESCE(birbcrew_ts.job_publication_read_version(operation)='2'::jsonb AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence'])
    AND completion->>'kind'='completed' AND completion->'version'='4'::jsonb
    AND octet_length(completion::text)<=114688 AND octet_length(birbcrew_ts.job_preparation_canonical(completion))<=114688
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','kind','original','read']) AND evidence->>'backend'='broker' AND evidence->>'kind'='publication_readback'
    AND window_data->'version'='2'::jsonb AND birbcrew_ts.job_push_read_window(window_data,operation) AND window_data->'verified'<>'null'::jsonb
    AND evidence->'original'=window_data->'original',false) THEN RETURN false; END IF;
  SELECT item INTO probe FROM jsonb_array_elements(window_data->'probes') item
    WHERE item->'permission'->'probeId'=window_data->'verified'->'probeId';
  IF NOT COALESCE(probe->>'kind'='settled' AND probe->'terminal'->>'kind'='read'
    AND probe->'terminal'->'receipt'=evidence->'read' AND evidence->'read'->'version'='2'::jsonb
    AND evidence->'read'->'observation'->>'kind'='verified'
    AND birbcrew_ts.job_push_read_receipt(evidence->'read',probe->'permission',window_data),false) THEN RETURN false; END IF;
  facts:=evidence->'read'->'observation'->'facts';
  RETURN COALESCE(birbcrew_ts.job_metadata_facts_match(operation.prepared_json::jsonb,facts)
    AND facts->>'kind'=CASE operation.kind WHEN 'create_draft_pr' THEN 'publication_draft' ELSE 'publication_reply' END
    AND birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError']) AND completion->'result'->'isError'='false'::jsonb
    AND octet_length((completion->'result')::text)<=16384 AND octet_length(birbcrew_ts.job_preparation_canonical(completion->'result'))<=16384
    AND jsonb_typeof(completion->'result'->'text')='string' AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE FUNCTION birbcrew_ts.job_reconciled_publication_ack(completion jsonb, acknowledgment jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(completion->>'kind'='completed' AND completion->'version'='4'::jsonb
    AND birbcrew_ts.job_read_keys(acknowledgment,ARRAY['version','target','resultDigest','completionDigest','retired'])
    AND octet_length(acknowledgment::text)<=122880 AND octet_length(birbcrew_ts.job_preparation_canonical(acknowledgment))<=122880
    AND acknowledgment->'version'='4'::jsonb AND acknowledgment->'target'=completion->'target'
    AND acknowledgment->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(completion->'result'))
    AND acknowledgment->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(completion))
    AND birbcrew_ts.job_read_keys(acknowledgment->'retired',ARRAY['backend','receipt']) AND acknowledgment->'retired'->>'backend'='broker'
    AND birbcrew_ts.job_read_keys(acknowledgment->'retired'->'receipt',ARRAY['kind','completion'])
    AND acknowledgment->'retired'->'receipt'->>'kind'='publication_readback' AND acknowledgment->'retired'->'receipt'->'completion'=completion,false)
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_metadata_result_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb; evidence jsonb; facts jsonb; handle jsonb;
BEGIN
  IF completion->'version'='4'::jsonb THEN RETURN birbcrew_ts.job_reconciled_publication_matches(operation,completion); END IF;
  prepared:=operation.prepared_json::jsonb; evidence:=completion->'evidence'; facts:=evidence->'worker'->'facts'; handle:=evidence->'handle';
  RETURN COALESCE(operation.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') AND operation.backend='broker'
    AND operation.physical_start_nonce IS NOT NULL AND prepared->'version'='4'::jsonb
    AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence']) AND completion->>'kind'='completed' AND completion->'version'='2'::jsonb
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND octet_length(birbcrew_ts.job_preparation_canonical(completion))<=65536 AND octet_length(completion::text)<=65536
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','handle','start','exit','death','outputDigest','worker']) AND evidence->>'backend'='broker'
    AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(operation) AND evidence->'exit'='{"kind":"exit","code":0}'::jsonb
    AND birbcrew_ts.job_read_handle(handle,CASE operation.kind WHEN 'read_publication_state' THEN 'read_only' ELSE 'mutation' END,prepared->>'workspaceLeaseDigest')
    AND handle->'attemptId'=to_jsonb(operation.attempt_id) AND handle->>'nonce'=operation.physical_start_nonce
    AND birbcrew_ts.job_read_death(evidence->'death',handle) AND birbcrew_ts.job_read_digest(evidence->'outputDigest')
    AND octet_length(birbcrew_ts.job_preparation_canonical(jsonb_build_object('target',completion->'target','handle',handle,'start',evidence->'start','death',evidence->'death')))<=24576
    AND octet_length(jsonb_build_object('target',completion->'target','handle',handle,'start',evidence->'start','death',evidence->'death')::text)<=24576
    AND birbcrew_ts.job_read_keys(evidence->'worker',ARRAY['version','recipeDigest','factsDigest','facts']) AND evidence->'worker'->'version'='1'::jsonb
    AND evidence->'worker'->>'factsDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(facts))
    AND evidence->'worker'->>'recipeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'))
    AND birbcrew_ts.job_metadata_facts_match(prepared,facts) AND birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError'])
    AND completion->'result'->'isError'=to_jsonb(facts->>'kind' IN ('read_failed','publication_refused'))
    AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_metadata_acknowledged(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE WHEN operation.state->'version'='4'::jsonb THEN COALESCE(
    operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL
    AND birbcrew_ts.job_metadata_result_matches(operation,operation.state)
    AND birbcrew_ts.job_reconciled_publication_ack(operation.state,operation.effect_result_receipt),false)
  ELSE COALESCE(birbcrew_ts.job_commit_source_retired(operation) AND birbcrew_ts.job_metadata_result_matches(operation,operation.state)
    AND octet_length(birbcrew_ts.job_preparation_canonical(operation.effect_result_receipt))<=1048576
    AND octet_length(operation.effect_result_receipt::text)<=1048576
    AND operation.effect_result_receipt->'version'='2'::jsonb
    AND operation.effect_result_receipt->'retired'->>'backend'='broker'
    AND operation.effect_result_receipt->'retired'->'receipt'->'prepared'=operation.prepared_json::jsonb
    AND birbcrew_ts.job_read_keys(operation.effect_result_receipt->'retired'->'receipt'->'phase',ARRAY['kind','handle','start','resultDigest','evidenceDigest','death'])
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'evidenceDigest'=birbcrew_ts.job_prepared_digest(
      birbcrew_ts.job_preparation_canonical(((operation.state->'evidence')-'backend')||jsonb_build_object('kind','completed','result',operation.state->'result'))),false) END
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_confirmed_publication_draft_facts(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT CASE WHEN operation.kind='create_draft_pr' AND operation.state->'result'->'isError'='false'::jsonb
    AND (CASE WHEN operation.state->'version'='4'::jsonb THEN operation.state->'evidence'->'read'->'observation'->'facts' ELSE operation.state->'evidence'->'worker'->'facts' END)->>'kind'='publication_draft'
    AND birbcrew_ts.job_metadata_result_matches(operation,operation.state) THEN (CASE WHEN operation.state->'version'='4'::jsonb THEN operation.state->'evidence'->'read'->'observation'->'facts' ELSE operation.state->'evidence'->'worker'->'facts' END) END
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_publication_registration(owner_key text,job_key uuid,current_generation bigint,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE binding birbcrew_ts.job_repository_bindings; created birbcrew_ts.job_operations; selected jsonb:='null'; facts jsonb; prepared jsonb;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key FOR UPDATE;
  IF NOT FOUND OR NOT birbcrew_ts.job_metadata_current_exclusion(owner_key,job_key,current_generation,excluded_current) THEN
    RAISE EXCEPTION 'registration cannot exclude a claimed or unrelated operation' USING ERRCODE='23514';
  END IF;
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=owner_key AND job_id=job_key ORDER BY revision DESC LIMIT 1;
  IF binding.revision IS NULL THEN RAISE EXCEPTION 'registration requires current repository authority' USING ERRCODE='23514'; END IF;
  FOR created IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND kind='create_draft_pr'
    AND state->>'kind' NOT IN ('cancelled','cancelled_unstarted') AND operation_id IS DISTINCT FROM excluded_current
    AND prepared_json::jsonb->>'bindingRevision'=binding.revision::text LOOP
    prepared:=created.prepared_json::jsonb; facts:=CASE WHEN created.state->'version'='4'::jsonb THEN birbcrew_ts.job_confirmed_publication_draft_facts(created) ELSE created.state->'evidence'->'worker'->'facts' END;
    IF NOT COALESCE(created.generation<=current_generation AND prepared->'version'='4'::jsonb
      AND prepared->'authorizationDigest'=binding.record->'scopeDigest' AND prepared->'source'->'repository'=binding.record->'repository'
      AND birbcrew_ts.job_metadata_acknowledged(created),false) THEN
      RAISE EXCEPTION 'registration cannot bypass unsettled or unacknowledged creation' USING ERRCODE='23514';
    END IF;
    IF facts->>'kind'='publication_refused' AND created.state->'result'->'isError'='true'::jsonb THEN CONTINUE; END IF;
    IF NOT COALESCE(facts->>'kind'='publication_draft' AND created.state->'result'->'isError'='false'::jsonb AND selected='null'::jsonb,false) THEN
      RAISE EXCEPTION 'registration requires one confirmed pull request identity' USING ERRCODE='23514';
    END IF;
    selected:=birbcrew_ts.job_publication_reference(created)||jsonb_build_object(
      'planDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'->'plan')),
      'identity',jsonb_build_object('id',facts->'pull'->'id','number',facts->'pull'->'number','nodeId',facts->'pull'->'node_id',
        'repositoryId',prepared->'recipe'->'plan'->'repositoryId'));
  END LOOP;
  RETURN selected;
END $$;

ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_completion_target;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_completion_target CHECK (((
  state->>'kind'<>'completed' OR NOT (state ? 'version') OR COALESCE(
    state->'version'='2'::jsonb AND prepared_digest IS NOT NULL
    AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,
      'operationId',operation_id,'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
    AND state->'evidence'->>'backend'=backend,false)) OR COALESCE(
  state->>'kind'='completed' AND state->'version'='3'::jsonb AND kind='push_commit' AND backend='broker' AND prepared_digest IS NOT NULL
  AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,'operationId',operation_id,
    'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
  AND state->'evidence'->>'backend'='broker' AND state->'evidence'->>'kind'='push_readback',false)) OR COALESCE(
  state->>'kind'='completed' AND state->'version'='4'::jsonb
  AND kind IN ('create_draft_pr','reply_to_pr') AND backend='broker' AND prepared_digest IS NOT NULL
  AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,'operationId',operation_id,
    'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
  AND state->'evidence'->>'backend'='broker' AND state->'evidence'->>'kind'='publication_readback' ,false));

ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_effect_result_acknowledgment;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_effect_result_acknowledgment CHECK (((effect_result_receipt IS NULL OR COALESCE(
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
    ELSE false END,false)) OR COALESCE(
  kind='push_commit' AND backend='broker' AND state->'version'='3'::jsonb
  AND birbcrew_ts.job_reconciled_push_ack(state,effect_result_receipt),false)) OR COALESCE(
  kind IN ('create_draft_pr','reply_to_pr') AND backend='broker'
  AND state->'version'='4'::jsonb AND birbcrew_ts.job_reconciled_publication_ack(state,effect_result_receipt),false));

ALTER TABLE birbcrew_ts.job_recovery_results DROP CONSTRAINT job_recovery_results_check;
ALTER TABLE birbcrew_ts.job_recovery_results ADD CONSTRAINT job_recovery_results_check CHECK (((COALESCE(
  (observation->>'jobId'=job_id::text AND observation->>'operationId'=operation_id::text
    AND observation->'phase'->>'kind'='completed' AND observation->'phase'->'exit'->'noDescendants'='true'::jsonb)
  OR (observation->'version'='2'::jsonb AND observation->>'kind'='completed'
    AND observation->'target'->>'ownerId'=owner_id AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
    AND observation->'target'->>'backend'=observation->'evidence'->>'backend'),false)) OR COALESCE(
  observation->'version'='3'::jsonb AND observation->>'kind'='completed' AND observation->'target'->>'ownerId'=owner_id
  AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
  AND observation->'target'->>'backend'='broker' AND observation->'evidence'->>'kind'='push_readback',false)) OR COALESCE(
  observation->'version'='4'::jsonb AND observation->>'kind'='completed'
  AND observation->'target'->>'ownerId'=owner_id AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
  AND observation->'target'->>'backend'='broker' AND observation->'evidence'->>'kind'='publication_readback' ,false));

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_reconciled_recovery_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND operation_id=NEW.operation_id;
  IF NOT (CASE WHEN NEW.observation->'version'='4'::jsonb THEN birbcrew_ts.job_reconciled_publication_matches(operation,NEW.observation) ELSE birbcrew_ts.job_reconciled_push_matches(operation,NEW.observation) END) THEN
    RAISE EXCEPTION 'semantic recovery requires its accepted independent read' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER job_push_read_recovery ON birbcrew_ts.job_recovery_results;
CREATE TRIGGER job_push_read_recovery BEFORE INSERT OR UPDATE ON birbcrew_ts.job_recovery_results
  FOR EACH ROW WHEN (NEW.observation->'version' IN ('3'::jsonb,'4'::jsonb)) EXECUTE FUNCTION birbcrew_ts.check_job_reconciled_recovery_result();

CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_reconciled_push(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT birbcrew_ts.job_read_keys(target,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    OR NOT birbcrew_ts.job_read_uuid(target->'operationId') THEN
    RAISE EXCEPTION 'invalid semantic push target' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id::text=target->>'operationId';
  IF NOT COALESCE(birbcrew_ts.job_read_original_target(operation)=target AND operation.delivered_at IS NOT NULL
    AND operation.runtime_result_receipt IS NULL AND CASE WHEN operation.state->'version'='4'::jsonb THEN birbcrew_ts.job_reconciled_publication_matches(operation,operation.state) ELSE birbcrew_ts.job_reconciled_push_matches(operation,operation.state) END,false) THEN
    RAISE EXCEPTION 'committed delivered semantic push unavailable' USING ERRCODE='55000'; END IF;
  RETURN operation.state;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_push_read_retirement(target jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; original jsonb; probe jsonb; facts jsonb;
BEGIN
  original:=target->'original';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['original','probeId','permissionDigest'])
    AND birbcrew_ts.job_read_uuid(target->'probeId') AND birbcrew_ts.job_read_digest(target->'permissionDigest')
    AND birbcrew_ts.job_read_uuid(original->'operationId'),false) THEN
    RAISE EXCEPTION 'read retirement target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations candidate WHERE operation_id=(original->>'operationId')::uuid
    AND birbcrew_ts.job_publication_read_version(candidate) IS NOT NULL AND backend='broker';
  -- Exact equality with the constructed original validates every remaining
  -- field and forbids extra keys, without interpreting caller-selected authority.
  IF NOT FOUND OR operation.push_readback IS NULL OR original IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'read retirement target is unavailable' USING ERRCODE='55000';
  END IF;
  SELECT item INTO probe FROM jsonb_array_elements(operation.push_readback->'probes') item
    WHERE item->'permission'->'probeId'=target->'probeId';
  IF NOT COALESCE(target->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')),false) THEN
    RAISE EXCEPTION 'read retirement permission is unproven' USING ERRCODE='55000';
  END IF;
  IF probe->>'kind'<>'settled' THEN
    RETURN jsonb_build_object('kind','held','target',target,'reason','not_terminal');
  END IF;
  facts:=jsonb_build_object('target',target,'terminal',probe->'terminal');
  IF operation.push_readback->'verified'->'probeId' IS DISTINCT FROM target->'probeId' THEN
    RETURN facts||jsonb_build_object('kind','nonselected');
  END IF;
  IF COALESCE(operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL
    AND CASE WHEN operation.state->'version'='4'::jsonb THEN birbcrew_ts.job_metadata_acknowledged(operation) ELSE
      birbcrew_ts.job_reconciled_push_matches(operation,operation.state)
      AND birbcrew_ts.job_reconciled_push_ack(operation.state,operation.effect_result_receipt) END,false) THEN
    RETURN facts||jsonb_build_object('kind','acknowledged','completion',operation.state,'acknowledgment',operation.effect_result_receipt);
  END IF;
  RETURN facts||jsonb_build_object('kind','selected');
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_original_retirement(target jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    AND birbcrew_ts.job_read_uuid(target->'operationId'),false) THEN
    RAISE EXCEPTION 'original retirement target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid
    AND backend='broker' AND physical_start_protocol='sql_nonce_v1';
  IF NOT FOUND OR target IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'original retirement target is unavailable' USING ERRCODE='55000';
  END IF;
  IF COALESCE(operation.state->>'kind'='completed' AND operation.delivered_at IS NOT NULL
    AND operation.runtime_result_receipt IS NULL AND operation.effect_result_receipt IS NOT NULL
    AND operation.physical_start_nonce IS NOT NULL AND
    (birbcrew_ts.job_commit_source_retired(operation) OR birbcrew_ts.job_metadata_acknowledged(operation) OR
      (birbcrew_ts.job_reconciled_push_matches(operation,operation.state)
        AND birbcrew_ts.job_reconciled_push_ack(operation.state,operation.effect_result_receipt))),false) THEN
    RETURN jsonb_build_object('kind','acknowledged','target',target,
      'completion',operation.state,'acknowledgment',operation.effect_result_receipt);
  END IF;
  RETURN jsonb_build_object('kind','held','target',target,'reason','not_acknowledged');
END $$;

REVOKE ALL ON FUNCTION birbcrew_ts.job_reconciled_publication_matches(birbcrew_ts.job_operations,jsonb),
  birbcrew_ts.job_reconciled_publication_ack(jsonb,jsonb) FROM PUBLIC;
