-- This is a once-only grant on the sole logical journal, not proof that a
-- kernel process started. The broker persists its real handle before claiming
-- and waits for this transaction's commit before opening the launch gate.
ALTER TABLE birbcrew_ts.job_operations
  ADD COLUMN physical_start_protocol text NOT NULL DEFAULT 'legacy_runtime' CHECK (physical_start_protocol IN ('legacy_runtime','sql_nonce_v1')),
  ADD COLUMN physical_start_nonce text CHECK (physical_start_nonce ~ '^[a-f0-9]{64}$'),
  ADD COLUMN physical_start_installation_id uuid,
  ADD COLUMN physical_start_instance_id uuid,
  ADD COLUMN physical_start_catalog_digest text CHECK (physical_start_catalog_digest ~ '^[a-f0-9]{64}$'),
  ADD COLUMN physical_start_claimed_at timestamptz,
  ADD CONSTRAINT job_physical_start_complete CHECK (
    (physical_start_nonce IS NULL AND physical_start_installation_id IS NULL AND physical_start_instance_id IS NULL
      AND physical_start_catalog_digest IS NULL AND physical_start_claimed_at IS NULL)
    OR (physical_start_nonce IS NOT NULL AND physical_start_installation_id IS NOT NULL AND physical_start_instance_id IS NOT NULL
      AND physical_start_catalog_digest IS NOT NULL AND physical_start_claimed_at IS NOT NULL));

CREATE FUNCTION birbcrew_ts.job_physical_start_catalog_digest() RETURNS text LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT encode(sha256(convert_to(string_agg(kind || ':' || descriptor_digest || E'\n','' ORDER BY kind COLLATE "C"),'UTF8')),'hex')
  FROM birbcrew_ts.job_operation_catalog
$$;

CREATE FUNCTION birbcrew_ts.check_job_physical_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.physical_start_protocol IS DISTINCT FROM OLD.physical_start_protocol THEN
    RAISE EXCEPTION 'physical launch protocol is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' AND OLD.physical_start_nonce IS NOT NULL THEN
    IF ROW(NEW.physical_start_nonce,NEW.physical_start_installation_id,NEW.physical_start_instance_id,NEW.physical_start_catalog_digest,NEW.physical_start_claimed_at)
      IS DISTINCT FROM ROW(OLD.physical_start_nonce,OLD.physical_start_installation_id,OLD.physical_start_instance_id,OLD.physical_start_catalog_digest,OLD.physical_start_claimed_at) THEN
      RAISE EXCEPTION 'physical first-start history is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.physical_start_nonce IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' OR NOT COALESCE(NEW.physical_start_protocol='sql_nonce_v1' AND NEW.state->>'kind'='dispatched' AND NEW.prepared_json IS NOT NULL
    AND NEW.physical_start_catalog_digest=birbcrew_ts.job_physical_start_catalog_digest(),false) THEN
    RAISE EXCEPTION 'physical first start requires committed dispatch preparation' USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active'
    AND installation_id=NEW.physical_start_installation_id AND instance_id=NEW.physical_start_instance_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'physical first start is held by installation identity' USING ERRCODE='55000'; END IF;
  PERFORM 1 FROM birbcrew_ts.job_execution_authority WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id
    AND generation=NEW.generation AND phase='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'physical first start has stale authority' USING ERRCODE='55000'; END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND state->>'desired'='running'
    AND state->>'work' NOT IN ('waiting_owner','watching_pr','merged','closed_unmerged')
    AND state->'execution'->>'kind' NOT IN ('stopping','paused','interrupted','stopped','recovery_required');
  IF NOT FOUND OR EXISTS(SELECT 1 FROM birbcrew_ts.job_commands WHERE job_id=NEW.job_id AND payload->>'kind'<>'create'
      AND receipt->'outcome'->>'kind'='admitted')
    OR EXISTS(SELECT 1 FROM birbcrew_ts.job_model_segments WHERE job_id=NEW.job_id AND state->>'kind' IN ('reserved','started')) THEN
    RAISE EXCEPTION 'physical first start is held by job control' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_physical_start_guard BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_physical_start();

