CREATE FUNCTION birbcrew_ts.job_watch_target_valid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['ownerId','jobId','watchId','readId','sequence','requestDigest','registrationDigest'])
    AND jsonb_typeof(value->'ownerId')='string' AND length(value->>'ownerId') BETWEEN 1 AND 256
    AND birbcrew_ts.job_read_uuid(value->'jobId') AND birbcrew_ts.job_read_uuid(value->'watchId') AND birbcrew_ts.job_read_uuid(value->'readId')
    AND birbcrew_ts.job_read_uint(value->'sequence',1,9007199254740991)
    AND birbcrew_ts.job_read_digest(value->'requestDigest') AND birbcrew_ts.job_read_digest(value->'registrationDigest'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_watch_identity_valid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['installationId','instanceId','policyDigest'])
    AND birbcrew_ts.job_read_uuid(value->'installationId') AND birbcrew_ts.job_read_uuid(value->'instanceId')
    AND birbcrew_ts.job_read_digest(value->'policyDigest'),false)
$$;
CREATE FUNCTION birbcrew_ts.job_watch_claim_valid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(birbcrew_ts.job_read_keys(value,ARRAY['version','target','identity','slot','epoch','nonce','handleDigest'])
    AND value->'version'='1'::jsonb AND birbcrew_ts.job_watch_target_valid(value->'target')
    AND birbcrew_ts.job_watch_identity_valid(value->'identity') AND birbcrew_ts.job_read_uint(value->'slot',0,3)
    AND birbcrew_ts.job_read_uint(value->'epoch',1,9007199254740991)
    AND birbcrew_ts.job_read_digest(value->'nonce') AND birbcrew_ts.job_read_digest(value->'handleDigest'),false)
$$;

