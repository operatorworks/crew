ALTER TABLE birbcrew_ts.job_watch_cycles ADD COLUMN owner_admission_through bigint
  CHECK(owner_admission_through BETWEEN 0 AND 9007199254740991);

CREATE FUNCTION birbcrew_ts.guard_watch_owner_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE admission bigint;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.owner_admission_through IS DISTINCT FROM OLD.owner_admission_through THEN
      RAISE EXCEPTION 'immutable repair owner boundary' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT job.last_admission INTO admission FROM birbcrew_ts.coding_jobs job JOIN birbcrew_ts.job_watches watch
    ON watch.owner_id=job.owner_id AND watch.job_id=job.job_id WHERE watch.watch_id=NEW.watch_id FOR UPDATE OF job;
  IF admission IS NULL OR (NEW.owner_admission_through IS NOT NULL AND NEW.owner_admission_through<>admission) THEN
    RAISE EXCEPTION 'repair owner boundary must come from its locked job' USING ERRCODE='55000';
  END IF;
  NEW.owner_admission_through:=admission;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_owner_admission BEFORE INSERT OR UPDATE ON birbcrew_ts.job_watch_cycles
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_owner_admission();

CREATE FUNCTION birbcrew_ts.job_watch_owner_boundary(p_cycle uuid)
RETURNS TABLE(admission_through bigint,pending boolean,steered boolean) LANGUAGE sql STABLE AS $$
  SELECT cycle.owner_admission_through,
    COALESCE(bool_or(command.receipt->'outcome'->>'kind'='admitted'),false),
    COALESCE(bool_or(command.receipt->'outcome'->>'kind'='applied'),false)
  FROM birbcrew_ts.job_watch_cycles cycle JOIN birbcrew_ts.job_watches watch ON watch.watch_id=cycle.watch_id
  LEFT JOIN birbcrew_ts.job_commands command ON command.owner_id=watch.owner_id AND command.job_id=watch.job_id
    AND command.admission_sequence>cycle.owner_admission_through AND command.payload->>'kind'='message'
  WHERE cycle.cycle_id=p_cycle GROUP BY cycle.owner_admission_through
$$;
CREATE FUNCTION birbcrew_ts.job_watch_owner_current(p_cycle uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT admission_through IS NOT NULL AND NOT pending AND NOT steered FROM birbcrew_ts.job_watch_owner_boundary(p_cycle)
$$;

CREATE OR REPLACE FUNCTION birbcrew_ts.reserve_job_watch_budget(p_owner text,p_job uuid,p_watch uuid,p_cycle uuid,p_reservation uuid,p_kind text,p_amount bigint)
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
    AND COALESCE(birbcrew_ts.job_watch_owner_current(cycle.cycle_id),false)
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


CREATE FUNCTION birbcrew_ts.guard_watch_owner_first_start() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.watch_cycle_id IS NULL OR OLD.physical_start_nonce IS NOT NULL OR NEW.physical_start_nonce IS NULL THEN RETURN NEW; END IF;
  IF NOT COALESCE(birbcrew_ts.job_watch_owner_current(NEW.watch_cycle_id),false) THEN
    RAISE EXCEPTION 'repair cannot cross newer owner input' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_owner_first_start BEFORE UPDATE OF physical_start_nonce ON birbcrew_ts.job_operations
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_owner_first_start();

CREATE OR REPLACE FUNCTION birbcrew_ts.inspect_job_watch_controls() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('version',2,'enabled',count(*)=6 AND COALESCE(bool_and(t.tgenabled IN ('O','A')),false))
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class r ON r.oid=t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace
    WHERE n.nspname='birbcrew_ts' AND (r.relname,t.tgname) IN (
      ('job_operations','watch_operation_origin'),('job_operations','watch_operation_first_start'),
      ('job_watch_reads','watch_publication_read_binding'),('job_executions','watch_execution_guard'),
      ('job_watch_cycles','watch_owner_admission'),('job_operations','watch_owner_first_start'));
$$;
REVOKE ALL ON FUNCTION birbcrew_ts.job_watch_owner_boundary(uuid),birbcrew_ts.job_watch_owner_current(uuid) FROM PUBLIC;
