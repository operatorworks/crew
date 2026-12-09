-- Explicit operator review of quarantined post-backup GitHub observations and
-- durable per-job quarantine holds applied atomically on restore activation.

-- Enforce the 8 MiB size bound per appended inventory rather than cumulatively
-- across the append-only history so repeated re-inventories cannot wedge a held restore.
DO $$
DECLARE constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid=con.conrelid
    JOIN pg_namespace ns ON ns.oid=rel.relnamespace
    WHERE ns.nspname='birbcrew_ts' AND rel.relname='recovery_runs' AND con.contype='c'
      AND pg_get_constraintdef(con.oid) LIKE '%github_inventories%'
  LOOP
    EXECUTE format('ALTER TABLE birbcrew_ts.recovery_runs DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;
ALTER TABLE birbcrew_ts.recovery_runs
  ADD CONSTRAINT recovery_runs_github_inventories_array CHECK(jsonb_typeof(github_inventories)='array');

CREATE OR REPLACE FUNCTION birbcrew_ts.protect_recovery_github_inventory() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF TG_OP='UPDATE' AND NEW.github_inventories=OLD.github_inventories THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NEW.github_inventories='[]'::jsonb THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote recovery inventory requires the operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF TG_OP<>'UPDATE' OR control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR jsonb_array_length(NEW.github_inventories)<>jsonb_array_length(OLD.github_inventories)+1
    OR NEW.github_inventories-(jsonb_array_length(NEW.github_inventories)-1)<>OLD.github_inventories
    OR NEW.github_inventories->-1->>'acceptanceKey' IS DISTINCT FROM control.accepted_restore_key
    OR octet_length((NEW.github_inventories->-1)::text)>8388608 THEN
    RAISE EXCEPTION 'Remote recovery inventory requires an append on its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE birbcrew_ts.recovery_github_reviews (
  review_id bigserial PRIMARY KEY,
  generation uuid NOT NULL REFERENCES birbcrew_ts.recovery_runs(generation),
  acceptance_key text NOT NULL CHECK(octet_length(acceptance_key) BETWEEN 1 AND 100),
  status text NOT NULL DEFAULT 'reviewed' CHECK(status IN ('reviewed','invalidated')),
  inventory_digest text CHECK((status='invalidated' AND inventory_digest IS NULL) OR (status='reviewed' AND inventory_digest IS NOT NULL AND inventory_digest ~ '^[a-f0-9]{64}$')),
  review_digest text CHECK((status='invalidated' AND review_digest IS NULL) OR (status='reviewed' AND review_digest IS NOT NULL AND review_digest ~ '^[a-f0-9]{64}$')),
  receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=8388608),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX recovery_github_reviews_latest ON birbcrew_ts.recovery_github_reviews(generation,acceptance_key,review_id DESC);

CREATE FUNCTION birbcrew_ts.protect_recovery_github_review() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote recovery review requires the operator session' USING ERRCODE='42501';
  END IF;
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'Remote recovery review history is immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR NEW.acceptance_key IS DISTINCT FROM control.accepted_restore_key
    OR NEW.receipt->>'acceptanceKey' IS DISTINCT FROM control.accepted_restore_key
    OR (NEW.status='reviewed' AND NEW.receipt->>'inventoryDigest' IS DISTINCT FROM NEW.inventory_digest) THEN
    RAISE EXCEPTION 'Remote recovery review requires an insert on its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_github_review BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.recovery_github_reviews
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_review();
CREATE FUNCTION birbcrew_ts.refuse_recovery_github_review_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Remote recovery review history cannot be truncated' USING ERRCODE='23514'; END $$;
CREATE TRIGGER recovery_github_review_no_truncate BEFORE TRUNCATE ON birbcrew_ts.recovery_github_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.refuse_recovery_github_review_truncate();

