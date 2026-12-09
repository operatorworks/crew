-- A publication observation selects local provenance before any credentialed
-- read. Qualified-but-unpushed state is explicit; invalid history cannot fall
-- back to an apparently unpublished fetch.
CREATE FUNCTION birbcrew_ts.job_publication_observation_source(owner_key text,job_key uuid,current_generation bigint)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE binding birbcrew_ts.job_repository_bindings; workspace jsonb; committed uuid; leaves bigint;
  fetched birbcrew_ts.job_operations; latest birbcrew_ts.job_operations; opening bigint; latest_opening bigint:=-1;
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key
    AND state->>'desired'='running' AND state->>'work' NOT IN ('merged','closed_unmerged') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'publication observation requires a running job' USING ERRCODE='23514'; END IF;
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings
    WHERE owner_id=owner_key AND job_id=job_key ORDER BY revision DESC LIMIT 1;
  SELECT execution.broker_workspace INTO workspace FROM birbcrew_ts.job_executions execution CROSS JOIN birbcrew_ts.recovery_control control
    WHERE execution.owner_id=owner_key AND execution.job_id=job_key AND execution.generation=current_generation AND execution.state->>'kind'='active'
    AND execution.broker_workspace->>'adoptionId'=execution.adoption_id::text
    AND execution.broker_workspace->'identity'->>'installationId'=control.installation_id::text
    AND execution.broker_workspace->'identity'->>'instanceId'=control.instance_id::text;
  IF NOT COALESCE(binding.revision IS NOT NULL AND workspace IS NOT NULL
    AND workspace->>'jobId'=job_key::text AND workspace->>'generation'=current_generation::text
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority authority WHERE authority.owner_id=owner_key AND authority.job_id=job_key
      AND authority.generation=current_generation AND authority.adoption_id::text=workspace->>'adoptionId' AND authority.phase='active')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key
      AND state->>'repository'=(binding.record->'repository'->>'owner')||'/'||(binding.record->'repository'->>'name')),false) THEN
    RAISE EXCEPTION 'publication observation requires current repository and workspace authority' USING ERRCODE='23514';
  END IF;
  SELECT count(*),(array_agg(operation.operation_id))[1] INTO leaves,committed
    FROM birbcrew_ts.job_operations operation WHERE operation.owner_id=owner_key AND operation.job_id=job_key
    AND operation.kind='commit_candidate' AND operation.state->>'kind'<>'cancelled'
    AND (operation.prepared_json IS NULL OR operation.prepared_json::jsonb->>'bindingRevision'=binding.revision::text)
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations child WHERE child.owner_id=owner_key AND child.job_id=job_key
      AND child.kind='commit_candidate' AND child.state->>'kind'<>'cancelled' AND child.prepared_json::jsonb->>'bindingRevision'=binding.revision::text
      AND child.prepared_json::jsonb->'parent'->'commit'=operation.state->'evidence'->'worker'->'facts'->'commit');
  IF leaves>0 THEN
    IF leaves<>1 THEN RAISE EXCEPTION 'publication observation has conflicting qualified tips' USING ERRCODE='23514'; END IF;
    RETURN jsonb_build_object('version',1,'kind','qualified',
      'selection',birbcrew_ts.job_publication_source(owner_key,job_key,current_generation,committed,NULL));
  END IF;
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation WHERE operation.owner_id=owner_key AND operation.job_id=job_key
    AND operation.kind IN ('commit_candidate','push_commit') AND operation.state->>'kind'<>'cancelled'
    AND (operation.prepared_json IS NULL OR operation.prepared_json::jsonb->>'bindingRevision'=binding.revision::text)) THEN
    RAISE EXCEPTION 'publication observation cannot discard unsettled publication history' USING ERRCODE='23514';
  END IF;
  FOR fetched IN SELECT * FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND kind='fetch_repository'
    AND state->>'kind' NOT IN ('cancelled','cancelled_unstarted') AND prepared_json::jsonb->>'bindingRevision'=binding.revision::text LOOP
    SELECT min(sequence) INTO opening FROM birbcrew_ts.job_events WHERE owner_id=owner_key AND job_id=job_key
      AND event->'payload'->>'kind'='tool' AND event->'payload'->>'phase'='open' AND event->'payload'->>'operationId'=fetched.operation_id::text;
    IF NOT COALESCE(opening IS NOT NULL AND fetched.generation<=current_generation AND birbcrew_ts.job_commit_source_retired(fetched)
      AND fetched.state->'result'->'isError'='false'::jsonb AND fetched.prepared_json::jsonb->'version'='1'::jsonb
      AND fetched.prepared_json::jsonb->'authorizationDigest'=binding.record->'scopeDigest'
      AND fetched.prepared_json::jsonb->'recipe'->>'kind'='fetch'
      AND fetched.prepared_json::jsonb->'recipe'->'plan'->'repository'=binding.record->'repository'
      AND fetched.prepared_json::jsonb->'recipe'->'plan'->'transport'=binding.record->'transport'
      AND fetched.prepared_json::jsonb->'workspaceLeaseDigest'=workspace->'workspaceLeaseDigest'
      AND fetched.state->'evidence'->'start'->'installationId'=workspace->'identity'->'installationId'
      AND fetched.state->'evidence'->'start'->'instanceId'=workspace->'identity'->'instanceId'
      AND fetched.state->'evidence'->'worker'->'facts'->>'kind'='fetch'
      AND birbcrew_ts.job_git_configuration_receipt_matches(fetched.state->'evidence'->'worker'->'facts'->'configuration',
        fetched.state->'evidence'->'worker'->'facts'->'sourceTree'),false) THEN
      RAISE EXCEPTION 'publication observation requires settled acknowledged fetch history' USING ERRCODE='23514';
    END IF;
    IF opening>latest_opening THEN latest:=fetched; latest_opening:=opening; END IF;
  END LOOP;
  IF latest.operation_id IS NULL THEN RAISE EXCEPTION 'publication observation has no acknowledged fetch' USING ERRCODE='23514'; END IF;
  RETURN jsonb_build_object('version',1,'kind','fetched','repository',binding.record->'repository','transport',binding.record->'transport',
    'baseRef',latest.prepared_json::jsonb->'recipe'->'plan'->'branch','bindingRevision',binding.revision,'authorizationDigest',binding.record->'scopeDigest',
    'remoteBase',birbcrew_ts.job_publication_reference(latest)||jsonb_build_object('sourceTree',latest.state->'evidence'->'worker'->'facts'->'sourceTree',
      'configuration',latest.state->'evidence'->'worker'->'facts'->'configuration'));
END $$;
