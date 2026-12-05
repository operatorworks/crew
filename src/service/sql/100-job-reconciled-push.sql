-- Semantic push completion preserves the original physical history. The
-- successful exit belongs only to the independently admitted read worker.
CREATE FUNCTION birbcrew_ts.job_reconciled_push_matches(operation birbcrew_ts.job_operations, completion jsonb) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE window_data jsonb; probe jsonb; evidence jsonb; facts jsonb;
BEGIN
  window_data:=operation.push_readback; evidence:=completion->'evidence';
  IF NOT COALESCE(operation.kind='push_commit' AND operation.origin_kind='native' AND operation.backend='broker'
    AND operation.prepared_json::jsonb->'version'='3'::jsonb AND operation.physical_start_nonce IS NOT NULL
    AND birbcrew_ts.job_read_keys(completion,ARRAY['kind','version','target','result','evidence'])
    AND completion->>'kind'='completed' AND completion->'version'='3'::jsonb
    AND completion->'target'=birbcrew_ts.job_read_original_target(operation)
    AND birbcrew_ts.job_read_keys(evidence,ARRAY['backend','kind','original','read'])
    AND evidence->>'backend'='broker' AND evidence->>'kind'='push_readback'
    AND birbcrew_ts.job_push_read_window(window_data,operation) AND window_data->'verified'<>'null'::jsonb
    AND evidence->'original'=window_data->'original',false) THEN RETURN false; END IF;
  SELECT item INTO probe FROM jsonb_array_elements(window_data->'probes') item
    WHERE item->'permission'->'probeId'=window_data->'verified'->'probeId';
  IF NOT COALESCE(probe->>'kind'='settled' AND probe->'terminal'->>'kind'='read'
    AND probe->'terminal'->'receipt'=evidence->'read' AND evidence->'read'->'observation'->>'kind'='verified'
    AND birbcrew_ts.job_push_read_receipt(evidence->'read',probe->'permission',window_data),false) THEN RETURN false; END IF;
  facts:=jsonb_build_object('kind','push','target',evidence->'read'->'observation'->'target','ref',evidence->'read'->'observation'->'ref',
    'readback',evidence->'read'->'observation');
  RETURN COALESCE(birbcrew_ts.job_read_keys(completion->'result',ARRAY['text','isError'])
    AND completion->'result'->'isError'='false'::jsonb AND jsonb_typeof(completion->'result'->'text')='string'
    AND (completion->'result'->>'text')::jsonb=facts,false);
EXCEPTION WHEN data_exception THEN RETURN false;
END $$;

CREATE FUNCTION birbcrew_ts.job_reconciled_push_ack(completion jsonb, acknowledgment jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(completion->>'kind'='completed' AND completion->'version'='3'::jsonb
    AND birbcrew_ts.job_read_keys(acknowledgment,ARRAY['version','target','resultDigest','completionDigest','retired'])
    AND octet_length(acknowledgment::text)<=262144 AND acknowledgment->'version'='3'::jsonb
    AND acknowledgment->'target'=completion->'target'
    AND acknowledgment->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(completion->'result'))
    AND acknowledgment->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(completion))
    AND birbcrew_ts.job_read_keys(acknowledgment->'retired',ARRAY['backend','receipt'])
    AND acknowledgment->'retired'->>'backend'='broker'
    AND birbcrew_ts.job_read_keys(acknowledgment->'retired'->'receipt',ARRAY['kind','completion'])
    AND acknowledgment->'retired'->'receipt'->>'kind'='push_readback'
    AND acknowledgment->'retired'->'receipt'->'completion'=completion,false)
$$;

