-- Logical eligibility only; physical cleanup and archive progress belong to Root.
-- One independent snapshot observes the already immutable completion and ACK.
CREATE FUNCTION birbcrew_ts.inspect_job_original_retirement(target jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    AND birbcrew_ts.job_read_uuid(target->'operationId'),false) THEN
    RAISE EXCEPTION 'original retirement target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid
    AND backend='broker' AND physical_start_protocol='sql_nonce_v1';
  IF NOT FOUND OR target IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'original retirement target is unavailable' USING ERRCODE='55000';
  END IF;
  IF COALESCE(operation.state->>'kind'='completed' AND operation.delivered_at IS NOT NULL
    AND operation.runtime_result_receipt IS NULL AND operation.effect_result_receipt IS NOT NULL
    AND operation.physical_start_nonce IS NOT NULL AND
    (birbcrew_ts.job_commit_source_retired(operation) OR
      (birbcrew_ts.job_reconciled_push_matches(operation,operation.state)
        AND birbcrew_ts.job_reconciled_push_ack(operation.state,operation.effect_result_receipt))),false) THEN
    RETURN jsonb_build_object('kind','acknowledged','target',target,
      'completion',operation.state,'acknowledgment',operation.effect_result_receipt);
  END IF;
  RETURN jsonb_build_object('kind','held','target',target,'reason','not_acknowledged');
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_original_retirement(jsonb) FROM PUBLIC;
