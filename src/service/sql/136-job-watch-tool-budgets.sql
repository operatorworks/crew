ALTER TABLE birbcrew_ts.job_watch_cycles ADD COLUMN stop_reason text
  CHECK(stop_reason IN ('timed_out','token_limit','tool_limit','cancelled'));
ALTER TABLE birbcrew_ts.job_operations ADD COLUMN watch_cycle_id uuid REFERENCES birbcrew_ts.job_watch_cycles(cycle_id);
ALTER TABLE birbcrew_ts.job_watch_reads ADD COLUMN publication_operation_id uuid REFERENCES birbcrew_ts.job_operations(operation_id);
ALTER TABLE birbcrew_ts.job_watch_reads ADD CHECK((purpose='publication')=(publication_operation_id IS NOT NULL));

CREATE FUNCTION birbcrew_ts.reserve_job_watch_budget(p_owner text,p_job uuid,p_watch uuid,p_cycle uuid,p_reservation uuid,p_kind text,p_amount bigint)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE job birbcrew_ts.coding_jobs; watch birbcrew_ts.job_watches; cycle birbcrew_ts.job_watch_cycles;
  binding birbcrew_ts.job_repository_bindings; prior integer;
BEGIN
  IF p_kind NOT IN ('model','model_payload','tool','push') OR p_amount IS NULL OR p_amount<=0 OR p_reservation IS NULL THEN
    RAISE EXCEPTION 'invalid repair budget reservation' USING ERRCODE='55000';
  END IF;
  SELECT * INTO job FROM birbcrew_ts.coding_jobs WHERE owner_id=p_owner AND job_id=p_job FOR UPDATE;
  SELECT * INTO watch FROM birbcrew_ts.job_watches WHERE owner_id=p_owner AND job_id=p_job AND watch_id=p_watch FOR UPDATE;
  SELECT * INTO cycle FROM birbcrew_ts.job_watch_cycles WHERE watch_id=p_watch AND cycle_id=p_cycle FOR UPDATE;
  IF job.job_id IS NULL OR watch.watch_id IS NULL OR cycle.cycle_id IS NULL THEN
    RAISE EXCEPTION 'repair budget identity mismatch' USING ERRCODE='55000';
  END IF;
  SELECT * INTO binding FROM birbcrew_ts.job_repository_bindings WHERE owner_id=p_owner AND job_id=p_job ORDER BY revision DESC LIMIT 1;
  IF NOT COALESCE(watch.active_cycle_id=p_cycle AND watch.lifecycle='open' AND cycle.state IN ('queued','running')
    AND binding.revision=watch.binding_revision AND binding.record->>'scopeDigest'=watch.registration->>'authorizationDigest'
    AND binding.record->'repository'=watch.registration#>'{binding,repository}'
    AND job.state->>'desired'='running' AND job.state->>'work' NOT IN ('waiting_owner','merged','closed_unmerged')
    AND job.state->'execution'->>'kind' NOT IN ('stopping','paused','interrupted','stopped','recovery_required')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation WHERE operation.job_id=p_job
      AND (operation.state->>'kind'='authorized' OR (operation.state->>'kind' IN ('reserved','dispatched','uncertain') AND operation.linked_successor_id IS NULL))
      AND NOT(p_kind IN ('tool','push') AND operation.operation_id=p_reservation AND operation.state->>'kind'='reserved'))
    AND EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active')
    AND EXISTS(SELECT 1 FROM birbcrew_ts.model_readiness m WHERE m.profile_id=job.profile
      AND m.checked_at>=clock_timestamp()-interval '15 minutes' AND m.descriptor->>'readiness'='ready')
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands command WHERE command.job_id=p_job AND command.receipt->'outcome'->>'kind'='admitted'),false) THEN
    RETURN '{"kind":"held"}'::jsonb;
  END IF;
  IF cycle.deadline<=clock_timestamp() THEN RETURN '{"kind":"exhausted","reason":"timed_out"}'::jsonb; END IF;
  SELECT amount INTO prior FROM birbcrew_ts.job_watch_budget_reservations WHERE cycle_id=p_cycle AND reservation_id=p_reservation AND kind=p_kind;
  IF FOUND THEN
    IF prior<>p_amount THEN RAISE EXCEPTION 'repair budget reservation changed' USING ERRCODE='55000'; END IF;
    RETURN '{"kind":"reserved"}'::jsonb;
  END IF;
  IF p_kind IN ('model','model_payload') AND p_amount>cycle.max_tokens-cycle.reserved_tokens THEN
    RETURN '{"kind":"exhausted","reason":"token_limit"}'::jsonb;
  END IF;
  IF p_kind='tool' AND p_amount>cycle.max_tools-cycle.reserved_tools THEN RETURN '{"kind":"exhausted","reason":"tool_limit"}'::jsonb; END IF;
  IF p_kind='push' AND (p_amount<>1 OR cycle.push_operation_id IS NOT NULL) THEN RETURN '{"kind":"exhausted","reason":"push_limit"}'::jsonb; END IF;
  INSERT INTO birbcrew_ts.job_watch_budget_reservations(cycle_id,reservation_id,kind,amount) VALUES(p_cycle,p_reservation,p_kind,p_amount::integer);
  UPDATE birbcrew_ts.job_watch_cycles SET reserved_tokens=reserved_tokens+CASE WHEN p_kind IN ('model','model_payload') THEN p_amount::integer ELSE 0 END,
    reserved_tools=reserved_tools+CASE WHEN p_kind='tool' THEN p_amount::integer ELSE 0 END,
    push_operation_id=CASE WHEN p_kind='push' THEN p_reservation ELSE push_operation_id END WHERE cycle_id=p_cycle;
  RETURN '{"kind":"reserved"}'::jsonb;
