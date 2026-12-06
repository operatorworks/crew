-- Closing read admission is a reduction, never consent or launch permission.
-- It does not change the owner's desired state or the immutable release proof.
CREATE FUNCTION birbcrew_ts.seal_job_publication_renewal_reads(key jsonb) RETURNS jsonb LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations;
BEGIN
  original:=birbcrew_ts.lock_job_push_readback(key);
  IF NOT COALESCE(original.state->>'kind'='uncertain' AND original.push_readback->'closure'<>'null'::jsonb
    AND original.push_readback->'verified'='null'::jsonb
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_recovery_results result WHERE result.operation_id=original.operation_id)
    AND birbcrew_ts.job_push_read_window(original.push_readback,original)
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_execution_authority authority
      JOIN birbcrew_ts.job_executions execution ON execution.owner_id=authority.owner_id AND execution.job_id=authority.job_id
        AND execution.generation=authority.generation
      JOIN birbcrew_ts.job_recovery_cleanups cleanup ON cleanup.owner_id=execution.owner_id AND cleanup.job_id=execution.job_id
        AND cleanup.generation=execution.generation AND cleanup.worker_id=execution.worker_id AND cleanup.record=execution.state->'cleanup'
      JOIN birbcrew_ts.recovery_control control ON control.singleton
      WHERE authority.owner_id=original.owner_id AND authority.job_id=original.job_id AND authority.generation=original.generation
        AND authority.phase='quiesced' AND execution.state->>'kind'='released' AND control.phase='active'
        AND control.installation_id=original.physical_start_installation_id AND control.instance_id=original.physical_start_instance_id
        AND cleanup.record->>'installationId'=control.installation_id::text
        AND authority.read_installation_epoch=control.read_epoch),false) THEN
    RAISE EXCEPTION 'publication renewal requires a closed unknown readback and released execution' USING ERRCODE='55000';
  END IF;
  UPDATE birbcrew_ts.job_execution_authority SET read_sealed=true
    WHERE owner_id=original.owner_id AND job_id=original.job_id AND generation=original.generation;
  RETURN birbcrew_ts.advance_job_push_readback(key);
END $$;

-- Retained release and permanent floor remain facts after the current
-- authority advances. Each caller separately checks its present admission.
-- Compact logical facts for Root to compare with its complete retained reader
-- inventory and actual physical absence. A revoked permission is not a claim
-- that a process was historically never launched.
CREATE FUNCTION birbcrew_ts.job_publication_closed_reads(original birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE window_data jsonb:=original.push_readback; readers jsonb:='[]'; probe jsonb; selected jsonb; cleanup jsonb;
BEGIN
  IF NOT COALESCE(original.state->>'kind'='uncertain' AND birbcrew_ts.job_push_read_window(window_data,original)
    AND window_data->'closure'<>'null'::jsonb AND window_data->'verified'='null'::jsonb
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_recovery_results result WHERE result.operation_id=original.operation_id),false) THEN
    RAISE EXCEPTION 'publication renewal readback is not closed and unknown' USING ERRCODE='55000';
  END IF;
  SELECT retained.record INTO cleanup FROM birbcrew_ts.job_recovery_cleanups retained
    JOIN birbcrew_ts.job_executions execution ON execution.owner_id=retained.owner_id AND execution.job_id=retained.job_id
      AND execution.generation=retained.generation AND execution.worker_id=retained.worker_id AND execution.state->'cleanup'=retained.record
    JOIN birbcrew_ts.job_remote_read_seals seal ON seal.owner_id=execution.owner_id AND seal.job_id=execution.job_id AND seal.generation=execution.generation
    JOIN birbcrew_ts.recovery_control control ON control.singleton
    WHERE execution.owner_id=original.owner_id AND execution.job_id=original.job_id AND execution.generation=original.generation
      AND execution.state->>'kind'='released'
      AND seal.sealed_through>=(window_data->>'readEpoch')::bigint
      AND seal.installation_id=original.physical_start_installation_id AND seal.instance_id=original.physical_start_instance_id
      AND control.phase='active' AND control.installation_id=seal.installation_id AND control.instance_id=seal.instance_id
      AND control.read_epoch=(window_data->>'installationReadEpoch')::bigint
      AND retained.record->>'installationId'=control.installation_id::text;
  IF cleanup IS NULL THEN RAISE EXCEPTION 'publication renewal readers are not permanently sealed' USING ERRCODE='55000'; END IF;
  FOR probe IN SELECT value FROM jsonb_array_elements(window_data->'probes') LOOP
    selected:=jsonb_build_object('original',birbcrew_ts.job_read_original_target(original),'probeId',probe->'permission'->'probeId',
      'permissionDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'permission')));
    IF probe->>'kind'='revoked' THEN
      readers:=readers||jsonb_build_array(jsonb_build_object('kind','revoked','target',selected));
    ELSIF probe->>'kind'='settled' THEN
      readers:=readers||jsonb_build_array(jsonb_build_object('kind','terminal','target',selected,
        'terminalDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(probe->'terminal'))));
    ELSE RAISE EXCEPTION 'publication renewal still has an unresolved reader' USING ERRCODE='55000'; END IF;
  END LOOP;
  RETURN jsonb_build_object('version',1,'original',birbcrew_ts.job_read_original_target(original),
    'originalEvidenceDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data->'original')),
    'readbackRevision',window_data->'revision','readbackDigest',birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(window_data)),
    'readEpoch',window_data->'readEpoch','installationReadEpoch',window_data->'installationReadEpoch','closure',window_data->'closure',
    'cleanupDigest',cleanup->'cleanupDigest','readers',readers);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.seal_job_publication_renewal_reads(jsonb),
  birbcrew_ts.job_publication_closed_reads(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.inspect_job_publication_closed_reads(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE original birbcrew_ts.job_operations;
BEGIN
  IF NOT COALESCE(birbcrew_ts.job_read_keys(target,ARRAY['ownerId','jobId','generation','operationId','attemptId','backend','inputDigest','preparedDigest'])
    AND birbcrew_ts.job_read_uuid(target->'operationId'),false) THEN
    RAISE EXCEPTION 'publication closure target is invalid' USING ERRCODE='55000';
  END IF;
  SELECT * INTO original FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid;
  IF NOT FOUND OR target IS DISTINCT FROM birbcrew_ts.job_read_original_target(original) THEN
    RAISE EXCEPTION 'publication closure target is unavailable' USING ERRCODE='55000';
  END IF;
  RETURN birbcrew_ts.job_publication_closed_reads(original);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_publication_closed_reads(jsonb) FROM PUBLIC;
