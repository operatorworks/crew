-- Saved observations and PR registration derive only from the operation journal.
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES
('create_draft_pr','{"version":1,"name":"create_draft_pr","backend":"broker","capability":"remote_write","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"4253050d1dca7ab5af96ba82158b319ba7e72aad57f7bf430f6d0b8a4c10379c"}'::jsonb),
('read_publication_state','{"version":1,"name":"read_publication_state","backend":"broker","capability":"github_read","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"1d510f696e6b2472fe3dfbd3cf49adf881a21ebd9040939fba2f572906f3a2b5"}'::jsonb),
('reply_to_pr','{"version":1,"name":"reply_to_pr","backend":"broker","capability":"remote_write","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"7a8d46f0e04221e5ebca3b12ee2e1463c54d9676e35e0062ca8b9137cf4c9e25"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

CREATE FUNCTION birbcrew_ts.job_metadata_current_exclusion(owner_key text,job_key uuid,current_generation bigint,operation_key uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE current_operation birbcrew_ts.job_operations;
BEGIN
  SELECT * INTO current_operation FROM birbcrew_ts.job_operations WHERE operation_id=operation_key;
  IF NOT FOUND THEN RETURN true; END IF;
  RETURN COALESCE(current_operation.owner_id=owner_key AND current_operation.job_id=job_key AND current_operation.generation=current_generation
    AND current_operation.origin_kind='native' AND current_operation.backend='broker'
    AND current_operation.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') AND current_operation.prepared_json::jsonb->'version'='4'::jsonb
    AND current_operation.physical_start_nonce IS NULL AND current_operation.state->>'kind' IN ('reserved','authorized','dispatched'),false);
END $$;
CREATE FUNCTION birbcrew_ts.job_publication_registration(owner_key text,job_key uuid,current_generation bigint,excluded_current uuid)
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
    prepared:=created.prepared_json::jsonb; facts:=created.state->'evidence'->'worker'->'facts';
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
CREATE FUNCTION birbcrew_ts.job_publication_observation_context(owner_key text,job_key uuid,current_generation bigint,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE source jsonb; registration jsonb;
BEGIN
  source:=birbcrew_ts.job_publication_observation_source(owner_key,job_key,current_generation);
  registration:=birbcrew_ts.job_publication_registration(owner_key,job_key,current_generation,excluded_current);
  RETURN jsonb_build_object('source',source,'registration',registration);
END $$;
CREATE FUNCTION birbcrew_ts.job_publication_observation_summary(source jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE passed integer:=0; failed integer:=0; not_run integer:=0; cancelled integer:=0; report jsonb; selection jsonb; publication text;
BEGIN
  IF source->>'kind'='fetched' THEN
    RETURN jsonb_build_object('kind','unpublished','commitId',NULL,'checks',jsonb_build_object('passed',0,'failed',0,'notRun',0,'cancelled',0));
  END IF;
  selection:=source->'selection';
  FOR report IN SELECT item->'report' FROM jsonb_array_elements(selection->'commit'->'qualification'->'reports') item LOOP
    IF report->>'kind'='not_run' THEN not_run:=not_run+1;
    ELSIF report->'postcondition'->>'kind'='unproven' THEN RAISE EXCEPTION 'publication summary requires valid qualification' USING ERRCODE='23514';
    ELSIF report->'execution'->>'kind'='terminated' OR report->'execution'->'command'->'timedOut'='true'::jsonb
      OR report->'execution'->'command'->'signal'<>'null'::jsonb THEN cancelled:=cancelled+1;
    ELSIF report->'execution'->'command'->'exitCode'='0'::jsonb THEN passed:=passed+1;
    ELSE failed:=failed+1; END IF;
  END LOOP;
  publication:=CASE WHEN selection->'baseline'->>'kind'='push'
    AND selection#>'{baseline,tree,sourceTree,commit}'=selection#>'{commit,facts,commit}'
    AND selection#>'{baseline,tree,sourceTree,gitTree}'=selection#>'{commit,facts,tree}' THEN 'published' ELSE 'unpublished' END;
  RETURN jsonb_build_object('kind',publication,'commitId',selection->'commit'->'producer'->'operationId',
    'checks',jsonb_build_object('passed',passed,'failed',failed,'notRun',not_run,'cancelled',cancelled));
END $$;
CREATE FUNCTION birbcrew_ts.job_publication_read_plan(context jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT jsonb_build_object('repository',source->'repository','jobId',source->'remoteBase'->'producer'->'jobId',
    'head','codex/crew-'||(source->'remoteBase'->'producer'->>'jobId'),'base',source->'baseRef',
    'registration',CASE WHEN context->'registration'='null'::jsonb THEN 'null'::jsonb ELSE context->'registration'->'identity' END)
  FROM (SELECT CASE context->'source'->>'kind' WHEN 'qualified' THEN context->'source'->'selection' ELSE context->'source' END AS source) selected
$$;
CREATE FUNCTION birbcrew_ts.job_publication_write_observation(owner_key text,job_key uuid,current_generation bigint,observation_key uuid,excluded_current uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE context jsonb; observed birbcrew_ts.job_operations; opening bigint; latest_opening bigint;
BEGIN
  context:=birbcrew_ts.job_publication_observation_context(owner_key,job_key,current_generation,excluded_current);
  IF NOT COALESCE(context->'source'->>'kind'='qualified' AND context->'source'->'selection'=
    birbcrew_ts.job_published_publication_source(owner_key,job_key,current_generation,(context#>>'{source,selection,commit,producer,operationId}')::uuid),false) THEN
    RAISE EXCEPTION 'metadata write requires its acknowledged published qualified source' USING ERRCODE='23514';
  END IF;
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
CREATE FUNCTION birbcrew_ts.require_metadata_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; context jsonb; source jsonb; recipe jsonb; plan jsonb; observation jsonb; facts jsonb; descriptor birbcrew_ts.job_operation_catalog; workspace jsonb;
BEGIN
  body:=operation.prepared_json::jsonb; recipe:=body->'recipe'; plan:=recipe->'plan';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind=operation.kind;
  context:=birbcrew_ts.job_publication_observation_context(operation.owner_id,operation.job_id,operation.generation,operation.operation_id);
  source:=CASE context->'source'->>'kind' WHEN 'qualified' THEN context->'source'->'selection' ELSE context->'source' END;
  SELECT broker_workspace INTO workspace FROM birbcrew_ts.job_executions WHERE owner_id=operation.owner_id AND job_id=operation.job_id
    AND generation=operation.generation AND state->>'kind'='active';
  IF NOT COALESCE(operation.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') AND operation.origin_kind='native'
    AND operation.backend='broker' AND operation.capability=CASE operation.kind WHEN 'read_publication_state' THEN 'github_read' ELSE 'remote_write' END
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.input->>'kind'=operation.kind
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND body->'version'='4'::jsonb AND body->>'backend'='broker' AND body->>'kind'=operation.kind
    AND body->>'descriptorDigest'=descriptor.descriptor_digest AND body->'bindingRevision'=source->'bindingRevision'
    AND body->'authorizationDigest'=source->'authorizationDigest' AND body->'workspaceLeaseDigest'=workspace->'workspaceLeaseDigest'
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
  observation:=birbcrew_ts.job_publication_write_observation(operation.owner_id,operation.job_id,operation.generation,
    (operation.input->>'observationId')::uuid,operation.operation_id);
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
REVOKE ALL ON FUNCTION birbcrew_ts.require_metadata_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

-- Existing preparation branches remain unchanged.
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
  IF NEW.kind IN ('read_publication_state','create_draft_pr','reply_to_pr') THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_metadata_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='push_commit' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_push_preparation(NEW);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind='commit_candidate' THEN
    IF NEW.prepared_json IS NULL AND NEW.state->>'kind'='cancelled' THEN RETURN NEW; END IF;
    IF bind OR first_start OR (TG_OP='UPDATE' AND OLD.physical_start_nonce IS NULL AND NEW.physical_start_nonce IS NOT NULL) THEN
      PERFORM birbcrew_ts.require_commit_preparation(NEW);
    END IF;
    RETURN NEW;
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