END $$;

CREATE FUNCTION birbcrew_ts.reserve_job_watch_scope_budget(p_owner text,p_job uuid,p_generation bigint,p_operation uuid,p_kind text)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE execution birbcrew_ts.job_executions; cycle birbcrew_ts.job_watch_cycles; result jsonb; reason text;
BEGIN
  IF p_kind NOT IN ('tool','push') THEN RAISE EXCEPTION 'invalid repair operation budget' USING ERRCODE='55000'; END IF;
  PERFORM 1 FROM birbcrew_ts.coding_jobs WHERE owner_id=p_owner AND job_id=p_job FOR UPDATE;
  SELECT * INTO execution FROM birbcrew_ts.job_executions WHERE owner_id=p_owner AND job_id=p_job AND generation=p_generation;
  IF execution.worker_id IS NULL THEN
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_watches w JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=w.active_cycle_id
      WHERE w.owner_id=p_owner AND w.job_id=p_job AND c.state IN ('queued','running','cancel_requested')) THEN
      RAISE EXCEPTION 'repair execution unavailable' USING ERRCODE='55000';
    END IF;
    RETURN '{"kind":"reserved"}'::jsonb;
  END IF;
  IF execution.watch_cycle_id IS NULL THEN RETURN '{"kind":"reserved"}'::jsonb; END IF;
  SELECT * INTO cycle FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=execution.watch_cycle_id;
  IF p_kind='push' AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation WHERE operation_id=p_operation
    AND owner_id=p_owner AND job_id=p_job AND generation=p_generation AND watch_cycle_id=cycle.cycle_id
    AND kind='push_commit' AND state->>'kind'='reserved') THEN
    RAISE EXCEPTION 'repair push reservation identity mismatch' USING ERRCODE='55000';
  END IF;
  result:=CASE WHEN execution.state->>'kind'='active' THEN
    birbcrew_ts.reserve_job_watch_budget(p_owner,p_job,cycle.watch_id,cycle.cycle_id,p_operation,p_kind,1) ELSE '{"kind":"held"}'::jsonb END;
  IF result->>'kind'='reserved' THEN RETURN result; END IF;
  reason:=CASE WHEN result->>'reason' IN ('timed_out','token_limit','tool_limit') THEN result->>'reason' ELSE 'cancelled' END;
  UPDATE birbcrew_ts.job_watch_cycles SET state='cancel_requested',stop_reason=COALESCE(stop_reason,reason)
    WHERE cycle_id=cycle.cycle_id AND state IN ('queued','running');
  RETURN jsonb_build_object('kind','refused','reason',reason);
END $$;

CREATE FUNCTION birbcrew_ts.guard_job_watch_operation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected uuid;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.watch_cycle_id IS DISTINCT FROM OLD.watch_cycle_id THEN
      RAISE EXCEPTION 'immutable repair operation origin' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.origin_kind='native' THEN
    SELECT watch_cycle_id INTO expected FROM birbcrew_ts.job_executions
      WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id AND generation=NEW.generation;
  END IF;
  IF NEW.watch_cycle_id IS NOT NULL AND NEW.watch_cycle_id IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'repair operation origin mismatch' USING ERRCODE='23514';
  END IF;
  NEW.watch_cycle_id:=expected;
  IF expected IS NOT NULL AND NEW.state->>'kind'='reserved' AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watch_budget_reservations WHERE cycle_id=expected AND reservation_id=NEW.operation_id AND kind='tool' AND amount=1) THEN
    RAISE EXCEPTION 'repair tool needs its committed budget reservation' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_operation_origin BEFORE INSERT OR UPDATE ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_watch_operation();

