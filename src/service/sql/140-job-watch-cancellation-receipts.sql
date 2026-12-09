CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_watch_read(target jsonb,identity jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE job birbcrew_ts.coding_jobs; watch birbcrew_ts.job_watches; observed birbcrew_ts.job_watch_reads;
  saved birbcrew_ts.job_watch_read_claims; descriptor jsonb; fresh jsonb; eligible boolean:=false; request jsonb:='null';
BEGIN
  IF NOT birbcrew_ts.job_watch_target_valid(target) OR NOT birbcrew_ts.job_watch_identity_valid(identity) THEN
    RAISE EXCEPTION 'invalid watch read inspection' USING ERRCODE='55000';
  END IF;
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'watch job unavailable' USING ERRCODE='55000'; END IF;
  SELECT * INTO watch FROM birbcrew_ts.job_watches WHERE owner_id=job.owner_id AND job_id=job.job_id AND watch_id=(target->>'watchId')::uuid FOR UPDATE;
  IF NOT FOUND OR watch.registration_digest<>target->>'registrationDigest'
    OR watch.registration_digest<>birbcrew_ts.job_prepared_digest(birbcrew_ts.job_preparation_canonical(watch.registration)) THEN
    RAISE EXCEPTION 'watch registration mismatch' USING ERRCODE='55000';
  END IF;
  SELECT * INTO observed FROM birbcrew_ts.job_watch_reads WHERE watch_id=watch.watch_id AND read_id=(target->>'readId')::uuid FOR UPDATE;
  IF NOT FOUND OR observed.sequence::text<>target->>'sequence' OR observed.request_digest<>target->>'requestDigest' THEN
    RAISE EXCEPTION 'watch read mismatch' USING ERRCODE='55000';
  END IF;
  descriptor:=observed.request;
  IF NOT COALESCE(birbcrew_ts.job_read_keys(descriptor,ARRAY['binding','cacheDigest'])
    AND descriptor->'binding'=watch.registration->'binding' AND birbcrew_ts.job_read_digest(descriptor->'cacheDigest'),false) THEN
    RAISE EXCEPTION 'watch request descriptor mismatch' USING ERRCODE='55000';
  END IF;
  IF observed.state='reserved' THEN
    request:=jsonb_build_object('binding',descriptor->'binding','cache',watch.cache);
    PERFORM 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active'
      AND installation_id=(identity->>'installationId')::uuid AND instance_id=(identity->>'instanceId')::uuid FOR SHARE;
    IF FOUND AND watch.lifecycle='open' AND watch.active_read_id=observed.read_id AND watch.read_sequence=observed.sequence
      AND job.state->>'desired'<>'stopped' AND job.state->>'work' NOT IN ('merged','closed_unmerged') THEN
      fresh:=birbcrew_ts.job_watch_registration(job.owner_id,job.job_id);
      eligible:=fresh IS NOT NULL AND fresh=watch.registration;
    END IF;
  END IF;
  SELECT * INTO saved FROM birbcrew_ts.job_watch_read_claims WHERE read_id=observed.read_id;
  RETURN jsonb_build_object('target',target,'identity',identity,'state',observed.state,'request',request,
    'cacheDigest',descriptor->'cacheDigest','registration',watch.registration,'startEligible',COALESCE(eligible,false),
    'claim',saved.claim,'claimedAt',CASE WHEN saved.claim IS NULL THEN NULL ELSE
      to_char(saved.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'acknowledgedRetirementDigest',observed.retirement_digest,
    'observationDigest',observed.observation_digest,'retirement',CASE WHEN saved.retired_at IS NULL THEN 'null'::jsonb ELSE
      jsonb_build_object('certificateDigest',saved.certificate_digest,'retiredAt',to_char(saved.retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END);
END $$;
