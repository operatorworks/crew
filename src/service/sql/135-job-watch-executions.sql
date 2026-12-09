ALTER TABLE birbcrew_ts.job_executions ADD COLUMN watch_cycle_id uuid
  REFERENCES birbcrew_ts.job_watch_cycles(cycle_id);
ALTER TABLE birbcrew_ts.job_executions ADD CHECK(owner_operation_id IS NULL OR watch_cycle_id IS NULL);

CREATE FUNCTION birbcrew_ts.guard_watch_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE watch birbcrew_ts.job_watches; cycle birbcrew_ts.job_watch_cycles;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.watch_cycle_id IS DISTINCT FROM OLD.watch_cycle_id THEN
      RAISE EXCEPTION 'immutable watch execution origin' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.watch_cycle_id IS NULL THEN
    IF EXISTS(SELECT 1 FROM birbcrew_ts.job_watches w JOIN birbcrew_ts.job_watch_cycles c ON c.cycle_id=w.active_cycle_id
      WHERE w.owner_id=NEW.owner_id AND w.job_id=NEW.job_id AND c.state IN ('queued','running')) THEN
      RAISE EXCEPTION 'repair execution must retain its watch cycle' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO cycle FROM birbcrew_ts.job_watch_cycles WHERE cycle_id=NEW.watch_cycle_id;
  SELECT * INTO watch FROM birbcrew_ts.job_watches WHERE watch_id=cycle.watch_id;
  IF watch.owner_id IS DISTINCT FROM NEW.owner_id OR watch.job_id IS DISTINCT FROM NEW.job_id
    OR watch.active_cycle_id IS DISTINCT FROM NEW.watch_cycle_id OR watch.lifecycle<>'open'
    OR cycle.state<>'running' OR cycle.deadline<=clock_timestamp() OR cycle.head_sha IS DISTINCT FROM watch.head_sha
    OR NEW.owner_operation_id IS NOT NULL OR NEW.state->>'kind'<>'active' THEN
    RAISE EXCEPTION 'watch cycle cannot acquire an execution' USING ERRCODE='55000';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_reads r JOIN birbcrew_ts.job_watch_read_claims claim ON claim.read_id=r.read_id
    WHERE r.watch_id=watch.watch_id AND r.purpose='repair_dispatch' AND r.state='applied' AND r.head_sha=cycle.head_sha
      AND r.completed_at>=clock_timestamp()-interval '60 seconds' AND claim.retired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'repair dispatch needs a fresh retired Root observation' USING ERRCODE='55000';
  END IF;
  IF birbcrew_ts.job_watch_registration(NEW.owner_id,NEW.job_id) IS DISTINCT FROM watch.registration OR NOT EXISTS(
    SELECT 1 FROM birbcrew_ts.coding_jobs j JOIN birbcrew_ts.model_readiness m ON m.profile_id=j.profile
      WHERE j.owner_id=NEW.owner_id AND j.job_id=NEW.job_id AND j.state->>'desired'='running' AND j.state->>'work'='implementing'
        AND j.state->'execution'->>'kind' NOT IN ('stopping','paused','interrupted','stopped','recovery_required')
        AND m.checked_at>=clock_timestamp()-interval '15 minutes' AND m.descriptor->>'readiness'='ready'
        AND EXISTS(SELECT 1 FROM birbcrew_ts.recovery_control WHERE singleton AND phase='active')
        AND NOT birbcrew_ts.job_has_holding_operation(j.job_id)
        AND NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_commands command WHERE command.job_id=j.job_id AND command.receipt->'outcome'->>'kind'='admitted')) THEN
    RAISE EXCEPTION 'automatic repair is held at execution admission' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_execution_guard BEFORE INSERT OR UPDATE ON birbcrew_ts.job_executions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_execution();

ALTER TABLE birbcrew_ts.job_watch_budget_reservations DROP CONSTRAINT job_watch_budget_reservations_kind_check;
ALTER TABLE birbcrew_ts.job_watch_budget_reservations ADD CONSTRAINT job_watch_budget_reservations_kind_check
  CHECK(kind IN ('model','model_payload','tool','push'));
ALTER TABLE birbcrew_ts.job_model_segments DROP CONSTRAINT job_model_segments_state_check;
ALTER TABLE birbcrew_ts.job_model_segments ADD CONSTRAINT job_model_segments_state_check CHECK(COALESCE(
  state->>'kind' IN ('reserved','started','completed','rejected','input_rejected','watch_rejected','summary_completed','summary_rejected','abandoned'),false));