CREATE FUNCTION birbcrew_ts.guard_job_watch_publication_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.publication_operation_id IS DISTINCT FROM OLD.publication_operation_id THEN
      RAISE EXCEPTION 'immutable publication read target' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.publication_operation_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watches watch JOIN birbcrew_ts.job_operations operation
      ON operation.owner_id=watch.owner_id AND operation.job_id=watch.job_id AND operation.watch_cycle_id=watch.active_cycle_id
      WHERE watch.watch_id=NEW.watch_id AND operation.operation_id=NEW.publication_operation_id
        AND operation.kind IN ('push_commit','reply_to_pr') AND operation.state->>'kind'='reserved' AND operation.physical_start_nonce IS NULL) THEN
    RAISE EXCEPTION 'publication observation has no matching repair operation' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_publication_read_binding BEFORE INSERT OR UPDATE ON birbcrew_ts.job_watch_reads
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_watch_publication_read();

CREATE FUNCTION birbcrew_ts.guard_job_watch_first_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cycle birbcrew_ts.job_watch_cycles; watch birbcrew_ts.job_watches;
BEGIN
  IF NEW.watch_cycle_id IS NULL OR OLD.physical_start_nonce IS NOT NULL OR NEW.physical_start_nonce IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO cycle FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=NEW.watch_cycle_id FOR SHARE;
  SELECT * INTO watch FROM birbcrew_ts.job_watches WHERE watch_id=cycle.watch_id;
  IF NOT COALESCE(cycle.state='running' AND cycle.deadline>clock_timestamp() AND watch.lifecycle='open'
    AND watch.active_cycle_id=cycle.cycle_id AND watch.owner_id=NEW.owner_id AND watch.job_id=NEW.job_id AND watch.head_sha=cycle.head_sha
    AND cycle.reserved_tokens<=cycle.max_tokens AND cycle.reserved_tools<=cycle.max_tools
    AND birbcrew_ts.job_watch_registration(NEW.owner_id,NEW.job_id)=watch.registration
    AND EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_budget_reservations WHERE cycle_id=cycle.cycle_id AND reservation_id=NEW.operation_id AND kind='tool' AND amount=1)
    AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations other WHERE other.job_id=NEW.job_id AND other.operation_id<>NEW.operation_id
      AND other.state->>'kind' IN ('dispatched','uncertain')),false) THEN
    RAISE EXCEPTION 'repair first start is held by cycle authority' USING ERRCODE='55000';
  END IF;
  IF NEW.kind='create_draft_pr' THEN RAISE EXCEPTION 'repair cannot create another pull request' USING ERRCODE='55000'; END IF;
  IF NEW.kind='push_commit' AND NOT COALESCE(cycle.push_operation_id=NEW.operation_id AND EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watch_budget_reservations WHERE cycle_id=cycle.cycle_id AND reservation_id=NEW.operation_id AND kind='push' AND amount=1),false) THEN
    RAISE EXCEPTION 'repair push exceeds its publication allowance' USING ERRCODE='55000';
  END IF;
  IF NEW.kind IN ('push_commit','reply_to_pr') AND NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.job_watch_reads observation JOIN birbcrew_ts.job_watch_read_claims claim ON claim.read_id=observation.read_id
      WHERE observation.watch_id=watch.watch_id AND observation.publication_operation_id=NEW.operation_id AND observation.purpose='publication'
        AND observation.state='applied' AND observation.remote_lifecycle='open' AND observation.head_sha=cycle.head_sha
        AND observation.completed_at>=NEW.created_at AND observation.completed_at>=clock_timestamp()-interval '60 seconds' AND claim.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'repair publication needs a fresh retired Root observation' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_operation_first_start BEFORE UPDATE OF physical_start_nonce ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_job_watch_first_start();

CREATE FUNCTION birbcrew_ts.inspect_job_watch_controls() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('version',1,'enabled',count(*)=4 AND COALESCE(bool_and(trigger.tgenabled IN ('O','A')),false))
    FROM pg_catalog.pg_trigger trigger JOIN pg_catalog.pg_class relation ON relation.oid=trigger.tgrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace
    WHERE namespace.nspname='birbcrew_ts' AND (relation.relname,trigger.tgname) IN (
      ('job_operations','watch_operation_origin'),('job_operations','watch_operation_first_start'),
      ('job_watch_reads','watch_publication_read_binding'),('job_executions','watch_execution_guard'));
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.reserve_job_watch_budget(text,uuid,uuid,uuid,uuid,text,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.reserve_job_watch_scope_budget(text,uuid,bigint,uuid,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION birbcrew_ts.inspect_job_watch_controls() FROM PUBLIC;
