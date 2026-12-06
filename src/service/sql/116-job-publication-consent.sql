-- Immutable consent facts shared by the future grant and named-start checks.
-- This predicate grants no current authority, capacity or physical permission.
CREATE FUNCTION birbcrew_ts.job_publication_consent_matches(original birbcrew_ts.job_operations,
  artifact birbcrew_ts.job_artifacts, command birbcrew_ts.job_commands, card birbcrew_ts.job_cards)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE scope jsonb:=artifact.body; scope_digest text; workflow jsonb; expected_action jsonb;
BEGIN
  IF NOT COALESCE(original.owner_id=artifact.owner_id AND original.job_id=artifact.job_id
    AND original.owner_id=command.owner_id AND original.job_id=command.job_id
    AND original.owner_id=card.owner_id AND original.job_id=card.job_id
    AND birbcrew_ts.job_publication_renewal_scope_matches(original,scope),false) THEN RETURN false; END IF;
  scope_digest:=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(scope));
  workflow:=CASE scope->'workflow'->>'kind'
    WHEN 'approval_required' THEN jsonb_build_object('kind','approve','scopeDigest',
      birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(scope#>'{workflow,scope}')))
    ELSE '{"kind":"not_required"}'::jsonb END;
  expected_action:=jsonb_build_object('kind','resolveRecovery','cardId',card.card_id,'version',card.version,
    'operationId',original.operation_id,'evidenceDigest',card.body->'evidenceDigest','jobRevision',card.body->'jobRevision',
    'disposition','authorize_new_publication','acknowledgePossibleDuplication',true,
    'scopeArtifactId',artifact.artifact_id,'scopeDigest',scope_digest,'workflowApproval',workflow);
  RETURN COALESCE(card.closed_at IS NOT NULL AND card.body->>'kind'='recovery'
    AND card.body->>'cardId'=card.card_id::text AND card.body->'version'=to_jsonb(card.version)
    AND card.body->>'operationId'=original.operation_id::text AND card.body->'terminationProven'='true'::jsonb
    AND birbcrew_ts.job_read_digest(card.body->'evidenceDigest')
    AND card.body->'dispositions' ? 'authorize_new_publication' AND NOT card.body->'dispositions' ? 'authorize_linked_operation'
    AND card.body#>>'{linkedScope,kind}'='publication_available'
    AND card.body#>>'{linkedScope,artifactId}'=artifact.artifact_id::text AND card.body#>>'{linkedScope,scopeDigest}'=scope_digest
    AND command.payload=expected_action
    AND command.receipt->>'jobId'=command.job_id::text AND command.receipt->>'commandId'=command.command_id::text
    AND command.receipt->>'deviceId'=command.device_id::text AND command.receipt->'outcome'->>'kind'='applied'
    AND command.receipt->>'payloadDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(command.payload))
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_events event WHERE event.owner_id=command.owner_id AND event.job_id=command.job_id
      AND event.sequence::text=command.receipt#>>'{outcome,eventSequence}' AND event.event->>'provenance'='owner'
      AND event.event->'payload'=jsonb_build_object('kind','card_closed','cardId',card.card_id,'version',card.version,'resolution','recovered')),false);
END $$;

-- The child can only substitute its preallocated marker and a fresh grant for
-- the reviewed workflow role. Historical scope equality is not admission.
CREATE FUNCTION birbcrew_ts.job_publication_child_material_matches(original birbcrew_ts.job_operations,
  child birbcrew_ts.job_operations, scope jsonb, command birbcrew_ts.job_commands)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prepared jsonb:=child.prepared_json::jsonb; previous jsonb:=original.prepared_json::jsonb; workflow jsonb:=prepared->'workflow';
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_publication_renewal_scope_matches(original,scope)
    AND child.owner_id=original.owner_id AND child.job_id=original.job_id AND child.episode_id=original.episode_id
    AND child.kind=original.kind AND child.backend='broker' AND child.capability='remote_write' AND child.physical_start_protocol='sql_nonce_v1'
    AND child.origin_kind='owner_linked' AND child.native_call_id IS NULL AND child.parent_operation_id=original.operation_id
    AND child.owner_command_id=command.command_id AND command.owner_id=child.owner_id AND command.job_id=child.job_id
    AND child.scope_artifact_id::text=command.payload->>'scopeArtifactId' AND child.scope_digest=command.payload->>'scopeDigest'
    AND child.cleanup_digest=scope->>'cleanupDigest'
    AND scope->'child'=jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id)
    AND child.input=original.input AND child.input_digest=original.input_digest
    AND child.input_digest=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(child.input))
    AND child.prepared_json=birbcrew_ts.job_preparation_canonical(prepared)
    AND birbcrew_ts.job_publication_renewal_projection(prepared)=birbcrew_ts.job_publication_renewal_material(previous,child.operation_id),false) THEN RETURN false; END IF;
  IF scope->'workflow'->>'kind'='not_required' THEN RETURN true; END IF;
  RETURN COALESCE(child.kind='push_commit' AND workflow->>'kind'='approved'
    AND workflow->>'grantId'<>previous#>>'{workflow,grantId}' AND workflow->>'commandId'<>previous#>>'{workflow,commandId}'
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_workflow_grants grant_record WHERE grant_record.owner_id=child.owner_id
      AND grant_record.job_id=child.job_id AND grant_record.consumed_by=child.operation_id AND grant_record.command_id=command.command_id
      AND grant_record.card_id::text=command.payload->>'cardId'
      AND workflow=jsonb_build_object('kind','approved','scope',grant_record.scope,'grantId',grant_record.grant_id,
        'commandId',grant_record.command_id,'receiptDigest',grant_record.receipt_digest)
      AND grant_record.scope=job_publication_child_material_matches.scope#>'{workflow,scope}'),false);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_consent_matches(birbcrew_ts.job_operations,birbcrew_ts.job_artifacts,birbcrew_ts.job_commands,birbcrew_ts.job_cards),
  birbcrew_ts.job_publication_child_material_matches(birbcrew_ts.job_operations,birbcrew_ts.job_operations,jsonb,birbcrew_ts.job_commands) FROM PUBLIC;

-- Flat immutable data shared by the grant and named-owner phases. This has
-- no present job/slot authority and does not claim that Root saved anything.
CREATE FUNCTION birbcrew_ts.job_publication_expected_grant(original birbcrew_ts.job_operations,child birbcrew_ts.job_operations,
  artifact birbcrew_ts.job_artifacts,command birbcrew_ts.job_commands) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE body jsonb; consent jsonb;
BEGIN
  consent:=jsonb_build_object('commandId',command.command_id,'payloadDigest',command.receipt->'payloadDigest',
    'receiptDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(command.receipt)),
    'eventSequence',command.receipt#>'{outcome,eventSequence}');
  body:=jsonb_build_object('original',jsonb_build_object('ownerId',original.owner_id,'jobId',original.job_id,'generation',original.generation,
    'operationId',original.operation_id,'attemptId',original.attempt_id,'backend',original.backend,'inputDigest',original.input_digest,'preparedDigest',original.prepared_digest),
    'child',jsonb_build_object('operationId',child.operation_id,'attemptId',child.attempt_id),'commandId',child.owner_command_id,
    'scopeArtifactId',child.scope_artifact_id,'scopeDigest',child.scope_digest,'version',1,'kind','publication_recovery_grant',
    'identity',artifact.body#>'{root,identity}','preparedDigest',child.prepared_digest,'cleanupDigest',child.cleanup_digest,
    'contentAnchor',artifact.body#>'{source,contentAnchor}',
    'closedScopeDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(artifact.body->'root')),
    'consentDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(consent)));
  RETURN body||jsonb_build_object('grantDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(body)));
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_publication_expected_grant(birbcrew_ts.job_operations,birbcrew_ts.job_operations,birbcrew_ts.job_artifacts,birbcrew_ts.job_commands) FROM PUBLIC;
