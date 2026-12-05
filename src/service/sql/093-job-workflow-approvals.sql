ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('push_commit',
'{"version":1,"name":"push_commit","backend":"broker","capability":"remote_write","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"5e43a299d95e8774103920fc1d614ecb2f132d18ac04239ecb1e851233ec2ff4"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

ALTER TABLE birbcrew_ts.job_cards DROP CONSTRAINT job_repository_approval_scope;
ALTER TABLE birbcrew_ts.job_cards ADD CONSTRAINT job_publication_approval_scope CHECK (approval_scope IS NULL OR COALESCE(
  body->>'kind'='approval' AND episode_id IS NOT NULL AND native_call_id IS NOT NULL AND octet_length(approval_scope::text)<=8192
  AND approval_scope->>'kind' IN ('repository_binding','workflow_publication') AND approval_scope->'version'='1'::jsonb
  AND approval_scope->>'ownerId'=owner_id AND approval_scope->>'jobId'=job_id::text
  AND (approval_scope->>'kind'<>'workflow_publication' OR approval_scope->'requiresApproval'='true'::jsonb)
  AND body->>'scopeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(approval_scope)),false));

CREATE TABLE birbcrew_ts.job_workflow_grants (
  grant_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  card_id uuid NOT NULL UNIQUE REFERENCES birbcrew_ts.job_cards(card_id),
  command_id uuid NOT NULL,
  device_id uuid NOT NULL,
  source_event_sequence bigint NOT NULL,
  scope jsonb NOT NULL CHECK (octet_length(scope::text)<=8192),
  scope_digest text NOT NULL CHECK (scope_digest ~ '^[a-f0-9]{64}$'),
  receipt_digest text NOT NULL CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  consumed_by uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(owner_id,job_id,command_id) REFERENCES birbcrew_ts.job_commands(owner_id,job_id,command_id),
  FOREIGN KEY(owner_id,device_id) REFERENCES birbcrew_ts.devices(owner_id,device_id),
  FOREIGN KEY(job_id,source_event_sequence) REFERENCES birbcrew_ts.job_events(job_id,sequence),
  FOREIGN KEY(owner_id,job_id,consumed_by) REFERENCES birbcrew_ts.job_operations(owner_id,job_id,operation_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX job_workflow_unconsumed_scope ON birbcrew_ts.job_workflow_grants(owner_id,job_id,scope_digest) WHERE consumed_by IS NULL;

CREATE FUNCTION birbcrew_ts.check_job_workflow_grant() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE command birbcrew_ts.job_commands; card birbcrew_ts.job_cards; source birbcrew_ts.job_events;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.consumed_by IS NOT NULL OR NEW.consumed_by IS NULL OR NEW.consumed_by IS NOT DISTINCT FROM OLD.consumed_by
      OR (to_jsonb(NEW)-'consumed_by') IS DISTINCT FROM (to_jsonb(OLD)-'consumed_by') THEN
      RAISE EXCEPTION 'immutable workflow grant; only one consumption is allowed' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND command_id=NEW.command_id;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND card_id=NEW.card_id;
  SELECT * INTO source FROM birbcrew_ts.job_events WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND sequence=NEW.source_event_sequence;
  IF NOT COALESCE(NEW.grant_id=NEW.card_id AND NEW.consumed_by IS NULL AND command.device_id=NEW.device_id
    AND command.payload=jsonb_build_object('kind','decide','cardId',NEW.card_id,'version',card.version,'choice','approve')
    AND command.receipt->'outcome'->>'kind'='applied' AND command.receipt->>'deviceId'=NEW.device_id::text
    AND NEW.receipt_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(command.receipt))
    AND card.closed_at IS NOT NULL AND card.approval_scope=NEW.scope AND NEW.scope->>'kind'='workflow_publication'
    AND NEW.scope->'requiresApproval'='true'::jsonb AND NEW.scope->>'ownerId'=NEW.owner_id AND NEW.scope->>'jobId'=NEW.job_id::text
    AND NEW.scope_digest=card.body->>'scopeDigest' AND NEW.scope_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.scope))
    AND source.event->>'provenance'='owner' AND source.event->'payload'=jsonb_build_object('kind','card_closed','cardId',card.card_id,'version',card.version,'resolution','approved')
    AND source.sequence<(command.receipt->'outcome'->>'eventSequence')::bigint
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation WHERE operation.owner_id=NEW.owner_id AND operation.job_id=NEW.job_id
      AND operation.operation_id::text=card.body->>'operationId' AND operation.episode_id=card.episode_id AND operation.native_call_id=card.native_call_id
      AND operation.kind='push_commit' AND operation.input->>'commitId'=NEW.scope->>'commitId'
      AND operation.state='{"kind":"cancelled","reason":"owner_approval"}'::jsonb AND operation.delivered_at IS NOT NULL
      AND operation.prepared_json IS NULL AND operation.physical_start_nonce IS NULL),false) THEN
    RAISE EXCEPTION 'workflow grant requires exact applied owner approval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_workflow_grant_check BEFORE INSERT OR UPDATE ON birbcrew_ts.job_workflow_grants
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_workflow_grant();

CREATE FUNCTION birbcrew_ts.check_job_workflow_consumption() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF NEW.consumed_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation
    WHERE operation.owner_id=NEW.owner_id AND operation.job_id=NEW.job_id AND operation.operation_id=NEW.consumed_by AND operation.kind='push_commit'
      AND operation.prepared_json::jsonb->'version'='3'::jsonb AND operation.prepared_json::jsonb->'workflow'=jsonb_build_object('kind','approved',
        'scope',NEW.scope,'grantId',NEW.grant_id,'commandId',NEW.command_id,'receiptDigest',NEW.receipt_digest)) THEN
    RAISE EXCEPTION 'workflow grant consumption requires its exact publication operation' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER job_workflow_consumption AFTER INSERT OR UPDATE ON birbcrew_ts.job_workflow_grants DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_workflow_consumption();

