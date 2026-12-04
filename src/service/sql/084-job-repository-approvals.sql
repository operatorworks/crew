-- Add the first publication operation without changing existing runtime descriptors.
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER job_operation_catalog_sealed;
ALTER TABLE birbcrew_ts.job_operation_catalog DISABLE TRIGGER recovery_write_barrier;
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES ('read_github_issue',
'{"version":1,"name":"read_github_issue","backend":"broker","capability":"github_read","reconciliation":"broker_receipt","reservation":"native_result","ownerLinkedRecovery":"none","requestSchemaDigest":"513dc7e8290acf9f156259d59700195253836f154cc0922473b638a7df500dab"}'::jsonb);
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER recovery_write_barrier;
ALTER TABLE birbcrew_ts.job_operation_catalog ENABLE TRIGGER job_operation_catalog_sealed;

-- Prepared issue recipes and repository scopes contain ASCII keys, strings,
-- and safe integers. Preserve their nested canonical encoding for SQL digests.
CREATE FUNCTION birbcrew_ts.job_preparation_canonical(body jsonb) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result text;
BEGIN
  CASE jsonb_typeof(body)
    WHEN 'object' THEN SELECT '{'||COALESCE(string_agg(to_json(key)::text||':'||birbcrew_ts.job_preparation_canonical(value),',' ORDER BY key COLLATE "C"),'')||'}' INTO result FROM jsonb_each(body);
    WHEN 'array' THEN SELECT '['||COALESCE(string_agg(birbcrew_ts.job_preparation_canonical(value),',' ORDER BY ordinal),'')||']' INTO result FROM jsonb_array_elements(body) WITH ORDINALITY AS entries(value,ordinal);
    ELSE result := body::text;
  END CASE;
  RETURN result;
END $$;

ALTER TABLE birbcrew_ts.job_cards ADD COLUMN approval_scope jsonb;
ALTER TABLE birbcrew_ts.job_cards ADD CONSTRAINT job_repository_approval_scope CHECK (approval_scope IS NULL OR COALESCE(
  body->>'kind'='approval' AND episode_id IS NOT NULL AND native_call_id IS NOT NULL
  AND octet_length(approval_scope::text)<=4096 AND approval_scope->>'kind'='repository_binding' AND approval_scope->'version'='1'::jsonb
  AND approval_scope->>'ownerId'=owner_id AND approval_scope->>'jobId'=job_id::text
  AND body->>'scopeDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(approval_scope)),false));
CREATE FUNCTION birbcrew_ts.protect_job_repository_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.approval_scope IS DISTINCT FROM OLD.approval_scope THEN
    RAISE EXCEPTION 'immutable repository approval scope' USING ERRCODE='23514';
  END IF;
  IF OLD.approval_scope IS NOT NULL AND (TG_OP='DELETE' OR ROW(NEW.owner_id,NEW.job_id,NEW.card_id,NEW.version,NEW.body,NEW.episode_id,NEW.native_call_id,NEW.approval_scope)
    IS DISTINCT FROM ROW(OLD.owner_id,OLD.job_id,OLD.card_id,OLD.version,OLD.body,OLD.episode_id,OLD.native_call_id,OLD.approval_scope)
    OR (OLD.closed_at IS NOT NULL AND NEW.closed_at IS DISTINCT FROM OLD.closed_at)) THEN
    RAISE EXCEPTION 'immutable repository approval scope' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER repository_approval_sealed BEFORE UPDATE OR DELETE ON birbcrew_ts.job_cards
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_repository_approval();

CREATE FUNCTION birbcrew_ts.check_job_repository_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.approval_scope IS NOT NULL AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations o WHERE o.owner_id=NEW.owner_id AND o.job_id=NEW.job_id
    AND o.operation_id::text=NEW.body->>'operationId' AND o.episode_id=NEW.episode_id AND o.native_call_id=NEW.native_call_id
    AND o.kind='read_github_issue' AND o.input->'repository'=NEW.approval_scope->'repository'
    AND o.state='{"kind":"cancelled","reason":"owner_approval"}'::jsonb AND o.prepared_json IS NULL AND o.delivered_at IS NULL) THEN
    RAISE EXCEPTION 'repository approval requires exact never-dispatched request' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER repository_approval_check BEFORE INSERT ON birbcrew_ts.job_cards
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_repository_approval();
CREATE TRIGGER z_repository_approval_truncate BEFORE TRUNCATE ON birbcrew_ts.job_cards
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_operation_history();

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
      IF NOT COALESCE(NEW.kind='read_github_issue' AND NEW.capability='github_read' AND NEW.physical_start_protocol='sql_nonce_v1'
        AND body ?& ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']
        AND body - ARRAY['version','backend','kind','descriptorDigest','bindingRevision','authorizationDigest','workspaceLeaseDigest','recipe']='{}'::jsonb
        AND body->'version'='1'::jsonb AND body->>'backend'='broker' AND body->>'kind'=NEW.kind
        AND body->>'descriptorDigest'=descriptor.descriptor_digest AND body->'recipe'->>'kind'='read_issue'
        AND (body->'recipe') - ARRAY['kind','plan']='{}'::jsonb
        AND NEW.input->>'kind'=NEW.kind AND body->'recipe'->'plan'=(NEW.input - 'kind')
        AND body->'recipe'->'plan'->'number'=(NEW.input->'number')
        AND NEW.prepared_json=birbcrew_ts.job_preparation_canonical(body)
        AND EXISTS(SELECT 1 FROM birbcrew_ts.job_repository_bindings b WHERE b.owner_id=NEW.owner_id AND b.job_id=NEW.job_id
          AND b.revision::text=body->>'bindingRevision' AND b.record->>'scopeDigest'=body->>'authorizationDigest'
          AND b.record->'repository'=body->'recipe'->'plan'->'repository'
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

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_repository_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE command birbcrew_ts.job_commands; source birbcrew_ts.job_events; card birbcrew_ts.job_cards; scope jsonb;
BEGIN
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

-- Recovery retains either the historical container observation or the exact
-- V2 completion from the selected backend; existing evidence is unchanged.
ALTER TABLE birbcrew_ts.job_recovery_results DROP CONSTRAINT job_recovery_results_check;
ALTER TABLE birbcrew_ts.job_recovery_results ADD CONSTRAINT job_recovery_results_check CHECK (COALESCE(
  (observation->>'jobId'=job_id::text AND observation->>'operationId'=operation_id::text
    AND observation->'phase'->>'kind'='completed' AND observation->'phase'->'exit'->'noDescendants'='true'::jsonb)
  OR (observation->'version'='2'::jsonb AND observation->>'kind'='completed'
    AND observation->'target'->>'ownerId'=owner_id AND observation->'target'->>'jobId'=job_id::text AND observation->'target'->>'operationId'=operation_id::text
    AND observation->'target'->>'backend'=observation->'evidence'->>'backend'),false));
