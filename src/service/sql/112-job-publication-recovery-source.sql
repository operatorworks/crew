-- The common history fold has no active-execution projection. Ordinary
-- publication retains its running-job and active-workspace admission wrapper.
CREATE FUNCTION birbcrew_ts.job_publication_history(owner_key text,job_key uuid,current_generation bigint,commit_key uuid,excluded_push uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE committed birbcrew_ts.job_operations; frozen birbcrew_ts.job_operations; fetched birbcrew_ts.job_operations;
  pushed birbcrew_ts.job_operations; binding birbcrew_ts.job_repository_bindings;
  baseline jsonb; body jsonb; selected jsonb; original_fetch jsonb; edges jsonb:='{}'; repeated jsonb:='[]';
  visited text[]:=ARRAY['unborn']; tip text:='unborn'; next_id uuid; count integer:=0; old_key text; new_key text;
  base_read birbcrew_ts.job_operations; latest_base birbcrew_ts.job_operations; opening bigint; latest_opening bigint:=-1;
BEGIN
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=owner_key AND job_id=job_key ORDER BY revision DESC LIMIT 1;
  SELECT * INTO committed FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND operation_id=commit_key AND kind='commit_candidate';
  body:=committed.prepared_json::jsonb;
  IF NOT COALESCE(binding.revision IS NOT NULL AND committed.generation<=current_generation
    AND birbcrew_ts.job_commit_source_retired(committed) AND committed.state->'result'->'isError'='false'::jsonb
    AND body->'version'='2'::jsonb AND body->>'bindingRevision'=binding.revision::text AND body->'authorizationDigest'=binding.record->'scopeDigest'
    AND birbcrew_ts.job_git_configuration_receipt_matches(committed.state->'evidence'->'worker'->'facts'->'configuration',
      committed.state->'evidence'->'worker'->'facts'->'sourceTree')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations child WHERE child.owner_id=owner_key AND child.job_id=job_key
      AND child.kind='commit_candidate' AND child.state->>'kind'<>'cancelled' AND child.prepared_json::jsonb->>'bindingRevision'=binding.revision::text
      AND child.prepared_json::jsonb->'parent'->'commit'=committed.state->'evidence'->'worker'->'facts'->'commit'),false) THEN
    RAISE EXCEPTION 'publication requires the current acknowledged qualified commit' USING ERRCODE='23514';
  END IF;
  PERFORM birbcrew_ts.require_commit_material(committed);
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

CREATE OR REPLACE FUNCTION birbcrew_ts.job_publication_source(owner_key text,job_key uuid,current_generation bigint,commit_key uuid,excluded_push uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE committed birbcrew_ts.job_operations; projection birbcrew_ts.job_operations; workspace jsonb; body jsonb; selection jsonb;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key AND state->>'desired'='running'
    AND state->>'work' NOT IN ('merged','closed_unmerged') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'publication requires a running job' USING ERRCODE='23514'; END IF;
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=owner_key AND job_id=job_key
    AND generation=current_generation AND state->>'kind'='active';
  IF workspace IS NULL THEN
    RAISE EXCEPTION 'publication requires the current acknowledged qualified commit' USING ERRCODE='23514';
  END IF;
  selection:=birbcrew_ts.job_publication_history(owner_key,job_key,current_generation,commit_key,excluded_push);
  SELECT * INTO committed FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND operation_id=commit_key AND kind='commit_candidate';
  body:=committed.prepared_json::jsonb;
  projection:=committed; projection.generation:=current_generation;
  projection.prepared_json:=birbcrew_ts.job_preparation_canonical(jsonb_set(body,'{workspaceLeaseDigest}',workspace->'workspaceLeaseDigest'));
  PERFORM birbcrew_ts.require_commit_preparation(projection);
  RETURN selection;
END $$;

-- This is a provenance comparison only. Offer/consent/grant/start each apply
-- their own authority predicates; this function cannot authorize an effect.
CREATE FUNCTION birbcrew_ts.job_publication_renewal_source(owner_key text,operation_key uuid) RETURNS jsonb LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; prepared jsonb; selected jsonb;
BEGIN
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND operation_id=operation_key;
  prepared:=original.prepared_json::jsonb;
  IF original.generation IS NULL OR original.backend IS DISTINCT FROM 'broker'
    OR birbcrew_ts.job_publication_renewal_projection(prepared) IS NULL THEN
    RAISE EXCEPTION 'publication renewal requires saved publication material' USING ERRCODE='23514';
  END IF;
  selected:=birbcrew_ts.job_publication_history(original.owner_id,original.job_id,original.generation,
    (prepared#>>'{source,commit,producer,operationId}')::uuid,CASE WHEN original.kind='push_commit' THEN original.operation_id END);
  IF selected IS DISTINCT FROM prepared->'source' THEN
    RAISE EXCEPTION 'publication renewal source changed' USING ERRCODE='23514';
  END IF;
  RETURN selected;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_history(text,uuid,bigint,uuid,uuid),
  birbcrew_ts.job_publication_renewal_source(text,uuid) FROM PUBLIC;
