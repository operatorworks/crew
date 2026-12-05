-- An explicit unspent-gate withdrawal preserves the same bounded journal,
-- original proof, deadline, accepted selection and append-only terminal history.
CREATE OR REPLACE FUNCTION birbcrew_ts.job_push_read_window(value jsonb, operation birbcrew_ts.job_operations) RETURNS boolean LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE probe jsonb; permission jsonb; count integer; ordinal integer:=0; pending integer:=0; selected jsonb;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','revision','openedAt','deadline','original','readEpoch','installationReadEpoch','probes','closure','verified'])
    AND value->'version'='1'::jsonb AND birbcrew_ts.job_read_uint(value->'revision',1,9007199254740991)
    AND birbcrew_ts.job_read_uint(value->'readEpoch',1,9007199254740991) AND birbcrew_ts.job_read_uint(value->'installationReadEpoch',1,9007199254740991)
    AND birbcrew_ts.job_read_time(value->'openedAt') IS NOT NULL
    AND birbcrew_ts.job_read_time(value->'deadline')=birbcrew_ts.job_read_time(value->'openedAt')+interval '600 seconds'
    AND value->'original'=birbcrew_ts.job_push_original_history(operation) AND jsonb_typeof(value->'probes')='array',false) THEN RETURN false; END IF;
  count:=jsonb_array_length(value->'probes');
  IF count>4 OR (SELECT count(DISTINCT item->'permission'->'probeId') FROM jsonb_array_elements(value->'probes') item)<>count THEN RETURN false; END IF;
  FOR probe IN SELECT * FROM jsonb_array_elements(value->'probes') LOOP
    ordinal:=ordinal+1; permission:=probe->'permission';
    IF NOT COALESCE(birbcrew_ts.job_push_read_permission(permission,operation,value) AND permission->'ordinal'=to_jsonb(ordinal),false) THEN RETURN false; END IF;
    CASE probe->>'kind'
      WHEN 'reserved' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start']) AND probe->'start'='null'::jsonb,false) THEN RETURN false; END IF;
      WHEN 'revoked' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start','revokedAt','reason']) AND probe->'start'='null'::jsonb
          AND probe->>'reason' IN ('expired','control','withdrawn') AND birbcrew_ts.job_read_time(probe->'revokedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt'),false) THEN RETURN false; END IF;
      WHEN 'claimed' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start']) AND birbcrew_ts.job_push_read_start(probe->'start',permission),false) THEN RETURN false; END IF;
      WHEN 'settled' THEN
        IF NOT COALESCE(birbcrew_ts.job_read_keys(probe,ARRAY['kind','permission','start','recordedAt','terminal'])
          AND (probe->'start'='null'::jsonb OR birbcrew_ts.job_push_read_start(probe->'start',permission))
          AND birbcrew_ts.job_read_time(probe->'recordedAt')>=birbcrew_ts.job_read_time(permission->'reservedAt')
          AND (probe->'start'='null'::jsonb OR birbcrew_ts.job_read_time(probe->'recordedAt')>=birbcrew_ts.job_read_time(probe->'start'->'claimedAt'))
          AND birbcrew_ts.job_push_read_terminal(probe->'terminal',permission,value,probe->'start'),false) THEN RETURN false; END IF;
      ELSE RETURN false;
    END CASE;
    IF probe->>'kind'<>'settled' THEN pending:=pending+1; IF ordinal<>count THEN RETURN false; END IF; END IF;
    IF value->'verified'<>'null'::jsonb AND probe->'permission'->'probeId'=value->'verified'->'probeId' THEN selected:=probe; END IF;
  END LOOP;
  IF pending>1 THEN RETURN false; END IF;
  IF value->'closure'<>'null'::jsonb AND NOT COALESCE(birbcrew_ts.job_read_keys(value->'closure',ARRAY['reason','closedAt'])
    AND value->'closure'->>'reason' IN ('exhausted','deadline','conflict','paused','stopped','binding_changed','installation_changed','authority_changed')
    AND birbcrew_ts.job_read_time(value->'closure'->'closedAt')>=birbcrew_ts.job_read_time(value->'openedAt'),false) THEN RETURN false; END IF;
  IF value->'verified'<>'null'::jsonb AND NOT COALESCE(birbcrew_ts.job_read_keys(value->'verified',ARRAY['probeId','acceptedAt'])
    AND selected->>'kind'='settled' AND selected->'terminal'->>'kind'='read'
    AND selected->'terminal'->'receipt'->'observation'->>'kind'='verified' AND pending=0
    AND value->'verified'->'acceptedAt'=selected->'recordedAt' AND birbcrew_ts.job_read_time(value->'verified'->'acceptedAt')<birbcrew_ts.job_read_time(value->'deadline')
    AND (value->'closure'='null'::jsonb OR birbcrew_ts.job_read_time(value->'verified'->'acceptedAt')<=birbcrew_ts.job_read_time(value->'closure'->'closedAt')),false) THEN RETURN false; END IF;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_push_readback() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE prior jsonb; value jsonb; old_count integer; new_count integer; old_probe jsonb; probe jsonb; permission jsonb;
  position integer; action text; authority birbcrew_ts.job_execution_authority; at timestamptz; lower_time timestamptz;
  held text; closure_reason text; selected jsonb;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.push_readback IS NOT NULL THEN RAISE EXCEPTION 'readback requires retained original death' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.push_readback IS NOT DISTINCT FROM OLD.push_readback THEN RETURN NEW; END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id FOR UPDATE;
  at:=clock_timestamp(); lower_time:=date_trunc('milliseconds',statement_timestamp());
  value:=NEW.push_readback; prior:=OLD.push_readback;
  -- NEW's stored generated prepared_digest is not computed in BEFORE triggers.
  -- Identity/preparation are immutable; validate against the retained OLD row.
  IF value IS NULL OR NOT birbcrew_ts.job_push_read_window(value,OLD) THEN
    RAISE EXCEPTION 'invalid bounded push readback journal' USING ERRCODE='23514';
  END IF;
  SELECT * INTO authority FROM birbcrew_ts.job_execution_authority WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id;
  IF prior IS NULL THEN
    IF NOT COALESCE(NEW.state->>'kind'='uncertain' AND OLD.state->>'kind' IN ('dispatched','uncertain')
      AND birbcrew_ts.job_push_read_authority(NEW) AND value->'revision'='1'::jsonb AND value->'probes'='[]'::jsonb
      AND value->'closure'='null'::jsonb AND value->'verified'='null'::jsonb
      AND value->'readEpoch'=to_jsonb(authority.read_epoch) AND value->'installationReadEpoch'=to_jsonb(authority.read_installation_epoch)
      AND birbcrew_ts.job_read_time(value->'openedAt') BETWEEN lower_time AND at,false) THEN
      RAISE EXCEPTION 'readback opening requires current sealed push cleanup' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF value-ARRAY['revision','probes','closure','verified'] IS DISTINCT FROM prior-ARRAY['revision','probes','closure','verified']
    OR (value->>'revision')::bigint<>(prior->>'revision')::bigint+1
    OR value->'closure' IS DISTINCT FROM prior->'closure' OR value->'verified' IS DISTINCT FROM prior->'verified' THEN
    RAISE EXCEPTION 'immutable readback identity, window and accepted history' USING ERRCODE='23514';
  END IF;
  old_count:=jsonb_array_length(prior->'probes'); new_count:=jsonb_array_length(value->'probes');
  held:=birbcrew_ts.job_push_read_hold_reason(NEW);
  selected:=prior->'verified';
  IF new_count<old_count OR new_count>old_count+1 THEN RAISE EXCEPTION 'readback probes are append only' USING ERRCODE='23514'; END IF;
  IF old_count>0 THEN
    FOR position IN 0..old_count-1 LOOP
      IF position<old_count-1 OR new_count>old_count THEN
        IF prior->'probes'->position IS DISTINCT FROM value->'probes'->position THEN
          RAISE EXCEPTION 'immutable prior readback probe' USING ERRCODE='23514';
        END IF;
      END IF;
    END LOOP;
    old_probe:=prior->'probes'->(old_count-1);
  END IF;
  IF new_count>old_count THEN
    action:='reserve'; probe:=value->'probes'->old_count; permission:=probe->'permission';
    IF NOT COALESCE(prior->'closure'='null'::jsonb AND prior->'verified'='null'::jsonb
      AND birbcrew_ts.job_push_read_authority(NEW) AND prior->'readEpoch'=to_jsonb(authority.read_epoch)
      AND birbcrew_ts.job_push_read_due(prior)<=at AND at+interval '150 seconds'<birbcrew_ts.job_read_time(prior->'deadline')
      AND probe->>'kind'='reserved' AND birbcrew_ts.job_read_time(permission->'reservedAt') BETWEEN lower_time AND at
      AND birbcrew_ts.job_read_time(permission->'claimBy')=least(birbcrew_ts.job_read_time(permission->'reservedAt')+interval '150 seconds',
        birbcrew_ts.job_read_time(value->'deadline')-interval '150 seconds'),false) THEN
      RAISE EXCEPTION 'readback reservation is held, early or exhausted' USING ERRCODE='23514';
    END IF;
    -- Stable physical IDs are never another original or another saved probe.
    PERFORM pg_advisory_xact_lock(hashtextextended('crew.push-read:'||(permission->>'probeId'),0));
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE attempt_id=(permission->>'probeId')::uuid)
      OR EXISTS(SELECT 1 FROM birbcrew_ts.job_operations other WHERE other.operation_id<>NEW.operation_id AND other.push_readback @>
        jsonb_build_object('probes',jsonb_build_array(jsonb_build_object('permission',jsonb_build_object('probeId',permission->'probeId'))))) THEN
      RAISE EXCEPTION 'readback physical identity already exists' USING ERRCODE='23514';
    END IF;
  ELSIF old_count>0 AND old_probe IS DISTINCT FROM value->'probes'->(new_count-1) THEN
    probe:=value->'probes'->(new_count-1); permission:=probe->'permission';
    IF permission IS DISTINCT FROM old_probe->'permission' THEN RAISE EXCEPTION 'immutable readback permission' USING ERRCODE='23514'; END IF;
    IF old_probe->>'kind'='reserved' AND probe->>'kind'='claimed' THEN
      action:='claim';
      IF NOT COALESCE(prior->'closure'='null'::jsonb AND prior->'verified'='null'::jsonb AND birbcrew_ts.job_push_read_authority(NEW)
        AND prior->'readEpoch'=to_jsonb(authority.read_epoch) AND at<birbcrew_ts.job_read_time(permission->'claimBy')
        AND at+interval '150 seconds'<=birbcrew_ts.job_read_time(prior->'deadline')
        AND birbcrew_ts.job_read_time(probe->'start'->'claimedAt') BETWEEN lower_time AND at,false) THEN
        RAISE EXCEPTION 'readback gate is sealed, stale or expired' USING ERRCODE='23514';
      END IF;
    ELSIF old_probe->>'kind'='reserved' AND probe->>'kind'='revoked' THEN
      action:='revoke';
      IF NOT COALESCE((probe->>'reason'='withdrawn' OR (
        (held IS NOT NULL OR prior->'closure'<>'null'::jsonb OR at>=birbcrew_ts.job_read_time(permission->'claimBy'))
        AND probe->>'reason'=CASE WHEN at>=birbcrew_ts.job_read_time(permission->'claimBy') THEN 'expired' ELSE 'control' END))
        AND birbcrew_ts.job_read_time(probe->'revokedAt') BETWEEN lower_time AND at,false) THEN
        RAISE EXCEPTION 'readback gate must be revoked before negative launch proof' USING ERRCODE='23514';
      END IF;
    ELSIF old_probe->>'kind' IN ('reserved','claimed','revoked') AND probe->>'kind'='settled' THEN
      action:='record';
      IF NOT COALESCE(probe->'start'=old_probe->'start' AND birbcrew_ts.job_read_time(probe->'recordedAt') BETWEEN lower_time AND at
        AND (probe->'terminal'->>'kind'<>'never_launched' OR old_probe->>'kind'='revoked')
        AND (probe->'terminal'->>'kind'<>'read' OR old_probe->>'kind'='claimed'),false) THEN
        RAISE EXCEPTION 'readback settlement requires its original gate and terminal proof' USING ERRCODE='23514';
      END IF;
      IF selected='null'::jsonb AND prior->'closure'='null'::jsonb AND held IS NULL
        AND at<birbcrew_ts.job_read_time(prior->'deadline') AND probe->'terminal'->>'kind'='read'
        AND probe->'terminal'->'receipt'->'observation'->>'kind'='verified' THEN
        selected:=jsonb_build_object('probeId',permission->'probeId','acceptedAt',probe->'recordedAt');
      END IF;
    ELSE RAISE EXCEPTION 'invalid or repeated readback transition' USING ERRCODE='23514'; END IF;
  ELSE action:='refresh'; END IF;
  IF prior->'closure'='null'::jsonb THEN
    closure_reason:=held;
    IF closure_reason IS NULL AND selected='null'::jsonb THEN
      IF at>=birbcrew_ts.job_read_time(prior->'deadline') THEN closure_reason:='deadline';
      ELSIF new_count>0 AND value->'probes'->(new_count-1)->>'kind'='settled' THEN
        IF value->'probes'->(new_count-1)->'terminal'->>'kind'='read'
          AND value->'probes'->(new_count-1)->'terminal'->'receipt'->'observation'->>'kind'='conflict' THEN closure_reason:='conflict';
        ELSIF new_count=4 THEN closure_reason:='exhausted';
        ELSIF greatest(at,birbcrew_ts.job_push_read_due(value))+interval '150 seconds'>=birbcrew_ts.job_read_time(value->'deadline') THEN closure_reason:='deadline'; END IF;
      ELSIF new_count=0 AND at+interval '150 seconds'>=birbcrew_ts.job_read_time(value->'deadline') THEN closure_reason:='deadline'; END IF;
    END IF;
    IF closure_reason IS NOT NULL THEN value:=jsonb_set(value,'{closure}',jsonb_build_object('reason',closure_reason,'closedAt',
      birbcrew_ts.job_read_timestamp(greatest(at,birbcrew_ts.job_read_time(value->'openedAt'),birbcrew_ts.job_read_time(selected->'acceptedAt'))))); END IF;
  END IF;
  value:=jsonb_set(value,'{verified}',selected);
  IF action='refresh' AND value->'closure'=prior->'closure' THEN
    RAISE EXCEPTION 'readback mutation has no progress' USING ERRCODE='23514';
  END IF;
  IF NOT birbcrew_ts.job_push_read_window(value,OLD) THEN RAISE EXCEPTION 'derived readback state is invalid' USING ERRCODE='23514'; END IF;
  NEW.push_readback:=value;
  RETURN NEW;
