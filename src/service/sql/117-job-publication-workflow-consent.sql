-- A recovery consent can approve its reviewed workflow only for a fresh grant.
-- The existing immutable consumption and ordinary approval rules remain active.
CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_workflow_grant() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE command birbcrew_ts.job_commands; card birbcrew_ts.job_cards; source birbcrew_ts.job_events; original birbcrew_ts.job_operations; artifact birbcrew_ts.job_artifacts;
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
  IF command.payload->>'kind'='resolveRecovery' AND command.payload->>'disposition'='authorize_new_publication' THEN
    SELECT * INTO original FROM birbcrew_ts.job_operations WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id
      AND operation_id::text=command.payload->>'operationId';
    SELECT * INTO artifact FROM birbcrew_ts.job_artifacts WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id
      AND artifact_id::text=command.payload->>'scopeArtifactId';
    IF NOT COALESCE(NEW.grant_id=NEW.card_id AND NEW.consumed_by IS NULL AND command.device_id=NEW.device_id
      AND birbcrew_ts.job_publication_consent_matches(original,artifact,command,card)
      AND artifact.body#>>'{workflow,kind}'='approval_required' AND NEW.scope=artifact.body#>'{workflow,scope}'
      AND NEW.scope->>'kind'='workflow_publication' AND NEW.scope->'requiresApproval'='true'::jsonb
      AND NEW.scope->>'ownerId'=NEW.owner_id AND NEW.scope->>'jobId'=NEW.job_id::text
      AND NEW.scope_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(NEW.scope))
      AND NEW.receipt_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(command.receipt))
      AND NEW.source_event_sequence::text=command.receipt#>>'{outcome,eventSequence}',false) THEN
      RAISE EXCEPTION 'publication workflow grant requires exact fresh owner consent' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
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
