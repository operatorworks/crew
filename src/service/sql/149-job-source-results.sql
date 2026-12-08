ALTER TABLE birbcrew_ts.job_recovery_results ADD COLUMN source_evidence jsonb;
ALTER TABLE birbcrew_ts.job_recovery_results ADD COLUMN source_finalization jsonb;

CREATE FUNCTION birbcrew_ts.job_source_digest(value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(value));
$$;

CREATE FUNCTION birbcrew_ts.job_source_completion(operation birbcrew_ts.job_operations,original jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE attempt jsonb:=original#>'{observation,attempt}'; phase jsonb:=attempt->'phase'; evidence jsonb; target jsonb;
BEGIN
  IF phase->>'kind'<>'completed' THEN RETURN NULL; END IF;
  IF operation.backend='runtime' AND NOT (attempt ? 'version') THEN RETURN attempt; END IF;
  target:=jsonb_build_object('ownerId',operation.owner_id,'jobId',operation.job_id,'generation',operation.generation,
    'operationId',operation.operation_id,'attemptId',operation.attempt_id,'backend',operation.backend,
    'inputDigest',operation.input_digest,'preparedDigest',operation.prepared_digest);
  IF operation.backend='broker' THEN evidence:=(phase-ARRAY['kind','result'])||jsonb_build_object('backend','broker');
  ELSIF operation.kind='qualify_candidate' THEN
    evidence:=jsonb_build_object('backend','runtime','kind',CASE WHEN attempt->'version'='5'::jsonb THEN 'qualification_not_run' ELSE 'qualification_run' END,
      'start',phase->'start','report',phase->'report');
    IF attempt->'version'='5'::jsonb THEN evidence:=evidence||jsonb_build_object('settlement',phase->'settlement'); END IF;
  ELSIF operation.kind='checkout_repository' THEN
    evidence:=jsonb_build_object('backend','runtime','kind','checkout_repository','exit',phase->'exit','start',phase->'start','outcome',phase->'outcome');
  ELSE evidence:=jsonb_build_object('backend','runtime','exit',phase->'exit'); END IF;
  RETURN jsonb_build_object('kind','completed','version',2,'target',target,'result',phase->'result','evidence',evidence);
END $$;

CREATE FUNCTION birbcrew_ts.job_source_evidence_matches(operation birbcrew_ts.job_operations,observation jsonb,value jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE accepted jsonb; imported jsonb; original jsonb:=value->'original'; attempt jsonb:=original#>'{observation,attempt}'; floor jsonb;
BEGIN
  IF NOT COALESCE(jsonb_typeof(value)='object' AND value ?& ARRAY['version','acceptanceKey','original','importDigest','floor']
    AND value-ARRAY['version','acceptanceKey','original','importDigest','floor']='{}'::jsonb AND value->'version'='1'::jsonb
    AND jsonb_typeof(value->'acceptanceKey')='string' AND octet_length(value::text)<=67108864
    AND jsonb_typeof(original)='object' AND original ?& ARRAY['kind','source','observation']
    AND original-ARRAY['kind','source','observation']='{}'::jsonb AND original->>'kind'='restored'
    AND original#>>'{observation,backend}'=operation.backend AND operation.backend IN ('runtime','broker')
    AND attempt->>'jobId'=operation.job_id::text AND attempt->>'operationId'=operation.operation_id::text
    AND attempt->>'attemptId'=operation.attempt_id::text AND attempt->>'generation'=operation.generation::text
    AND attempt->>'inputDigest'=operation.input_digest AND attempt#>>'{phase,kind}'='completed',false) THEN RETURN false; END IF;
  SELECT accepted_restores->(value->>'acceptanceKey') INTO accepted FROM birbcrew_ts.recovery_runs
    WHERE accepted_restores ? (value->>'acceptanceKey');
  imported:=accepted#>'{history,binding,imported}';
  IF NOT COALESCE(accepted#>>'{history,kind}'='bound' AND value->'importDigest'=accepted#>'{history,binding,importDigest}'
    AND original->'source'=jsonb_build_object('generation',imported->'generation','manifestSha256',imported->'manifestSha256',
      'epoch',imported->'epoch','sourceBroker',imported->'sourceBroker','sourceRuntimePolicyDigest',imported->'sourceRuntimePolicyDigest'),false)
    THEN RETURN false; END IF;
  SELECT item INTO floor FROM jsonb_array_elements(imported->'floors') item WHERE item->>'jobId'=operation.job_id::text;
  IF NOT COALESCE(value->'floor'=floor AND operation.generation<=(floor->>'generation')::bigint,false) THEN RETURN false; END IF;
  IF operation.backend='broker' THEN
    IF NOT COALESCE(attempt->>'ownerId'=operation.owner_id AND attempt->>'backend'='broker'
      AND attempt->>'preparedDigest'=operation.prepared_digest AND attempt->'prepared'=operation.prepared_json::jsonb
      AND (NOT (attempt->'phase' ? 'start') OR attempt#>'{phase,start,installationId}'=imported->'installationId'
        AND attempt#>'{phase,start,instanceId}'=imported#>'{sourceBroker,instanceId}'),false) THEN RETURN false; END IF;
  ELSE
    IF NOT COALESCE(attempt->>'toolKind'=operation.kind AND attempt->>'containerName'='crew-attempt-'||operation.attempt_id::text,false) THEN RETURN false; END IF;
    IF operation.kind IN ('checkout_repository','qualify_candidate') THEN
      IF NOT COALESCE(attempt->>'ownerId'=operation.owner_id AND attempt->>'backend'='runtime'
        AND attempt->>'preparedDigest'=operation.prepared_digest AND attempt->'prepared'=operation.prepared_json::jsonb
        AND attempt->'request'=operation.input,false) THEN RETURN false; END IF;
    END IF;
    IF operation.kind='qualify_candidate' AND attempt#>'{phase,report,policyDigest}' IS DISTINCT FROM imported->'sourceRuntimePolicyDigest'
      THEN RETURN false; END IF;
  END IF;
  RETURN observation IS NOT DISTINCT FROM birbcrew_ts.job_source_completion(operation,original);
END $$;

CREATE FUNCTION birbcrew_ts.job_source_adoption_supported(operation birbcrew_ts.job_operations,value jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(birbcrew_ts.job_publication_read_version(operation) IS NULL
    AND NOT (value->'version' IN ('3'::jsonb,'4'::jsonb)),true);
$$;

CREATE FUNCTION birbcrew_ts.job_source_review_material(operation birbcrew_ts.job_operations) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT jsonb_build_object('operation',to_jsonb(operation),'verifiedResult',observation,'source',source_evidence,
    'adoption',jsonb_build_object('acceptanceKey',c.accepted_restore_key,'eligible',c.phase='active'
      AND c.accepted_restore_key=source_evidence->>'acceptanceKey' AND birbcrew_ts.job_source_adoption_supported(operation,observation)))
  FROM birbcrew_ts.job_recovery_results CROSS JOIN birbcrew_ts.recovery_control c
  WHERE operation_id=operation.operation_id AND source_evidence IS NOT NULL AND c.singleton;
$$;

CREATE FUNCTION birbcrew_ts.job_source_adoption_current(operation birbcrew_ts.job_operations,value jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT COALESCE(c.phase='active' AND c.accepted_restore_key=value->>'acceptanceKey'
    AND accepted_restores#>>ARRAY[c.accepted_restore_key,'transfer','targetInstance']=c.instance_id::text,false)
  FROM birbcrew_ts.recovery_control c JOIN birbcrew_ts.recovery_runs r ON r.accepted_restores ? c.accepted_restore_key WHERE c.singleton;
$$;

-- A bare observation in the capture is not a current-runtime observation on
-- the target. The immutable SQL floors recorded at transfer identify captured
-- operations before installed history is bound; they grant no execution or
-- permission to resolve an unknown result without a fresh Root read.
CREATE FUNCTION birbcrew_ts.job_result_requires_source(operation birbcrew_ts.job_operations) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE accepted jsonb; key text;
BEGIN
  SELECT c.accepted_restore_key,r.accepted_restores->c.accepted_restore_key INTO key,accepted
    FROM birbcrew_ts.recovery_control c LEFT JOIN birbcrew_ts.recovery_runs r ON r.accepted_restores ? c.accepted_restore_key WHERE c.singleton;
  IF key IS NULL THEN RETURN false; END IF;
  IF accepted IS NULL THEN RETURN true; END IF;
  RETURN EXISTS(SELECT 1 FROM jsonb_array_elements(accepted#>'{transfer,sqlFloors}') floor
    WHERE floor->>'jobId'=operation.job_id::text AND operation.generation<=(floor->>'generation')::bigint);
END $$;

CREATE FUNCTION birbcrew_ts.guard_job_source_completion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE result birbcrew_ts.job_recovery_results; completion jsonb;
BEGIN
  SELECT * INTO result FROM birbcrew_ts.job_recovery_results WHERE operation_id=OLD.operation_id;
  IF result.source_evidence IS NULL AND NOT birbcrew_ts.job_result_requires_source(OLD) THEN RETURN NEW; END IF;
  completion:=CASE WHEN result.observation ? 'version' THEN result.observation ELSE result.observation->'phase' END;
  IF result.source_evidence IS NULL OR result.source_finalization IS NULL OR NEW.state IS DISTINCT FROM completion THEN
    RAISE EXCEPTION 'Restored result requires original evidence and owner finalization' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_source_completion BEFORE UPDATE ON birbcrew_ts.job_operations FOR EACH ROW
WHEN (OLD.state->>'kind' IN ('dispatched','uncertain') AND NEW.state->>'kind'='completed')
EXECUTE FUNCTION birbcrew_ts.guard_job_source_completion();

CREATE FUNCTION birbcrew_ts.job_source_finalized(operation birbcrew_ts.job_operations) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE result birbcrew_ts.job_recovery_results; proof jsonb; material jsonb; completion jsonb;
  command birbcrew_ts.job_commands; card birbcrew_ts.job_cards; event jsonb; action jsonb;
BEGIN
  SELECT * INTO result FROM birbcrew_ts.job_recovery_results WHERE operation_id=operation.operation_id;
  proof:=result.source_finalization; material:=proof->'reviewMaterial';
  IF proof IS NULL THEN RETURN false; END IF;
  completion:=CASE WHEN result.observation ? 'version' THEN result.observation ELSE result.observation->'phase' END;
  IF NOT COALESCE(proof->'version'='1'::jsonb AND proof->>'kind'='owner_adopted_source'
    AND proof ?& ARRAY['version','kind','commandId','cardId','cardVersion','jobRevision','evidenceDigest','completionDigest','resultDigest','reviewMaterial']
    AND proof-ARRAY['version','kind','commandId','cardId','cardVersion','jobRevision','evidenceDigest','completionDigest','resultDigest','reviewMaterial']='{}'::jsonb
    AND birbcrew_ts.job_read_uuid(proof->'commandId') AND birbcrew_ts.job_read_uuid(proof->'cardId')
    AND operation.state=completion AND operation.delivered_at IS NOT NULL
    AND operation.runtime_result_receipt IS NULL AND operation.effect_result_receipt IS NULL
    AND birbcrew_ts.job_source_evidence_matches(operation,result.observation,result.source_evidence)
    AND birbcrew_ts.job_source_adoption_supported(operation,result.observation)
    AND material->'source'=result.source_evidence AND material->'verifiedResult'=result.observation
    AND material->'adoption'=jsonb_build_object('acceptanceKey',result.source_evidence->'acceptanceKey','eligible',true)
    AND (material->'operation')-ARRAY['state','delivered_at']=to_jsonb(operation)-ARRAY['state','delivered_at']
    AND material#>>'{operation,state,kind}' IN ('dispatched','uncertain') AND material#>'{operation,delivered_at}'='null'::jsonb
    AND proof->>'evidenceDigest'=birbcrew_ts.job_source_digest(material)
    AND proof->>'completionDigest'=birbcrew_ts.job_source_digest(completion)
    AND proof->>'resultDigest'=birbcrew_ts.job_source_digest(completion->'result'),false) THEN RETURN false; END IF;
  SELECT * INTO command FROM birbcrew_ts.job_commands WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND command_id=(proof->>'commandId')::uuid;
  SELECT * INTO card FROM birbcrew_ts.job_cards WHERE owner_id=operation.owner_id AND job_id=operation.job_id AND card_id=(proof->>'cardId')::uuid;
  action:=command.payload;
  SELECT e.event INTO event FROM birbcrew_ts.job_events e WHERE e.owner_id=operation.owner_id AND e.job_id=operation.job_id
    AND e.sequence::text=command.receipt#>>'{outcome,eventSequence}';
  RETURN COALESCE(action->>'kind'='resolveRecovery' AND action->>'disposition'='adopt_verified_result'
    AND action->>'operationId'=operation.operation_id::text AND action->'cardId'=proof->'cardId'
    AND action->'version'=proof->'cardVersion' AND action->'jobRevision'=proof->'jobRevision'
    AND action->'evidenceDigest'=proof->'evidenceDigest' AND card.body->>'kind'='recovery'
    AND card.body->'operationId'=action->'operationId' AND card.body->'version'=proof->'cardVersion'
    AND card.body->'jobRevision'=proof->'jobRevision' AND card.body->'evidenceDigest'=proof->'evidenceDigest'
    AND card.closed_at IS NOT NULL AND card.version::text=proof->>'cardVersion'
    AND command.receipt#>>'{outcome,kind}'='applied' AND command.receipt->>'payloadDigest'=birbcrew_ts.job_source_digest(action)
    AND event->>'provenance'='owner' AND event->'payload'=jsonb_build_object('kind','card_closed','cardId',proof->'cardId',
      'version',proof->'cardVersion','resolution','recovered'),false);
END $$;

CREATE FUNCTION birbcrew_ts.guard_job_source_result() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; control birbcrew_ts.recovery_control;
BEGIN
  IF TG_OP='INSERT' AND NEW.source_finalization IS NOT NULL THEN
    RAISE EXCEPTION 'Source evidence must precede its owner finalization' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN
    IF OLD.source_evidence IS NOT NULL THEN RAISE EXCEPTION 'Source result evidence is immutable' USING ERRCODE='23514'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.source_evidence IS NOT NULL AND ROW(NEW.owner_id,NEW.job_id,NEW.operation_id,NEW.observation,NEW.source_evidence)
      IS DISTINCT FROM ROW(OLD.owner_id,OLD.job_id,OLD.operation_id,OLD.observation,OLD.source_evidence)
      OR OLD.source_finalization IS NOT NULL AND NEW.source_finalization IS DISTINCT FROM OLD.source_finalization THEN
      RAISE EXCEPTION 'Source result evidence is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.source_finalization IS NULL AND NEW.source_finalization IS NOT NULL THEN
      SELECT * INTO STRICT operation FROM birbcrew_ts.job_operations WHERE operation_id=NEW.operation_id FOR UPDATE;
      IF OLD.source_evidence IS NULL OR NEW.source_evidence IS DISTINCT FROM OLD.source_evidence
        OR NEW.observation IS DISTINCT FROM OLD.observation OR operation.delivered_at IS NOT NULL
        OR operation.state->>'kind' NOT IN ('dispatched','uncertain')
        OR NOT COALESCE(birbcrew_ts.job_source_adoption_current(operation,NEW.source_evidence),false)
        OR NOT birbcrew_ts.job_source_adoption_supported(operation,NEW.observation)
        OR NEW.source_finalization->'reviewMaterial' IS DISTINCT FROM birbcrew_ts.job_source_review_material(operation) THEN
        RAISE EXCEPTION 'Source finalization requires its current pre-adoption review' USING ERRCODE='23514';
      END IF;
    END IF;
    IF NEW.source_evidence IS NOT DISTINCT FROM OLD.source_evidence THEN RETURN NEW; END IF;
    IF OLD.source_finalization IS NOT NULL OR NEW.observation IS DISTINCT FROM OLD.observation THEN
      RAISE EXCEPTION 'Source binding cannot replace a result' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.source_evidence IS NULL THEN
    IF NEW.source_finalization IS NOT NULL THEN RAISE EXCEPTION 'Source finalization requires source evidence' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO STRICT operation FROM birbcrew_ts.job_operations WHERE operation_id=NEW.operation_id FOR UPDATE;
  IF operation.owner_id<>NEW.owner_id OR operation.job_id<>NEW.job_id OR operation.delivered_at IS NOT NULL
    OR operation.state->>'kind' NOT IN ('uncertain','dispatched')
    OR NOT COALESCE(birbcrew_ts.job_source_adoption_current(operation,NEW.source_evidence),false)
    OR NOT birbcrew_ts.job_source_evidence_matches(operation,NEW.observation,NEW.source_evidence)
    OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=operation.owner_id AND job_id=operation.job_id
      AND state#>>'{execution,kind}'='recovery_required' AND state#>>'{execution,operationId}'=operation.operation_id::text) THEN
    RAISE EXCEPTION 'Source evidence requires its accepted lineage and named recovery hold' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_source_result BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_recovery_results
FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_source_result();

CREATE FUNCTION birbcrew_ts.prepare_job_source_finalization(operation_id uuid,command_id uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; result birbcrew_ts.job_recovery_results; command birbcrew_ts.job_commands;
  action jsonb; material jsonb; completion jsonb;
BEGIN
  SELECT * INTO STRICT operation FROM birbcrew_ts.job_operations o WHERE o.operation_id=prepare_job_source_finalization.operation_id FOR UPDATE;
  SELECT * INTO result FROM birbcrew_ts.job_recovery_results r WHERE r.operation_id=operation.operation_id FOR UPDATE;
  IF result.source_evidence IS NULL THEN
    IF birbcrew_ts.job_result_requires_source(operation) THEN
      RAISE EXCEPTION 'Restored result needs a fresh original-history observation' USING ERRCODE='23514';
    END IF;
    RETURN;
  END IF;
  SELECT * INTO STRICT command FROM birbcrew_ts.job_commands c WHERE c.owner_id=operation.owner_id AND c.job_id=operation.job_id
    AND c.command_id=prepare_job_source_finalization.command_id;
  action:=command.payload; material:=birbcrew_ts.job_source_review_material(operation);
  completion:=CASE WHEN result.observation ? 'version' THEN result.observation ELSE result.observation->'phase' END;
  IF result.source_finalization IS NOT NULL OR NOT COALESCE(birbcrew_ts.job_source_adoption_current(operation,result.source_evidence),false)
    OR NOT birbcrew_ts.job_source_adoption_supported(operation,result.observation)
    OR action->>'kind'<>'resolveRecovery' OR action->>'disposition'<>'adopt_verified_result'
    OR action->>'operationId' IS DISTINCT FROM operation.operation_id::text
    OR action->>'evidenceDigest' IS DISTINCT FROM birbcrew_ts.job_source_digest(material)
    OR command.receipt#>>'{outcome,kind}' IS DISTINCT FROM 'admitted' THEN
    RAISE EXCEPTION 'Source adoption requires the current reviewed owner command' USING ERRCODE='23514';
  END IF;
  UPDATE birbcrew_ts.job_recovery_results r SET source_finalization=jsonb_build_object('version',1,'kind','owner_adopted_source',
    'commandId',command.command_id,'cardId',action->'cardId','cardVersion',action->'version','jobRevision',action->'jobRevision',
    'evidenceDigest',birbcrew_ts.job_source_digest(material),'reviewMaterial',material,
    'completionDigest',birbcrew_ts.job_source_digest(completion),'resultDigest',birbcrew_ts.job_source_digest(completion->'result'))
    WHERE r.operation_id=operation.operation_id;
END $$;

CREATE FUNCTION birbcrew_ts.check_job_source_finalizations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; affected jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  previous jsonb:=CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END;
BEGIN
  FOR operation IN SELECT o.* FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.job_recovery_results r USING(operation_id)
    WHERE ((o.owner_id=affected->>'owner_id' AND o.job_id::text=affected->>'job_id') OR
      (o.owner_id=previous->>'owner_id' AND o.job_id::text=previous->>'job_id')) AND r.source_finalization IS NOT NULL LOOP
    IF NOT birbcrew_ts.job_source_finalized(operation) THEN
      RAISE EXCEPTION 'Source finalization requires the exact delivered result and applied owner consent' USING ERRCODE='23514';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER job_source_finalization AFTER INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_recovery_results
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_source_finalizations();
CREATE CONSTRAINT TRIGGER job_source_finalization_operation AFTER UPDATE OR DELETE ON birbcrew_ts.job_operations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_source_finalizations();
CREATE CONSTRAINT TRIGGER job_source_finalization_command AFTER UPDATE OR DELETE ON birbcrew_ts.job_commands
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_source_finalizations();
CREATE CONSTRAINT TRIGGER job_source_finalization_card AFTER UPDATE OR DELETE ON birbcrew_ts.job_cards
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_source_finalizations();
CREATE CONSTRAINT TRIGGER job_source_finalization_event AFTER UPDATE OR DELETE ON birbcrew_ts.job_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_source_finalizations();

CREATE FUNCTION birbcrew_ts.job_result_settled(operation birbcrew_ts.job_operations) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT operation.state->>'kind'='completed' AND operation.delivered_at IS NOT NULL AND
    (birbcrew_ts.job_result_acknowledged(operation.runtime_result_receipt,operation.effect_result_receipt) OR birbcrew_ts.job_source_finalized(operation));
$$;

CREATE FUNCTION birbcrew_ts.retain_job_source_results() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_recovery_results WHERE source_evidence IS NOT NULL) THEN
    RAISE EXCEPTION 'Source result history cannot be truncated' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER job_source_results_no_truncate BEFORE TRUNCATE ON birbcrew_ts.job_recovery_results
FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.retain_job_source_results();

-- Active capacity uses the same exact-chain projection as source history.
-- A link alone never releases a broker uncertainty hold. Runtime v1 keeps its
-- existing permission semantics; only the exact selected pending child is extra.
CREATE OR REPLACE FUNCTION birbcrew_ts.job_has_other_holding_operation(job uuid,authorized uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE selected birbcrew_ts.job_operations; parent birbcrew_ts.job_operations; operation birbcrew_ts.job_operations;
  lineage record; permitted uuid[]:='{}';
BEGIN
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job AND state->>'kind'='authorized'
    AND operation_id IS DISTINCT FROM authorized) THEN RETURN true; END IF;
  IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE job_id=job AND origin_kind='owner_linked'
    AND ((state->>'kind'='completed' AND NOT birbcrew_ts.job_result_settled(job_operations))
      OR (state->>'kind'='cancelled_unstarted' AND delivered_at IS NULL))) THEN RETURN true; END IF;
  IF authorized IS NOT NULL THEN
    SELECT * INTO selected FROM birbcrew_ts.job_operations WHERE job_id=job AND operation_id=authorized AND state->>'kind'='authorized';
    IF selected.backend='broker' AND selected.origin_kind='owner_linked' AND selected.linked_permission IS NOT NULL THEN
      SELECT * INTO parent FROM birbcrew_ts.job_operations WHERE operation_id=selected.parent_operation_id;
      SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(selected.owner_id,selected.operation_id);
      IF lineage.leaf_operation_id=selected.operation_id AND parent.linked_successor_id=selected.operation_id THEN permitted:=lineage.members; END IF;
    END IF;
  END IF;
  FOR operation IN SELECT * FROM birbcrew_ts.job_operations WHERE job_id=job
    AND state->>'kind' IN ('authorized','reserved','dispatched','uncertain')
    AND NOT (backend='broker' AND kind IN ('push_commit','create_draft_pr','reply_to_pr') AND origin_kind='owner_linked') LOOP
    IF operation.operation_id=ANY(permitted) THEN CONTINUE; END IF;
    IF operation.state->>'kind'='authorized' AND operation.operation_id=authorized THEN CONTINUE; END IF;
    IF operation.backend='broker' AND operation.kind IN ('push_commit','create_draft_pr','reply_to_pr') THEN
      SELECT * INTO lineage FROM birbcrew_ts.job_publication_lineage(operation.owner_id,operation.operation_id);
      IF lineage.settled THEN CONTINUE; END IF;
    ELSIF operation.backend='runtime' AND operation.state->>'kind'='uncertain' AND operation.linked_successor_id IS NOT NULL THEN CONTINUE;
    END IF;
    RETURN true;
  END LOOP;
  RETURN false;
END $$;