END $$;

-- Withdrawing an unspent gate reduces admission. It attests no physical death
-- or absence; Root still supplies a separate terminal proof before settlement.
CREATE FUNCTION birbcrew_ts.withdraw_job_push_read(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; value jsonb; probe jsonb; count integer;
BEGIN
  -- Validate the complete target before taking the operation lock.
  PERFORM birbcrew_ts.inspect_job_push_read(target);
  operation:=birbcrew_ts.lock_job_push_readback(jsonb_build_object('ownerId',target->'original'->'ownerId',
    'jobId',target->'original'->'jobId','operationId',target->'original'->'operationId'));
  value:=operation.push_readback;
  SELECT item INTO probe FROM jsonb_array_elements(value->'probes') item WHERE item->'permission'->'probeId'=target->'probeId';
  IF probe->>'kind'<>'reserved' THEN RETURN probe; END IF;
  count:=jsonb_array_length(value->'probes');
  IF probe->'permission'->'probeId' IS DISTINCT FROM value->'probes'->(count-1)->'permission'->'probeId' THEN
    RAISE EXCEPTION 'readback withdrawal is not current' USING ERRCODE='55000';
  END IF;
  probe:=jsonb_build_object('kind','revoked','permission',probe->'permission','start',NULL,'reason','withdrawn',
    'revokedAt',birbcrew_ts.job_read_timestamp(clock_timestamp()));
  value:=jsonb_set(value,ARRAY['probes',(count-1)::text],probe);
  value:=jsonb_set(value,'{revision}',to_jsonb((value->>'revision')::bigint+1));
  UPDATE birbcrew_ts.job_operations SET push_readback=value WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN operation.push_readback->'probes'->(count-1);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.withdraw_job_push_read(jsonb) FROM PUBLIC;