CREATE FUNCTION birbcrew_ts.protect_job_workflow_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable workflow grant history' USING ERRCODE='23514';
END $$;
CREATE TRIGGER job_workflow_grant_history BEFORE DELETE OR TRUNCATE ON birbcrew_ts.job_workflow_grants
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_workflow_grant();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_workflow_grants
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.protect_workflow_owner_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_workflow_grants WHERE owner_id=OLD.owner_id AND job_id=OLD.job_id AND command_id=OLD.command_id)
    AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'immutable workflow approval command' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workflow_owner_evidence BEFORE UPDATE OR DELETE ON birbcrew_ts.job_commands
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_workflow_owner_evidence();

CREATE FUNCTION birbcrew_ts.job_publication_reference(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT jsonb_build_object('producer',operation.state->'target',
    'completionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.state)),
    'retirementDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.effect_result_receipt)))
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_reference(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.job_publication_source(owner_key text,job_key uuid,current_generation bigint,commit_key uuid,excluded_push uuid)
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
      AND pushed.state->'result'->'isError'='false'::jsonb AND pushed.state->'evidence'->'exit'=jsonb_build_object('kind','exit','code',0)
      AND pushed.state->'evidence'->'worker'->'facts'->>'kind'='push'
      AND pushed.state->'evidence'->'worker'->'facts'->'target'=selected->'recipe'->'plan'->'target',false) THEN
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
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_source(text,uuid,bigint,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.job_workflow_scope_matches(scope jsonb,source jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(scope->>'analysis' IN ('complete','incomplete') AND jsonb_typeof(scope->'requiresApproval')='boolean'
    AND scope->>'comparisonDigest' ~ '^[a-f0-9]{64}$'
    AND scope-ARRAY['analysis','requiresApproval','comparisonDigest']=jsonb_build_object('kind','workflow_publication','version',1,
      'ownerId',source->'commit'->'producer'->'ownerId','jobId',source->'commit'->'producer'->'jobId',
      'repository',source->'repository','transport',source->'transport','bindingRevision',source->'bindingRevision','authorizationDigest',source->'authorizationDigest',
      'baseRef',source->'baseRef','branch','codex/crew-'||(source->'commit'->'producer'->>'jobId'),
      'expectedOld',CASE WHEN source->'baseline'->>'kind'='fetch' THEN 'null'::jsonb ELSE source->'baseline'->'tree'->'sourceTree'->'commit' END,
      'baseCommit',source->'remoteBase'->'sourceTree'->'commit','comparisonBase',source->'baseline'->'tree'->'sourceTree'->'commit',
      'target',source->'commit'->'facts'->'commit',
      'commitId',source->'commit'->'producer'->'operationId','candidateId',source->'commit'->'qualification'->'candidate'->'candidateId',
      'tree',source->'commit'->'qualification'->'candidate'->'gitTree','treeDigest',source->'commit'->'qualification'->'candidate'->'treeDigest'),false)
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_workflow_scope_matches(jsonb,jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_repository_approval() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; source jsonb;
BEGIN
  IF NEW.approval_scope IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id
    AND operation_id::text=NEW.body->>'operationId' AND episode_id=NEW.episode_id AND native_call_id=NEW.native_call_id;
  IF NOT COALESCE(operation.state='{"kind":"cancelled","reason":"owner_approval"}'::jsonb AND operation.prepared_json IS NULL
    AND operation.physical_start_nonce IS NULL AND operation.delivered_at IS NULL AND operation.input->>'kind'=operation.kind,false) THEN
    RAISE EXCEPTION 'publication approval requires an exact never-dispatched request' USING ERRCODE='23514';
  END IF;
  IF NEW.approval_scope->>'kind'='workflow_publication' THEN
    IF operation.kind<>'push_commit' THEN RAISE EXCEPTION 'workflow approval requires a push proposal' USING ERRCODE='23514'; END IF;
    source:=birbcrew_ts.job_publication_source(operation.owner_id,operation.job_id,operation.generation,(operation.input->>'commitId')::uuid,operation.operation_id);
    IF NOT COALESCE(birbcrew_ts.job_workflow_scope_matches(NEW.approval_scope,source) AND NEW.approval_scope->'requiresApproval'='true'::jsonb,false) THEN
      RAISE EXCEPTION 'workflow approval requires exact current publication source' USING ERRCODE='23514';
    END IF;
  ELSIF NOT COALESCE(operation.kind IN ('read_github_issue','fetch_repository') AND operation.input->'repository'=NEW.approval_scope->'repository'
    AND (operation.kind<>'fetch_repository' OR operation.input->'transport'=NEW.approval_scope->'transport'),false) THEN
    RAISE EXCEPTION 'repository approval requires exact never-dispatched request' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION birbcrew_ts.require_push_preparation(operation birbcrew_ts.job_operations) RETURNS void LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; source jsonb; plan jsonb; workflow jsonb; scope jsonb; descriptor birbcrew_ts.job_operation_catalog;
BEGIN
  body:=operation.prepared_json::jsonb; plan:=body->'recipe'->'plan'; workflow:=body->'workflow'; scope:=workflow->'scope';
  SELECT * INTO descriptor FROM birbcrew_ts.job_operation_catalog WHERE kind='push_commit';
  IF NOT COALESCE(operation.kind='push_commit' AND operation.backend='broker' AND operation.capability='remote_write'
    AND operation.physical_start_protocol='sql_nonce_v1' AND operation.input ?& ARRAY['kind','commitId']
    AND operation.input-ARRAY['kind','commitId']='{}'::jsonb AND operation.input->>'kind'='push_commit'
    AND operation.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(operation.input))
    AND operation.prepared_json=birbcrew_ts.job_preparation_canonical(body)
    AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','source','workflow','recipe']
    AND body-ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','source','workflow','recipe']='{}'::jsonb
    AND body->'version'='3'::jsonb AND body->>'backend'='broker' AND body->>'kind'='push_commit'
    AND body->>'descriptorDigest'=descriptor.descriptor_digest AND body->'recipe'=jsonb_build_object('kind','push','plan',plan),false) THEN
    RAISE EXCEPTION 'push requires exact source-bound broker preparation' USING ERRCODE='23514';
  END IF;
  source:=birbcrew_ts.job_publication_source(operation.owner_id,operation.job_id,operation.generation,(operation.input->>'commitId')::uuid,operation.operation_id);
  IF NOT COALESCE(body->'source'=source AND body->'bindingRevision'=source->'bindingRevision' AND body->'authorizationDigest'=source->'authorizationDigest'
    AND plan=jsonb_build_object('jobId',operation.job_id,'operationId',operation.operation_id,'repository',source->'repository','transport',source->'transport',
      'expectedOld',scope->'expectedOld','target',source->'commit'->'facts'->'commit')
    AND birbcrew_ts.job_workflow_scope_matches(scope,source)
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_executions execution WHERE execution.owner_id=operation.owner_id AND execution.job_id=operation.job_id
      AND execution.generation=operation.generation AND execution.state->>'kind'='active'
      AND execution.broker_workspace->'workspaceLeaseDigest'=body->'workspaceLeaseDigest'),false) THEN
    RAISE EXCEPTION 'push requires the current exact publication source and workspace' USING ERRCODE='23514';
  END IF;
  IF workflow->>'kind'='unchanged' THEN
    IF workflow IS DISTINCT FROM jsonb_build_object('kind','unchanged','scope',scope) OR scope->'requiresApproval' IS DISTINCT FROM 'false'::jsonb THEN
      RAISE EXCEPTION 'unchanged configuration cannot claim owner approval' USING ERRCODE='23514';
    END IF;
  ELSIF NOT COALESCE(workflow->>'kind'='approved' AND scope->'requiresApproval'='true'::jsonb
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_workflow_grants permission WHERE permission.owner_id=operation.owner_id AND permission.job_id=operation.job_id
      AND permission.consumed_by=operation.operation_id AND workflow=jsonb_build_object('kind','approved','scope',permission.scope,'grantId',permission.grant_id,
        'commandId',permission.command_id,'receiptDigest',permission.receipt_digest)),false) THEN
    RAISE EXCEPTION 'workflow changes require exact single-use owner approval' USING ERRCODE='23514';
  END IF;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.require_push_preparation(birbcrew_ts.job_operations) FROM PUBLIC;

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


CREATE FUNCTION birbcrew_ts.job_push_prewrite_refusal_matches(facts jsonb,prepared jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(prepared->'version'='3'::jsonb
    AND facts-ARRAY['observation']=jsonb_build_object('kind','push_refused','baseRef','refs/heads/'||(prepared->'source'->>'baseRef'),
      'expectedBase',prepared->'source'->'remoteBase'->'sourceTree'->'commit')
    AND (facts->'observation'='{"kind":"unavailable"}'::jsonb OR
      (facts->'observation'->>'kind'='changed' AND (facts->'observation')-ARRAY['kind','tip']='{}'::jsonb
        AND facts->'observation' ? 'tip' AND facts->'observation'->'tip' IS DISTINCT FROM facts->'expectedBase'
        AND (facts->'observation'->'tip'='null'::jsonb OR
          (jsonb_typeof(facts->'observation'->'tip')='object' AND (facts->'observation'->'tip')-ARRAY['format','hex']='{}'::jsonb
            AND facts->'observation'->'tip'->'format'=facts->'expectedBase'->'format'
            AND ((facts->'expectedBase'->>'format'='sha1' AND facts->'observation'->'tip'->>'hex' ~ '^[a-f0-9]{40}$')
              OR (facts->'expectedBase'->>'format'='sha256' AND facts->'observation'->'tip'->>'hex' ~ '^[a-f0-9]{64}$')))))),false)
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_push_prewrite_refusal_matches(jsonb,jsonb) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.check_job_push_result() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb; evidence jsonb; facts jsonb; ref text;
BEGIN
  IF NEW.kind<>'push_commit' THEN RETURN NEW; END IF;
  IF NEW.runtime_result_receipt IS NOT NULL THEN RAISE EXCEPTION 'push requires full broker retirement' USING ERRCODE='23514'; END IF;
  IF NEW.state->>'kind'='completed' THEN
    IF TG_OP='INSERT' THEN RAISE EXCEPTION 'push requires its original physical start' USING ERRCODE='23514'; END IF;
    prepared:=NEW.prepared_json::jsonb; evidence:=NEW.state->'evidence'; facts:=evidence->'worker'->'facts'; ref:='refs/heads/codex/crew-'||NEW.job_id::text;
    IF NOT COALESCE(NEW.state->'version'='2'::jsonb AND prepared->'version'='3'::jsonb AND OLD.physical_start_nonce IS NOT NULL
      AND evidence->>'backend'='broker' AND evidence->'start'=birbcrew_ts.job_physical_start_receipt(OLD)
      AND evidence->'exit'=jsonb_build_object('kind','exit','code',0)
      AND (facts=jsonb_build_object('kind','push','target',prepared->'recipe'->'plan'->'target','ref',ref,
        'readback',jsonb_build_object('kind','verified','target',prepared->'recipe'->'plan'->'target','ref',ref))
        OR birbcrew_ts.job_push_prewrite_refusal_matches(facts,prepared))
      AND evidence->'worker'->'version'='1'::jsonb
      AND evidence->'worker'->>'factsDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(facts))
      AND evidence->'worker'->>'recipeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(prepared->'recipe'))
      AND NEW.state->'result'->'isError'=to_jsonb(facts->>'kind'='push_refused') AND (NEW.state->'result'->>'text')::jsonb=facts,false) THEN
      RAISE EXCEPTION 'push completion requires its exact branch, target and verified readback' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_push_result BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_push_result();

CREATE FUNCTION birbcrew_ts.check_job_published_branch() RETURNS trigger LANGUAGE plpgsql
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
        AND operation.state->'evidence'->'worker'->'facts'->>'ref'='refs/heads/'||(NEW.state->>'branch')
        AND operation.prepared_json::jsonb->>'bindingRevision'=(SELECT revision::text FROM birbcrew_ts.job_repository_bindings
          WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id ORDER BY revision DESC LIMIT 1)),false) THEN
      RAISE EXCEPTION 'branch display requires confirmed publication' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_published_branch BEFORE INSERT OR UPDATE ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_published_branch();
