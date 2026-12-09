-- Separate immutable observation/registration facts from ordinary active
-- admission. Every ordinary caller retains its original authority wrapper.
CREATE FUNCTION birbcrew_ts.job_publication_registration_history(owner_key text,job_key uuid,current_generation bigint,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE binding birbcrew_ts.job_repository_bindings; created birbcrew_ts.job_operations; selected jsonb:='null'; facts jsonb; prepared jsonb;
BEGIN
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

CREATE OR REPLACE FUNCTION birbcrew_ts.job_publication_registration(owner_key text,job_key uuid,current_generation bigint,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=owner_key AND job_id=job_key FOR UPDATE;
  IF NOT FOUND OR NOT birbcrew_ts.job_metadata_current_exclusion(owner_key,job_key,current_generation,excluded_current) THEN
    RAISE EXCEPTION 'registration cannot exclude a claimed or unrelated operation' USING ERRCODE='23514';
  END IF;
  RETURN birbcrew_ts.job_publication_registration_history(owner_key,job_key,current_generation,excluded_current);
END $$;

CREATE FUNCTION birbcrew_ts.job_publication_write_observation_history(owner_key text,job_key uuid,current_generation bigint,observation_key uuid,excluded_current uuid,context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE observed birbcrew_ts.job_operations; opening bigint; latest_opening bigint;
BEGIN
  SELECT * INTO observed FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND job_id=job_key AND operation_id=observation_key;
  IF NOT COALESCE(observed.kind='read_publication_state' AND observed.generation<=current_generation
    AND observed.prepared_json::jsonb->'version'='4'::jsonb AND observed.prepared_json::jsonb->'context'=context
    AND birbcrew_ts.job_metadata_acknowledged(observed)
    AND observed.state->'result'->'isError'='false'::jsonb AND observed.state->'evidence'->'worker'->'facts'->>'kind'='read_publication',false) THEN
    RAISE EXCEPTION 'metadata write requires its exact delivered and acknowledged read' USING ERRCODE='23514';
  END IF;
  SELECT min(sequence) INTO opening FROM birbcrew_ts.job_events WHERE owner_id=owner_key AND job_id=job_key
    AND event->'payload'->>'kind'='tool' AND event->'payload'->>'phase'='open' AND event->'payload'->>'operationId'=observation_key::text;
  SELECT max(event.sequence) INTO latest_opening FROM birbcrew_ts.job_events event JOIN birbcrew_ts.job_operations operation
    ON operation.owner_id=event.owner_id AND operation.job_id=event.job_id AND operation.operation_id::text=event.event->'payload'->>'operationId'
    WHERE operation.owner_id=owner_key AND operation.job_id=job_key AND operation.kind='read_publication_state'
      AND operation.prepared_json::jsonb->'version'='4'::jsonb AND operation.prepared_json::jsonb->'context'=context
      AND event.event->'payload'->>'kind'='tool' AND event.event->'payload'->>'phase'='open';
  IF opening IS NULL OR latest_opening IS DISTINCT FROM opening OR EXISTS(
    SELECT 1 FROM birbcrew_ts.job_operations operation JOIN birbcrew_ts.job_events event
      ON event.owner_id=operation.owner_id AND event.job_id=operation.job_id AND event.event->'payload'->>'operationId'=operation.operation_id::text
    WHERE operation.owner_id=owner_key AND operation.job_id=job_key AND operation.kind IN ('create_draft_pr','reply_to_pr')
      AND operation.operation_id IS DISTINCT FROM excluded_current AND operation.prepared_json::jsonb->'bindingRevision'=context#>'{source,selection,bindingRevision}'
      AND event.event->'payload'->>'kind'='tool' AND event.event->'payload'->>'phase'='open' AND event.sequence>opening) THEN
    RAISE EXCEPTION 'metadata write requires the newest relevant observation without a later mutation' USING ERRCODE='23514';
  END IF;
  RETURN birbcrew_ts.job_publication_reference(observed)||jsonb_build_object('contextDigest',
    birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(context)));
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.job_publication_write_observation(owner_key text,job_key uuid,current_generation bigint,observation_key uuid,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE context jsonb;
BEGIN
  context:=birbcrew_ts.job_publication_observation_context(owner_key,job_key,current_generation,excluded_current);
  IF NOT COALESCE(context->'source'->>'kind'='qualified' AND context->'source'->'selection'=
    birbcrew_ts.job_published_publication_source(owner_key,job_key,current_generation,(context#>>'{source,selection,commit,producer,operationId}')::uuid),false) THEN
    RAISE EXCEPTION 'metadata write requires its acknowledged published qualified source' USING ERRCODE='23514';
  END IF;
  RETURN birbcrew_ts.job_publication_write_observation_history(owner_key,job_key,current_generation,observation_key,excluded_current,context);
END $$;

CREATE FUNCTION birbcrew_ts.require_metadata_material(operation birbcrew_ts.job_operations,context jsonb) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; source jsonb; recipe jsonb; plan jsonb; observation jsonb; facts jsonb; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body:=operation.prepared_json::jsonb; recipe:=body->'recipe'; plan:=recipe->'plan';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=operation.kind;
  source:=CASE context->'source'->>'kind' WHEN 'qualified' THEN context->'source'->'selection' ELSE context->'source' END;
  IF NOT COALESCE(operation.kind IN ('read_publication_state','create_draft_pr','reply_to_pr')
    AND operation.backend='broker' AND operation.capability=CASE operation.kind WHEN 'read_publication_state' THEN 'github_read' ELSE 'remote_write' END
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.input->>'kind'=operation.kind
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND body->'version'='4'::jsonb AND body->>'backend'='broker' AND body->>'kind'=operation.kind
    AND body->>'descriptorDigest'=descriptor.descriptor_digest AND body->'bindingRevision'=source->'bindingRevision'
    AND body->'authorizationDigest'=source->'authorizationDigest'
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body),false) THEN
    RAISE EXCEPTION 'metadata requires exact current source, descriptor and workspace preparation' USING ERRCODE='23514';
  END IF;
  IF octet_length(operation.prepared_json)+73728>1048576 OR octet_length(body::text)+73728>1048576 THEN
    RAISE EXCEPTION 'metadata preparation must retain bounded acknowledgment headroom' USING ERRCODE='23514';
  END IF;
  IF operation.kind='read_publication_state' THEN
    IF NOT COALESCE(operation.input=jsonb_build_object('kind',operation.kind)
      AND birbcrew_ts.job_read_keys(body,ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe','context'])
      AND body->'context'=context AND recipe=jsonb_build_object('kind','read_publication','plan',birbcrew_ts.job_publication_read_plan(context),
        'observationId',operation.operation_id,'publication',birbcrew_ts.job_publication_observation_summary(context->'source')),false) THEN
      RAISE EXCEPTION 'publication read requires its fixed context and honest qualification summary' USING ERRCODE='23514';
    END IF;
    RETURN;
  END IF;
  IF NOT COALESCE(source->'baseline'->>'kind'='push'
    AND source#>'{baseline,tree,sourceTree,commit}'=source#>'{commit,facts,commit}'
    AND source#>'{baseline,tree,sourceTree,gitTree}'=source#>'{commit,facts,tree}',false) THEN
    RAISE EXCEPTION 'metadata write requires its acknowledged published qualified source' USING ERRCODE='23514';
  END IF;
  observation:=birbcrew_ts.job_publication_write_observation_history(operation.owner_id,operation.job_id,operation.generation,
    (operation.input->>'observationId')::uuid,operation.operation_id,context);
  SELECT state->'evidence'->'worker'->'facts'->'observation' INTO facts FROM birbcrew_ts.job_operations
    WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND operation_id::text=operation.input->>'observationId';
  IF NOT COALESCE(context->'source'->>'kind'='qualified' AND body->'source'=source AND body->'observation'=observation
    AND birbcrew_ts.job_read_uuid(operation.input->'observationId') AND jsonb_typeof(operation.input->'body')='string'
    AND octet_length(operation.input->>'body')<=60000 AND recipe->>'kind'=CASE operation.kind WHEN 'create_draft_pr' THEN 'publication_draft' ELSE 'publication_reply' END
    AND birbcrew_ts.job_publication_write_observation_matches(recipe->>'kind',plan,facts),false) THEN
    RAISE EXCEPTION 'metadata requires exact acknowledged published observation and literal body' USING ERRCODE='23514';
  END IF;
  IF operation.kind='create_draft_pr' THEN
    IF NOT COALESCE(birbcrew_ts.job_read_keys(operation.input,ARRAY['kind','observationId','title','body']) AND context->'registration'='null'::jsonb
      AND jsonb_typeof(operation.input->'title')='string' AND octet_length(operation.input->>'title') BETWEEN 1 AND 256
      AND birbcrew_ts.job_read_keys(body,ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','source','observation','recipe'])
      AND recipe=jsonb_build_object('kind','publication_draft','plan',jsonb_build_object('repository',source->'repository','repositoryId',facts->'repository'->'id',
        'jobId',operation.job_id,'operationId',operation.operation_id,'principalId',facts->'principal'->'id','head','codex/crew-'||operation.job_id::text,
        'base',source->'baseRef','target',source->'commit'->'facts'->'commit','baseCommit',source->'remoteBase'->'sourceTree'->'commit',
        'text',operation.input->'body','title',operation.input->'title')),false) THEN
      RAISE EXCEPTION 'draft requires the exact observed unregistered branch and marked literal plan' USING ERRCODE='23514';
    END IF;
  ELSE
    IF NOT COALESCE(birbcrew_ts.job_read_keys(operation.input,ARRAY['kind','observationId','body']) AND context->'registration'<>'null'::jsonb
      AND birbcrew_ts.job_read_keys(body,ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','source','observation','recipe','registration'])
      AND body->'registration'=context->'registration' AND recipe=jsonb_build_object('kind','publication_reply','plan',jsonb_build_object(
        'repository',source->'repository','repositoryId',facts->'repository'->'id','jobId',operation.job_id,'operationId',operation.operation_id,
        'principalId',facts->'principal'->'id','head','codex/crew-'||operation.job_id::text,'base',source->'baseRef','target',source->'commit'->'facts'->'commit',
        'baseCommit',source->'remoteBase'->'sourceTree'->'commit','text',operation.input->'body','number',context#>'{registration,identity,number}',
        'pullId',context#>'{registration,identity,id}','nodeId',context#>'{registration,identity,nodeId}')),false) THEN
      RAISE EXCEPTION 'reply requires its exact registered PR and marked literal plan' USING ERRCODE='23514';
    END IF;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.require_metadata_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE context jsonb; workspace jsonb;
BEGIN
  context:=birbcrew_ts.job_publication_observation_context(operation.owner_id,operation.job_id,operation.generation,operation.operation_id);
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  IF NOT COALESCE(operation.origin_kind='native' AND operation.prepared_json::jsonb->'workspaceLeaseDigest'=workspace->'workspaceLeaseDigest',false) THEN
    RAISE EXCEPTION 'metadata requires exact current source, descriptor and workspace preparation' USING ERRCODE='23514';
  END IF;
  PERFORM birbcrew_ts.require_metadata_material(operation,context);
END $$;

-- Rebuild metadata context from acknowledged history, without an invented
-- active execution. A later or unresolved observation/creation remains a hold.
CREATE FUNCTION birbcrew_ts.job_publication_renewal_context(owner_key text,operation_key uuid) RETURNS jsonb LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations; source jsonb; context jsonb;
BEGIN
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=owner_key AND operation_id=operation_key;
  IF original.kind NOT IN ('create_draft_pr','reply_to_pr') OR original.kind IS NULL THEN
    RAISE EXCEPTION 'metadata renewal requires a saved publication write' USING ERRCODE='23514';
  END IF;
  source:=birbcrew_ts.job_publication_renewal_source(owner_key,operation_key);
  context:=jsonb_build_object('source',jsonb_build_object('version',1,'kind','qualified','selection',source),
    'registration',birbcrew_ts.job_publication_registration_history(original.owner_id,original.job_id,original.generation,original.operation_id));
  PERFORM birbcrew_ts.require_metadata_material(original,context);
  RETURN context;
END $$;

REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_registration_history(text,uuid,bigint,uuid),
  birbcrew_ts.job_publication_write_observation_history(text,uuid,bigint,uuid,uuid,jsonb),
  birbcrew_ts.require_metadata_material(birbcrew_ts.job_operations,jsonb),
  birbcrew_ts.job_publication_renewal_context(text,uuid) FROM PUBLIC;