CREATE TABLE birbcrew_ts.job_restore_quarantines (
  quarantine_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  acceptance_key text NOT NULL CHECK(octet_length(acceptance_key) BETWEEN 1 AND 100),
  inventory_digest text NOT NULL CHECK(inventory_digest ~ '^[a-f0-9]{64}$'),
  review_digest text NOT NULL CHECK(review_digest ~ '^[a-f0-9]{64}$'),
  issues jsonb NOT NULL CHECK(jsonb_typeof(issues)='array' AND jsonb_array_length(issues) <= 12800 AND octet_length(issues::text)<=8388608),
  shared_repositories jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(shared_repositories)='array' AND jsonb_array_length(shared_repositories) <= 32 AND octet_length(shared_repositories::text)<=16384),
  prior_work text NOT NULL CHECK(prior_work IN ('implementing','waiting_owner','watching_pr','merged','closed_unmerged','blocked')),
  prior_execution jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  resolution_command_id uuid,
  superseded_at timestamptz,
  superseded_by_acceptance_key text CHECK(superseded_by_acceptance_key IS NULL OR octet_length(superseded_by_acceptance_key) BETWEEN 1 AND 100),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id),
  FOREIGN KEY(owner_id,resolution_command_id) REFERENCES birbcrew_ts.job_commands(owner_id,command_id),
  CHECK(jsonb_array_length(issues) >= 1 OR jsonb_array_length(shared_repositories) >= 1),
  CHECK((resolved_at IS NULL)=(resolution_command_id IS NULL)),
  CHECK((superseded_at IS NULL)=(superseded_by_acceptance_key IS NULL)),
  CHECK(NOT (resolved_at IS NOT NULL AND superseded_at IS NOT NULL))
);
CREATE UNIQUE INDEX job_restore_quarantines_active ON birbcrew_ts.job_restore_quarantines(job_id)
  WHERE resolved_at IS NULL AND superseded_at IS NULL;

CREATE FUNCTION birbcrew_ts.job_restore_quarantined(target_job_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_restore_quarantines
    WHERE job_id=target_job_id AND resolved_at IS NULL AND superseded_at IS NULL
  );
$$;

CREATE FUNCTION birbcrew_ts.guard_job_restore_quarantine() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Restore quarantine history is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.resolved_at IS NOT NULL OR NEW.resolution_command_id IS NOT NULL
      OR NEW.superseded_at IS NOT NULL OR NEW.superseded_by_acceptance_key IS NOT NULL THEN
      RAISE EXCEPTION 'Restore quarantine cannot start resolved or superseded' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF ROW(NEW.quarantine_id,NEW.owner_id,NEW.job_id,NEW.acceptance_key,NEW.inventory_digest,NEW.review_digest,NEW.issues,NEW.shared_repositories,NEW.prior_work,NEW.prior_execution,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.quarantine_id,OLD.owner_id,OLD.job_id,OLD.acceptance_key,OLD.inventory_digest,OLD.review_digest,OLD.issues,OLD.shared_repositories,OLD.prior_work,OLD.prior_execution,OLD.created_at)
    OR ((OLD.resolved_at IS NOT NULL OR OLD.superseded_at IS NOT NULL)
      AND ROW(NEW.resolved_at,NEW.resolution_command_id,NEW.superseded_at,NEW.superseded_by_acceptance_key)
        IS DISTINCT FROM ROW(OLD.resolved_at,OLD.resolution_command_id,OLD.superseded_at,OLD.superseded_by_acceptance_key)) THEN
    RAISE EXCEPTION 'Restore quarantine evidence is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_restore_quarantine_guard BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.job_restore_quarantines
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_restore_quarantine();
CREATE FUNCTION birbcrew_ts.refuse_job_restore_quarantine_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Restore quarantine history cannot be truncated' USING ERRCODE='23514'; END $$;
CREATE TRIGGER job_restore_quarantine_no_truncate BEFORE TRUNCATE ON birbcrew_ts.job_restore_quarantines
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.refuse_job_restore_quarantine_truncate();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_restore_quarantines
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

-- Explicit restore-retirement provenance for pre-restore watch reads so repair
-- admission never reconstructs retirement digests in SQL.
ALTER TABLE birbcrew_ts.job_watch_reads
  ADD COLUMN restore_retired boolean NOT NULL DEFAULT false;

