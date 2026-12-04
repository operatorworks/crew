-- Journaled fetches use the same immutable owner binding, workspace and first-start gate.
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('fetch_repository',
'{"version":1,"name":"fetch_repository","backend":"broker","capability":"github_read","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"9869e1bd28d9dd9b44ab53439fab026fdc02b04f4d2d43472d31764b7e885e0c"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_repository_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.approval_scope IS NOT NULL AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations o WHERE o.owner_id=NEW.owner_id AND o.job_id=NEW.job_id
    AND o.operation_id::text=NEW.body->>'operationId' AND o.episode_id=NEW.episode_id AND o.native_call_id=NEW.native_call_id
    AND o.kind IN ('read_github_issue','fetch_repository') AND o.input->'repository'=NEW.approval_scope->'repository' AND o.input->>'kind'=o.kind
    AND (o.kind<>'fetch_repository' OR o.input->'transport'=NEW.approval_scope->'transport')
    AND o.state='{"kind":"cancelled","reason":"owner_approval"}'::jsonb AND o.prepared_json IS NULL AND o.delivered_at IS NULL) THEN
    RAISE EXCEPTION 'repository approval requires exact never-dispatched request' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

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

-- Initial owner-text binding uses the fixed SSH default; other transports need an owner card.
CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_repository_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE command birbcrew_ts.job_commands; source birbcrew_ts.job_events; card birbcrew_ts.job_cards; scope jsonb;
BEGIN
  IF NEW.record->'authority'->>'kind'='owner_text' AND NEW.record->>'transport' IS DISTINCT FROM 'ssh' THEN
    RAISE EXCEPTION 'owner text requires default repository transport' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND command_id=NEW.command_id;
  SELECT * INTO source FROM birbcrew_ts.job_events WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND sequence=NEW.source_event_sequence;
  IF NEW.record->'authority'->>'kind'='owner_approval' THEN
    SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND card_id=(command.payload->>'cardId')::uuid;
    scope := card.approval_scope;
    IF NOT COALESCE(command.payload->>'kind'='decide' AND command.payload->>'choice'='approve'
      AND command.device_id=NEW.device_id AND command.receipt->'outcome'->>'kind'='applied'
      AND card.closed_at IS NOT NULL AND card.version::text=command.payload->>'version'
      AND scope=jsonb_build_object('kind','repository_binding','version',1,'ownerId',NEW.owner_id,'jobId',NEW.job_id,
        'repository',NEW.record->'repository','transport',NEW.record->>'transport','previousRevision',NEW.revision-1)
      AND NEW.revision=1+COALESCE((SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE job_id=NEW.job_id),0)
      AND NEW.record->>'version'='1' AND NEW.record->>'ownerId'=NEW.owner_id AND NEW.record->>'jobId'=NEW.job_id::text
      AND NEW.record->>'revision'=NEW.revision::text AND NEW.record->>'transport' IN ('ssh','https')
      AND NEW.record->>'scopeDigest'=card.body->>'scopeDigest'
      AND NEW.record->'authority'->>'jobId'=NEW.job_id::text
      AND NEW.record->'authority'->'actor'=jsonb_build_object('ownerId',NEW.owner_id,'deviceId',NEW.device_id)
      AND NEW.record->'authority'->'payload'=command.payload AND NEW.record->'authority'->'receipt'=command.receipt
      AND NEW.record->'authority'->'card'=card.body AND NEW.record->'authority'->'scope'=scope
      AND source.event->>'provenance'='owner' AND source.event->'payload'=jsonb_build_object('kind','card_closed','cardId',card.card_id,'version',card.version,'resolution','approved')
      AND source.sequence<(command.receipt->'outcome'->>'eventSequence')::bigint
      AND EXISTS(SELECT 1 FROM birbcrew_ts.job_operations o WHERE o.owner_id=NEW.owner_id AND o.job_id=NEW.job_id
        AND o.operation_id::text=card.body->>'operationId' AND o.episode_id=card.episode_id AND o.native_call_id=card.native_call_id
        AND o.state='{"kind":"cancelled","reason":"owner_approval"}'::jsonb AND o.delivered_at IS NOT NULL),false) THEN
      RAISE EXCEPTION 'repository binding requires exact applied scoped owner approval' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT COALESCE(NEW.revision=1 AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings WHERE job_id=NEW.job_id)
    AND NEW.record->>'version'='1' AND NEW.record->>'ownerId'=NEW.owner_id AND NEW.record->>'jobId'=NEW.job_id::text
    AND NEW.record->>'revision'=NEW.revision::text AND NEW.record->>'transport' IN ('ssh','https')
    AND NEW.record->>'scopeDigest' ~ '^[a-f0-9]{64}$' AND NEW.record->'repository'->>'host'='github.com'
    AND NEW.record->'repository'->>'owner' ~ '^[a-z0-9_.-]{1,100}$' AND NEW.record->'repository'->>'name' ~ '^[a-z0-9_.-]{1,100}$'
    AND NEW.record->'authority'->>'kind'='owner_text' AND NEW.record->'authority'->>'jobId'=NEW.job_id::text
    AND NEW.record->'authority'->'actor'->>'ownerId'=NEW.owner_id AND NEW.record->'authority'->'actor'->>'deviceId'=NEW.device_id::text
    AND command.device_id=NEW.device_id AND command.receipt->'outcome'->>'kind'='applied' AND command.payload->>'kind' IN ('create','message','answer')
    AND NEW.record->'authority'->'receipt'=command.receipt AND NEW.record->'authority'->'payload'=command.payload
    AND NEW.record->'authority'->'fact'->>'commandId'=NEW.command_id::text
    AND NEW.record->'authority'->'fact'->>'text'=command.payload->>'text'
    AND NEW.record->'authority'->'fact'->>'sourceEventSequence'=NEW.source_event_sequence::text
    AND source.event->>'provenance'='owner' AND source.event->'payload'->>'kind'='message'
    AND source.event->'payload'->>'commandId'=NEW.command_id::text AND source.event->'payload'->>'text'=command.payload->>'text'
    AND source.sequence<(command.receipt->'outcome'->>'eventSequence')::bigint
    AND lower(NEW.record->'authority'->'mention'->>'text')=NEW.record->'repository'->>'owner'||'/'||(NEW.record->'repository'->>'name')
    AND position((NEW.record->'authority'->'mention'->>'text') IN (command.payload->>'text'))>0,false) THEN
    RAISE EXCEPTION 'repository binding requires exact applied owner evidence; changes require scoped approval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