CREATE FUNCTION birbcrew_ts.job_physical_start_receipt(operation birbcrew_ts.job_operations) RETURNS jsonb LANGUAGE sql STABLE
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT jsonb_build_object('version',1,'ownerId',operation.owner_id,'jobId',operation.job_id,'operationId',operation.operation_id,
    'attemptId',operation.attempt_id,'generation',operation.generation,'backend',operation.backend,'inputDigest',operation.input_digest,
    'preparedDigest',operation.prepared_digest,'nonce',operation.physical_start_nonce,'installationId',operation.physical_start_installation_id,
    'instanceId',operation.physical_start_instance_id,'catalogDigest',operation.physical_start_catalog_digest,
    'claimedAt',to_char(operation.physical_start_claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_physical_start_receipt(birbcrew_ts.job_operations) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.inspect_job_physical_start(target jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid
    AND physical_start_protocol='sql_nonce_v1'
    AND owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid AND attempt_id=(target->>'attemptId')::uuid
    AND generation=(target->>'generation')::bigint AND backend=target->>'backend'
    AND input_digest=target->>'inputDigest' AND prepared_digest=target->>'preparedDigest';
  IF NOT FOUND THEN RAISE EXCEPTION 'physical start target is unproven' USING ERRCODE='55000'; END IF;
  IF operation.physical_start_nonce IS NULL THEN RETURN jsonb_build_object('kind','unclaimed'); END IF;
  RETURN jsonb_build_object('kind','spent','receipt',birbcrew_ts.job_physical_start_receipt(operation));
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_physical_start(jsonb) FROM PUBLIC;

CREATE FUNCTION birbcrew_ts.claim_job_physical_start(target jsonb,expected_catalog text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE operation birbcrew_ts.job_operations;
BEGIN
  -- Match the journal's lock order so owner control and logical dispatch cannot
  -- change between this independent check and its durable once-only claim.
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'physical start target is unproven' USING ERRCODE='55000'; END IF;
  SELECT * INTO operation FROM birbcrew_ts.job_operations WHERE operation_id=(target->>'operationId')::uuid
    AND physical_start_protocol='sql_nonce_v1'
    AND owner_id=target->>'ownerId' AND job_id=(target->>'jobId')::uuid AND attempt_id=(target->>'attemptId')::uuid
    AND generation=(target->>'generation')::bigint AND backend=target->>'backend'
    AND input_digest=target->>'inputDigest' AND prepared_digest=target->>'preparedDigest' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'physical start target is unproven' USING ERRCODE='55000'; END IF;
  IF operation.physical_start_nonce IS NOT NULL THEN
    RETURN jsonb_build_object('kind','spent','receipt',birbcrew_ts.job_physical_start_receipt(operation));
  END IF;
  IF target->>'nonce' IS NULL OR target->>'nonce' !~ '^[a-f0-9]{64}$' OR expected_catalog IS NULL
    OR expected_catalog IS DISTINCT FROM birbcrew_ts.job_physical_start_catalog_digest() THEN
    RAISE EXCEPTION 'physical start catalog or nonce is unproven' USING ERRCODE='55000';
  END IF;
  UPDATE birbcrew_ts.job_operations SET physical_start_nonce=target->>'nonce',
    physical_start_installation_id=(target->>'installationId')::uuid,physical_start_instance_id=(target->>'instanceId')::uuid,
    physical_start_catalog_digest=expected_catalog,physical_start_claimed_at=clock_timestamp()
    WHERE operation_id=operation.operation_id RETURNING * INTO operation;
  RETURN jsonb_build_object('kind','claimed','receipt',birbcrew_ts.job_physical_start_receipt(operation));
END $$;
REVOKE ALL ON FUNCTION birbcrew_ts.claim_job_physical_start(jsonb,text) FROM PUBLIC;
