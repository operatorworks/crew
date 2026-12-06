-- Root checks this bounded frontier against its four retained private slots.
-- An absent private journal may initialize only before any SQL claim exists.
CREATE FUNCTION birbcrew_ts.inspect_job_watch_frontier(identity jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF NOT birbcrew_ts.job_watch_identity_valid(identity) THEN
    RAISE EXCEPTION 'invalid watch frontier identity' USING ERRCODE='55000';
  END IF;
  PERFORM 1 FROM birbcrew_ts.recovery_control WHERE singleton
    AND installation_id=(identity->>'installationId')::uuid AND instance_id=(identity->>'instanceId')::uuid FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'watch frontier installation mismatch' USING ERRCODE='55000'; END IF;
  SELECT jsonb_agg(jsonb_build_object('slot',slots.slot,'epoch',COALESCE(saved.epoch,0),'claim',saved.claim,
    'retirement',CASE WHEN saved.retired_at IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('certificateDigest',saved.certificate_digest,
      'retiredAt',to_char(saved.retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END) ORDER BY slots.slot)
    INTO result FROM generate_series(0,3) slots(slot) LEFT JOIN LATERAL (
      SELECT claims.* FROM birbcrew_ts.job_watch_read_claims claims
      WHERE installation_id=(identity->>'installationId')::uuid AND instance_id=(identity->>'instanceId')::uuid AND claims.slot=slots.slot
      ORDER BY epoch DESC LIMIT 1
    ) saved ON true;
  RETURN identity||jsonb_build_object('slots',result);
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_watch_frontier(jsonb) FROM PUBLIC;