-- Claims name service-owned reads, never fabricated Native calls or generations.
-- The Root journal separately owns the actual process and one-shot gate.
CREATE TABLE birbcrew_ts.job_watch_read_claims (
  claim jsonb NOT NULL CHECK(birbcrew_ts.job_watch_claim_valid(claim)),
  watch_id uuid GENERATED ALWAYS AS ((claim#>>'{target,watchId}')::uuid) STORED,
  read_id uuid GENERATED ALWAYS AS ((claim#>>'{target,readId}')::uuid) STORED PRIMARY KEY,
  installation_id uuid GENERATED ALWAYS AS ((claim#>>'{identity,installationId}')::uuid) STORED,
  instance_id uuid GENERATED ALWAYS AS ((claim#>>'{identity,instanceId}')::uuid) STORED,
  slot integer GENERATED ALWAYS AS ((claim->>'slot')::integer) STORED,
  epoch bigint GENERATED ALWAYS AS ((claim->>'epoch')::bigint) STORED,
  nonce text GENERATED ALWAYS AS (claim->>'nonce') STORED UNIQUE,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  certificate_digest text CHECK(certificate_digest ~ '^[a-f0-9]{64}$'),
  UNIQUE(installation_id,instance_id,slot,epoch),
  FOREIGN KEY(watch_id,read_id) REFERENCES birbcrew_ts.job_watch_reads(watch_id,read_id),
  CHECK((retired_at IS NULL)=(certificate_digest IS NULL))
);
CREATE INDEX job_watch_claims_pending ON birbcrew_ts.job_watch_read_claims(watch_id,slot) WHERE retired_at IS NULL;

CREATE FUNCTION birbcrew_ts.inspect_job_watch_read(target jsonb,identity jsonb)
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
    'observationDigest',observed.observation_digest,'retirement',CASE WHEN saved.retired_at IS NULL THEN 'null'::jsonb ELSE
      jsonb_build_object('certificateDigest',saved.certificate_digest,'retiredAt',to_char(saved.retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END);
END $$;

CREATE FUNCTION birbcrew_ts.check_job_watch_claim() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE material jsonb;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT birbcrew_ts.job_watch_claim_valid(NEW.claim) OR NEW.retired_at IS NOT NULL OR NEW.certificate_digest IS NOT NULL THEN
      RAISE EXCEPTION 'invalid watch claim' USING ERRCODE='23514';
    END IF;
    material:=birbcrew_ts.inspect_job_watch_read(NEW.claim->'target',NEW.claim->'identity');
    PERFORM pg_advisory_xact_lock(hashtextextended('watch-start:'||(NEW.claim#>>'{identity,installationId}')||':'||(NEW.claim#>>'{identity,instanceId}'),0));
    IF material->'startEligible'<>'true'::jsonb OR material->'claim'<>'null'::jsonb THEN
      RAISE EXCEPTION 'watch read is not available for first start' USING ERRCODE='55000';
    END IF;
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE retired_at IS NULL AND
      (watch_id=(NEW.claim#>>'{target,watchId}')::uuid OR
        (installation_id=(NEW.claim#>>'{identity,installationId}')::uuid AND instance_id=(NEW.claim#>>'{identity,instanceId}')::uuid AND slot=(NEW.claim->>'slot')::int)))
      OR EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE installation_id=(NEW.claim#>>'{identity,installationId}')::uuid
        AND instance_id=(NEW.claim#>>'{identity,instanceId}')::uuid AND slot=(NEW.claim->>'slot')::int AND epoch>=(NEW.claim->>'epoch')::bigint) THEN
      RAISE EXCEPTION 'watch slot or epoch remains held' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP<>'UPDATE' OR NEW.claim IS DISTINCT FROM OLD.claim OR NEW.claimed_at IS DISTINCT FROM OLD.claimed_at
    OR (OLD.retired_at IS NOT NULL AND ROW(NEW.retired_at,NEW.certificate_digest) IS DISTINCT FROM ROW(OLD.retired_at,OLD.certificate_digest))
    OR (OLD.retired_at IS NULL AND NEW.retired_at IS NULL AND NEW.certificate_digest IS NOT NULL) THEN
    RAISE EXCEPTION 'immutable watch first-start history' USING ERRCODE='23514';
  END IF;
  IF OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL THEN
    PERFORM 1 FROM birbcrew_ts.job_watch_reads WHERE read_id=(OLD.claim#>>'{target,readId}')::uuid AND state IN ('applied','discarded');
    IF NOT FOUND THEN RAISE EXCEPTION 'watch result is not acknowledged' USING ERRCODE='55000'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_watch_claim_guard BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_watch_read_claims
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_watch_claim();
CREATE FUNCTION birbcrew_ts.refuse_job_watch_claim_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'watch first-start history cannot be truncated' USING ERRCODE='23514'; END $$;
CREATE TRIGGER job_watch_claim_no_truncate BEFORE TRUNCATE ON birbcrew_ts.job_watch_read_claims
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.refuse_job_watch_claim_truncate();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_watch_read_claims
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.claim_job_watch_read(value jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE material jsonb; saved birbcrew_ts.job_watch_read_claims;
BEGIN
  IF NOT birbcrew_ts.job_watch_claim_valid(value) THEN RAISE EXCEPTION 'invalid watch first start' USING ERRCODE='55000'; END IF;
  material:=birbcrew_ts.inspect_job_watch_read(value->'target',value->'identity');
  IF material->'claim'<>'null'::jsonb THEN
    RETURN jsonb_build_object('kind','spent','claim',material->'claim','claimedAt',material->'claimedAt');
  END IF;
  INSERT INTO birbcrew_ts.job_watch_read_claims(claim) VALUES(value) RETURNING * INTO saved;
  RETURN jsonb_build_object('kind','claimed','claim',saved.claim,
    'claimedAt',to_char(saved.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END $$;

CREATE FUNCTION birbcrew_ts.retire_job_watch_read(value jsonb,certificate text,acknowledged text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE material jsonb; saved birbcrew_ts.job_watch_read_claims;
BEGIN
  IF NOT birbcrew_ts.job_watch_claim_valid(value) OR certificate IS NULL OR certificate !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid watch retirement' USING ERRCODE='55000';
  END IF;
  material:=birbcrew_ts.inspect_job_watch_read(value->'target',value->'identity');
  IF material->'claim' IS DISTINCT FROM value OR material->>'state' NOT IN ('applied','discarded')
    OR NOT COALESCE((material->>'state'='discarded' AND material->'observationDigest'='null'::jsonb)
      OR (acknowledged ~ '^[a-f0-9]{64}$' AND material->>'observationDigest'=acknowledged),false) THEN
    RAISE EXCEPTION 'watch result acknowledgment mismatch' USING ERRCODE='55000';
  END IF;
  SELECT * INTO saved FROM birbcrew_ts.job_watch_read_claims WHERE read_id=(value#>>'{target,readId}')::uuid FOR UPDATE;
  IF saved.retired_at IS NOT NULL AND saved.certificate_digest<>certificate THEN
    RAISE EXCEPTION 'watch retirement certificate changed' USING ERRCODE='55000';
  END IF;
  UPDATE birbcrew_ts.job_watch_read_claims SET retired_at=COALESCE(retired_at,clock_timestamp()),certificate_digest=certificate WHERE read_id=saved.read_id;
  RETURN birbcrew_ts.inspect_job_watch_read(value->'target',value->'identity');
END $$;

REVOKE ALL ON FUNCTION birbcrew_ts.job_watch_target_valid(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.job_watch_identity_valid(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.job_watch_claim_valid(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_watch_read(jsonb,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.claim_job_watch_read(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.retire_job_watch_read(jsonb,text,text) FROM PUBLIC;
