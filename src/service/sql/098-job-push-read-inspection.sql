-- Private physical-service lookup. A saved reservation, claim or terminal
-- observation is history; this function never grants a gate or changes a row.
CREATE FUNCTION birbcrew_ts.inspect_job_push_read(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations; original jsonb; probe jsonb;
BEGIN
  original:=target->'original';
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['original','probeId','permissionDigest'])
    AND birbcrew_ts.job_read_uuid(target->'probeId') AND birbcrew_ts.job_read_digest(target->'permissionDigest')
    AND birbcrew_ts.job_read_keys(original,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    AND jsonb_typeof(original->'ownerId')='string' AND length(original->>'ownerId') BETWEEN 1 AND 256
    AND birbcrew_ts.job_read_uuid(original->'jobId') AND birbcrew_ts.job_read_uuid(original->'operationId')
    AND birbcrew_ts.job_read_uuid(original->'attemptId') AND birbcrew_ts.job_read_uint(original->'generation',1,9007199254740991)
    AND original->>'backend'='broker' AND birbcrew_ts.job_read_digest(original->'inputDigest')
    AND birbcrew_ts.job_read_digest(original->'preparedDigest'),false) THEN
    RAISE EXCEPTION 'readback inspection target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE owner_id=original->>'ownerId' AND job_id=(original->>'jobId')::uuid
    AND operation_id=(original->>'operationId')::uuid AND kind='push_commit' AND backend='broker';
  IF NOT FOUND OR operation.push_readback IS NULL OR original IS DISTINCT FROM birbcrew_ts.job_read_original_target(operation) THEN
    RAISE EXCEPTION 'readback inspection target is unavailable' USING ERRCODE='55000';
  END IF;
  SELECT item INTO probe FROM jsonb_array_elements(operation.push_readback->'probes') item
    WHERE item->'permission'->'probeId'=target->'probeId';
  IF NOT COALESCE(target->>'permissionDigest'=birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')),false) THEN
    RAISE EXCEPTION 'readback inspection permission is unproven' USING ERRCODE='55000';
  END IF;
  RETURN probe;
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_push_read(jsonb) FROM PUBLIC;