-- All v2 expressions below are preserved verbatim. Only the explicit v3
-- branch is new; its complete semantic proof is enforced by the v3 trigger.
ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_completion_target;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_completion_target CHECK ((
  state->>'kind'<>'completed' OR NOT (state ? 'version') OR COALESCE(
    state->'version'='2'::jsonb AND prepared_digest IS NOT NULL
    AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,
      'operationId',operation_id,'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
    AND state->'evidence'->>'backend'=backend,false)) OR COALESCE(
  state->>'kind'='completed' AND state->'version'='3'::jsonb AND kind='push_commit' AND backend='broker' AND prepared_digest IS NOT NULL
  AND state->'target'=jsonb_build_object('ownerId',owner_id,'jobId',job_id,'generation',generation,'operationId',operation_id,
    'attemptId',attempt_id,'backend',backend,'inputDigest',input_digest,'preparedDigest',prepared_digest)
  AND state->'evidence'->>'backend'='broker' AND state->'evidence'->>'kind'='push_readback',false));
ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_effect_result_acknowledgment;
ALTER TABLE birbcrew_ts.job_operations ADD CONSTRAINT job_effect_result_acknowledgment CHECK ((effect_result_receipt IS NULL OR COALESCE(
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
  AND birbcrew_ts.job_reconciled_push_ack(state,effect_result_receipt),false));

-- Keep the original v2 trigger body and its actual-exit-zero checks intact.
DROP TRIGGER job_push_result ON birbcrew_ts.job_operations;
CREATE TRIGGER job_push_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW WHEN (NEW.state->'version' IS DISTINCT FROM '3'::jsonb) EXECUTE FUNCTION birbcrew_ts.check_job_push_result();
CREATE FUNCTION birbcrew_ts.check_job_reconciled_push() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN RAISE EXCEPTION 'semantic push requires original retained history' USING ERRCODE='23514'; END IF;
  IF NOT birbcrew_ts.job_reconciled_push_matches(OLD,NEW.state) THEN
    RAISE EXCEPTION 'semantic push requires its exact accepted independent read' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_push_read_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW WHEN (NEW.state->'version'='3'::jsonb) EXECUTE FUNCTION birbcrew_ts.check_job_reconciled_push();

CREATE FUNCTION birbcrew_ts.job_confirmed_push_facts(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF operation.kind<>'push_commit' OR operation.backend<>'broker' OR operation.state->>'kind'<>'completed'
    OR operation.state->'result'->'isError' IS DISTINCT FROM 'false'::jsonb THEN RETURN NULL; END IF;
  IF operation.state->'version'='3'::jsonb THEN
    IF NOT birbcrew_ts.job_reconciled_push_matches(operation,operation.state) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind','push','target',operation.state->'evidence'->'read'->'observation'->'target',
      'ref',operation.state->'evidence'->'read'->'observation'->'ref','readback',operation.state->'evidence'->'read'->'observation');
  END IF;
  IF operation.state->'version'='2'::jsonb AND operation.state->'evidence'->'exit'='{"kind":"exit","code":0}'::jsonb
    AND operation.state->'evidence'->'worker'->'facts'->>'kind'='push' THEN RETURN operation.state->'evidence'->'worker'->'facts'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION birbcrew_ts.inspect_job_reconciled_push(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT birbcrew_ts.job_read_keys(target,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    OR NOT birbcrew_ts.job_read_uuid(target->'operationId') THEN
    RAISE EXCEPTION 'invalid semantic push target' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id::text=target->>'operationId';
  IF NOT COALESCE(birbcrew_ts.job_read_original_target(operation)=target AND operation.delivered_at IS NOT NULL
    AND operation.runtime_result_receipt IS NULL AND birbcrew_ts.job_reconciled_push_matches(operation,operation.state),false) THEN
    RAISE EXCEPTION 'committed delivered semantic push unavailable' USING ERRCODE='55000'; END IF;
  RETURN operation.state;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_reconciled_push(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.job_reconciled_push_matches(birbcrew_ts.job_operations,jsonb),
  birbcrew_ts.job_reconciled_push_ack(jsonb,jsonb),birbcrew_ts.job_confirmed_push_facts(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_commit_source_retired(operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(operation.state->>'kind'='completed' AND operation.state->'version'='2'::jsonb
    AND operation.backend IN ('broker','runtime') AND operation.physical_start_protocol='sql_nonce_v1' AND operation.physical_start_nonce IS NOT NULL
    AND operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL AND operation.effect_result_receipt IS NOT NULL
    AND operation.state->'evidence'->'start'=birbcrew_ts.job_physical_start_receipt(operation)
    AND operation.effect_result_receipt->'target'=operation.state->'target'
    AND operation.effect_result_receipt->>'completionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.state))
    AND operation.effect_result_receipt->>'resultDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.state->'result'))
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->'start'=operation.state->'evidence'->'start'
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'kind'='retired'
    AND operation.effect_result_receipt->'retired'->'receipt'->'phase'->>'resultDigest'=operation.effect_result_receipt->>'resultDigest',false) OR COALESCE(operation.kind='push_commit' AND operation.state->'version'='3'::jsonb
    AND operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL
    AND birbcrew_ts.job_reconciled_push_matches(operation,operation.state)
    AND birbcrew_ts.job_reconciled_push_ack(operation.state,operation.effect_result_receipt),false)
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_publication_source(owner_key text,job_key uuid,current_generation bigint,commit_key uuid,excluded_push uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE committed birbcrew_ts.job_operations; frozen birbcrew_ts.job_operations; fetched birbcrew_ts.job_operations;
  pushed birbcrew_ts.job_operations; projection birbcrew_ts.job_operations; binding birbcrew_ts.job_repository_bindings;
  workspace jsonb; baseline jsonb; body jsonb; selected jsonb; original_fetch jsonb; edges jsonb:='{}'; repeated jsonb:='[]';
  visited text[]:=ARRAY['unborn']; tip text:='unborn'; next_id uuid; count integer:=0; old_key text; new_key text;
  base_read birbcrew_ts.job_operations; latest_base birbcrew_ts.job_operations; opening bigint; latest_opening bigint:=-1;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key AND state->>'desired'='running'
    AND state->>'work' NOT IN ('merged','closed_unmerged') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'publication requires a running job' USING ERRCODE='23514'; END IF;
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=owner_key AND job_id=job_key ORDER BY revision DESC LIMIT 1;
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=owner_key AND job_id=job_key
    AND generation=current_generation AND state->>'kind'='active';
  SELECT * INTO committed FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND operation_id=commit_key AND kind='commit_candidate';
  body:=committed.prepared_json::jsonb;
  IF NOT COALESCE(binding.revision IS NOT NULL AND workspace IS NOT NULL AND committed.generation<=current_generation
    AND birbcrew_ts.job_commit_source_retired(committed) AND committed.state->'result'->'isError'='false'::jsonb
    AND body->'version'='2'::jsonb AND body->>'bindingRevision'=binding.revision::text AND body->'authorizationDigest'=binding.record->'scopeDigest'
    AND birbcrew_ts.job_git_configuration_receipt_matches(committed.state->'evidence'->'worker'->'facts'->'configuration',
      committed.state->'evidence'->'worker'->'facts'->'sourceTree')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations child WHERE child.owner_id=owner_key AND child.job_id=job_key
      AND child.kind='commit_candidate' AND child.state->>'kind'<>'cancelled' AND child.prepared_json::jsonb->>'bindingRevision'=binding.revision::text
      AND child.prepared_json::jsonb->'parent'->'commit'=committed.state->'evidence'->'worker'->'facts'->'commit'),false) THEN
    RAISE EXCEPTION 'publication requires the current acknowledged qualified commit' USING ERRCODE='23514';
  END IF;
  projection:=committed; projection.generation:=current_generation;
  projection.prepared_json:=birbcrew_ts.job_preparation_canonical(jsonb_set(body,'{workspaceLeaseDigest}',workspace->'workspaceLeaseDigest'));
  PERFORM birbcrew_ts.require_commit_preparation(projection);
  SELECT * INTO frozen FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key
    AND operation_id::text=body->'qualification'->'freeze'->'producer'->>'operationId';
  original_fetch:=frozen.prepared_json::jsonb->'source'->'source'->'read'->'completion';
  SELECT * INTO fetched FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key
    AND operation_id::text=original_fetch->'target'->>'operationId' AND kind='fetch_repository';
  IF NOT COALESCE(birbcrew_ts.job_commit_source_retired(fetched) AND fetched.state=original_fetch
    AND fetched.state->'evidence'->'worker'->'facts'->'jobBranch'->'tip'='null'::jsonb
    AND fetched.prepared_json::jsonb->'recipe'->'plan'->'repository'=binding.record->'repository'
    AND fetched.prepared_json::jsonb->'recipe'->'plan'->'transport'=binding.record->'transport'
    AND birbcrew_ts.job_git_configuration_receipt_matches(fetched.state->'evidence'->'worker'->'facts'->'configuration',
      fetched.state->'evidence'->'worker'->'facts'->'sourceTree'),false) THEN
    RAISE EXCEPTION 'publication requires its acknowledged original fetch and configuration' USING ERRCODE='23514';
  END IF;
  baseline:=jsonb_build_object('kind','fetch','tree',birbcrew_ts.job_publication_reference(fetched)||jsonb_build_object(
    'sourceTree',fetched.state->'evidence'->'worker'->'facts'->'sourceTree','configuration',fetched.state->'evidence'->'worker'->'facts'->'configuration'));
  -- Tool-open events order actual journal dispatches even within one generation.
  -- Timestamps and the agent's requested commit cannot select the remote base.
  FOR base_read IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND kind='fetch_repository'
    AND state->>'kind' NOT IN ('cancelled','cancelled_unstarted') AND prepared_json::jsonb->>'bindingRevision'=binding.revision::text
    AND input->'branch'=fetched.input->'branch' LOOP
    SELECT min(sequence) INTO opening FROM birbcrew_ts.job_events WHERE owner_id=owner_key AND job_id=job_key
      AND event->'payload'->>'kind'='tool' AND event->'payload'->>'phase'='open' AND event->'payload'->>'operationId'=base_read.operation_id::text;
    IF NOT COALESCE(base_read.generation<=current_generation AND opening IS NOT NULL AND birbcrew_ts.job_commit_source_retired(base_read)
      AND base_read.state->'result'->'isError'='false'::jsonb AND base_read.prepared_json::jsonb->'authorizationDigest'=binding.record->'scopeDigest'
      AND base_read.prepared_json::jsonb->'recipe'->'plan'->'repository'=binding.record->'repository'
      AND base_read.prepared_json::jsonb->'recipe'->'plan'->'transport'=binding.record->'transport'
      AND base_read.state->'evidence'->'worker'->'facts'->>'kind'='fetch'
      AND birbcrew_ts.job_git_configuration_receipt_matches(base_read.state->'evidence'->'worker'->'facts'->'configuration',
        base_read.state->'evidence'->'worker'->'facts'->'sourceTree'),false) THEN
      RAISE EXCEPTION 'publication requires a settled observed remote base' USING ERRCODE='23514';
    END IF;
    IF opening>latest_opening THEN latest_base:=base_read; latest_opening:=opening; END IF;
  END LOOP;
  IF latest_base.operation_id IS NULL THEN RAISE EXCEPTION 'publication has no observed remote base' USING ERRCODE='23514'; END IF;
  FOR pushed IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND kind='push_commit'
    AND state->>'kind'<>'cancelled' AND prepared_json::jsonb->>'bindingRevision'=binding.revision::text AND operation_id IS DISTINCT FROM excluded_push LOOP
    selected:=pushed.prepared_json::jsonb;
    IF COALESCE(birbcrew_ts.job_commit_source_retired(pushed) AND pushed.state->'result'->'isError'='true'::jsonb
      AND pushed.state->'evidence'->'worker'->'facts'->>'kind'='push_refused'
      AND birbcrew_ts.job_push_prewrite_refusal_matches(pushed.state->'evidence'->'worker'->'facts',selected),false) THEN CONTINUE; END IF;
    IF NOT COALESCE(pushed.generation<=current_generation AND birbcrew_ts.job_commit_source_retired(pushed)
      AND selected->'version'='3'::jsonb AND selected->'authorizationDigest'=binding.record->'scopeDigest'
      AND birbcrew_ts.job_confirmed_push_facts(pushed)->'target'=selected->'recipe'->'plan'->'target',false) THEN
      RAISE EXCEPTION 'publication cannot bypass an unresolved or unacknowledged push' USING ERRCODE='23514';
    END IF;
    old_key:=COALESCE(selected->'recipe'->'plan'->'expectedOld'->>'hex','unborn');
    new_key:=selected->'recipe'->'plan'->'target'->>'hex';
    IF old_key=new_key THEN repeated:=repeated||to_jsonb(new_key); CONTINUE; END IF;
    IF edges ? old_key THEN RAISE EXCEPTION 'publication push history is forked' USING ERRCODE='23514'; END IF;
    edges:=edges||jsonb_build_object(old_key,pushed.operation_id);
  END LOOP;
  WHILE edges ? tip LOOP
    next_id:=(edges->>tip)::uuid;
    SELECT * INTO pushed FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND operation_id=next_id;
    selected:=pushed.prepared_json::jsonb;
    IF selected->'source'->'baseline' IS DISTINCT FROM baseline THEN RAISE EXCEPTION 'publication push history is disconnected' USING ERRCODE='23514'; END IF;
    baseline:=jsonb_build_object('kind','push','publication',birbcrew_ts.job_publication_reference(pushed),
      'tree',((selected->'source'->'commit')-ARRAY['plan','qualification','facts'])||jsonb_build_object(
        'sourceTree',selected->'source'->'commit'->'facts'->'sourceTree','configuration',selected->'source'->'commit'->'facts'->'configuration'));
    tip:=selected->'recipe'->'plan'->'target'->>'hex'; count:=count+1;
    IF tip=ANY(visited) THEN RAISE EXCEPTION 'publication push history is cyclic' USING ERRCODE='23514'; END IF;
    visited:=array_append(visited,tip);
  END LOOP;
  IF count<>(SELECT count(*) FROM jsonb_object_keys(edges)) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(repeated) value WHERE NOT value=ANY(visited)) THEN
    RAISE EXCEPTION 'publication push history has unreachable records' USING ERRCODE='23514';
  END IF;
  RETURN jsonb_build_object('version',1,'repository',binding.record->'repository','transport',binding.record->'transport',
    'baseRef',fetched.prepared_json::jsonb->'recipe'->'plan'->'branch','bindingRevision',binding.revision,'authorizationDigest',binding.record->'scopeDigest',
    'commit',birbcrew_ts.job_publication_reference(committed)||jsonb_build_object('plan',body->'recipe'->'plan','qualification',body->'qualification',
      'facts',committed.state->'evidence'->'worker'->'facts'),'baseline',baseline,
    'remoteBase',birbcrew_ts.job_publication_reference(latest_base)||jsonb_build_object(
      'sourceTree',latest_base.state->'evidence'->'worker'->'facts'->'sourceTree','configuration',latest_base.state->'evidence'->'worker'->'facts'->'configuration'));
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_published_branch() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state->>'branch' IS NOT NULL THEN
      RAISE EXCEPTION 'branch display requires confirmed publication' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.state->>'branch' IS DISTINCT FROM OLD.state->>'branch' THEN
    IF NOT COALESCE(NEW.state->>'branch'='codex/crew-'||NEW.job_id::text AND EXISTS(
      SELECT 1 FROM birbcrew_ts.job_operations operation
      WHERE operation.owner_id=NEW.owner_id AND operation.job_id=NEW.job_id AND operation.kind='push_commit'
        AND operation.physical_start_nonce IS NOT NULL AND operation.prepared_json::jsonb->'version'='3'::jsonb
        AND operation.state->>'kind'='completed' AND operation.state->'result'->'isError'='false'::jsonb
        AND birbcrew_ts.job_confirmed_push_facts(operation)->>'ref'='refs/heads/'||(NEW.state->>'branch')
        AND operation.prepared_json::jsonb->>'bindingRevision'=(SELECT revision::text FROM birbcrew_ts.job_repository_bindings
          WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id ORDER BY revision DESC LIMIT 1)),false) THEN
      RAISE EXCEPTION 'branch display requires confirmed publication' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE birbcrew_ts.job_recovery_results DROP CONSTRAINT job_recovery_results_check;
ALTER TABLE birbcrew_ts.job_recovery_results ADD CONSTRAINT job_recovery_results_check CHECK ((COALESCE(
  (observation->>'jobId'=job_id::text AND observation->>'operationId'=operation_id::text
    AND observation->'phase'->>'kind'='completed' AND observation->'phase'->'exit'->'noDescendants'='true'::jsonb)
  OR (observation->'version'='2'::jsonb AND observation->>'kind'='completed'
    AND observation->'target'->>'ownerId'=owner_id AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
    AND observation->'target'->>'backend'=observation->'evidence'->>'backend'),false)) OR COALESCE(
  observation->'version'='3'::jsonb AND observation->>'kind'='completed' AND observation->'target'->>'ownerId'=owner_id
  AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
  AND observation->'target'->>'backend'='broker' AND observation->'evidence'->>'kind'='push_readback',false));
CREATE FUNCTION birbcrew_ts.check_job_reconciled_recovery_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND operation_id=NEW.operation_id;
  IF NOT birbcrew_ts.job_reconciled_push_matches(operation,NEW.observation) THEN
    RAISE EXCEPTION 'semantic recovery requires its accepted independent read' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_push_read_recovery BEFORE INSERT OR UPDATE ON birbcrew_ts.job_recovery_results
  FOR EACH ROW WHEN (NEW.observation->'version'='3'::jsonb) EXECUTE FUNCTION birbcrew_ts.check_job_reconciled_recovery_result();
