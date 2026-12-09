-- Independent read-only physical-retirement facts from one operation snapshot.
-- SQL099 only selects a probe during its first transition into settled. Thus
-- a settled nonselection cannot later become selected, including a late verified
-- diagnostic with a null selection. No cleanup progress is stored in SQL.
CREATE FUNCTION birbcrew_ts.inspect_job_push_read_retirement(target jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; original jsonb; probe jsonb; facts jsonb;
BEGIN
  original:=target->'original';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['original','probeId','permissionDigest'])
    AND birbcrew_ts.job_read_uuid(target->'probeId') AND birbcrew_ts.job_read_digest(target->'permissionDigest')
    AND birbcrew_ts.job_read_uuid(original->'operationId'),false) THEN
    RAISE EXCEPTION 'read retirement target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(original->>'operationId')::uuid
    AND kind='push_commit' AND backend='broker';
  -- Exact equality with the constructed original validates every remaining
  -- field and forbids extra keys, without interpreting caller-selected authority.
  IF NOT FOUND OR operation.push_readback IS NULL OR original IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'read retirement target is unavailable' USING ERRCODE='55000';
  END IF;
  SELECT item INTO probe FROM jsonb_array_elements(operation.push_readback->'probes') item
    WHERE item->'permission'->'probeId'=target->'probeId';
  IF NOT COALESCE(target->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')),false) THEN
    RAISE EXCEPTION 'read retirement permission is unproven' USING ERRCODE='55000';
  END IF;
  IF probe->>'kind'<>'settled' THEN
    RETURN jsonb_build_object('kind','held','target',target,'reason','not_terminal');
  END IF;
  facts:=jsonb_build_object('target',target,'terminal',probe->'terminal');
  IF operation.push_readback->'verified'->'probeId' IS DISTINCT FROM target->'probeId' THEN
    RETURN facts||jsonb_build_object('kind','nonselected');
  END IF;
  IF COALESCE(operation.delivered_at IS NOT NULL AND operation.runtime_result_receipt IS NULL
    AND birbcrew_ts.job_reconciled_push_matches(operation,operation.state)
    AND birbcrew_ts.job_reconciled_push_ack(operation.state,operation.effect_result_receipt),false) THEN
    RETURN facts||jsonb_build_object('kind','acknowledged','completion',operation.state,'acknowledgment',operation.effect_result_receipt);
  END IF;
  RETURN facts||jsonb_build_object('kind','selected');
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_push_read_retirement(jsonb) FROM PUBLIC;