CREATE FUNCTION birbcrew_ts.job_watch_read_current_instance(target_read_id uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watch_reads r
    WHERE r.read_id=target_read_id
      AND NOT r.restore_retired
      AND NOT EXISTS(
        SELECT 1 FROM birbcrew_ts.job_watch_read_claims claim
        WHERE claim.read_id=r.read_id
          AND claim.instance_id<>(SELECT instance_id FROM birbcrew_ts.recovery_control WHERE singleton)
      )
  );
$$;

-- Shared lookup for an applied retain_uncertainty_and_stop command targeting
-- one recovery operation, model segment, or restore quarantine.
CREATE FUNCTION birbcrew_ts.job_retained_stop_command(
  target_owner_id text, target_job_id uuid, target_operation_id uuid
) RETURNS uuid
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT command_id FROM birbcrew_ts.job_commands
  WHERE owner_id=target_owner_id AND job_id=target_job_id
    AND payload->>'kind'='resolveRecovery'
    AND payload->>'disposition'='retain_uncertainty_and_stop'
    AND payload->>'operationId'=target_operation_id::text
    AND receipt->'outcome'->>'kind'='applied'
  ORDER BY admission_sequence DESC LIMIT 1;
$$;

-- Shared lookup for unsettled local operations (dispatched/uncertain without a
-- linked successor) and active model segments (reserved/started, plus an
-- explicitly displaced abandoned segment when preferred_id is supplied) that
-- have not been settled by an applied retain_uncertainty_and_stop command.
CREATE FUNCTION birbcrew_ts.job_unsettled_local_targets(
  target_owner_id text, target_job_id uuid, preferred_id uuid DEFAULT NULL
) RETURNS TABLE(id uuid, prio int, created_at timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
  SELECT targets.id, targets.prio, targets.created_at FROM (
    SELECT operation_id AS id, 1 AS prio, created_at
      FROM birbcrew_ts.job_operations
      WHERE owner_id=target_owner_id AND job_id=target_job_id
        AND state->>'kind' IN ('dispatched','uncertain') AND linked_successor_id IS NULL
    UNION ALL
    SELECT segment_id AS id, 2 AS prio, created_at
      FROM birbcrew_ts.job_model_segments
      WHERE owner_id=target_owner_id AND job_id=target_job_id
        AND (state->>'kind' IN ('reserved','started')
             OR (state->>'kind'='abandoned' AND segment_id=preferred_id))
  ) targets
  WHERE birbcrew_ts.job_retained_stop_command(target_owner_id, target_job_id, targets.id) IS NULL;
$$;

-- Allow an applied retain_uncertainty_and_stop recovery resolution (as well as
-- a direct owner stop command) to cancel unstarted generation-free owner-linked
-- operations while the job is stopped.
CREATE OR REPLACE FUNCTION birbcrew_ts.check_job_queued_stop() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF OLD.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable queued cancellation' USING ERRCODE='23514';
  END IF;
  IF NEW.state->>'kind'='cancelled_unstarted' AND NEW.state IS DISTINCT FROM OLD.state AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_commands c JOIN birbcrew_ts.coding_jobs j ON j.owner_id=c.owner_id AND j.job_id=c.job_id
    WHERE c.owner_id=NEW.owner_id AND c.job_id=NEW.job_id AND c.command_id=(NEW.state->>'commandId')::uuid
      AND (
        (c.payload->>'kind'='stop' AND c.receipt->'outcome'->>'kind' IN ('admitted','applied'))
        OR (c.payload->>'kind'='resolveRecovery' AND c.payload->>'disposition'='retain_uncertainty_and_stop' AND c.receipt->'outcome'->>'kind'='applied')
      )
      AND j.state->>'desired'='stopped'
      AND OLD.state->>'kind'='authorized' AND OLD.origin_kind='owner_linked' AND OLD.generation IS NULL AND NEW.generation IS NULL) THEN
    RAISE EXCEPTION 'queued cancellation requires the authenticated Stop before first dispatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
