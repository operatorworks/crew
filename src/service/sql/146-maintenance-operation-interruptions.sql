-- Attribute undispatched proposals to the system hold, not an owner command.
CREATE TABLE birbcrew_ts.maintenance_operation_interruptions (
  operation_id uuid PRIMARY KEY REFERENCES birbcrew_ts.job_operations(operation_id),
  hold_id uuid NOT NULL REFERENCES birbcrew_ts.installation_maintenance_identities(hold_id),
  interrupted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.maintenance_operation_interruptions
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.require_maintenance_interruption() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  PERFORM 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=NEW.hold_id FOR SHARE;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations WHERE operation_id=NEW.operation_id
    AND (state->>'kind'='reserved' OR state->>'kind'='cancelled' AND state->>'reason'='installation_maintenance')) THEN
    RAISE EXCEPTION 'Maintenance interruption does not match held unstarted work' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER maintenance_interruption_admission BEFORE INSERT ON birbcrew_ts.maintenance_operation_interruptions
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_interruption();

CREATE FUNCTION birbcrew_ts.preserve_maintenance_interruption() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Maintenance interruption history is immutable' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER immutable_maintenance_interruption BEFORE UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.maintenance_operation_interruptions
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.preserve_maintenance_interruption();

CREATE FUNCTION birbcrew_ts.verify_maintenance_interruption_pair() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM birbcrew_ts.job_operations o JOIN birbcrew_ts.maintenance_operation_interruptions i USING(operation_id)
    WHERE o.operation_id=NEW.operation_id AND o.state->>'kind'='cancelled' AND o.state->>'reason'='installation_maintenance') THEN
    RAISE EXCEPTION 'Maintenance cancellation requires its retained hold attribution' USING ERRCODE='55000';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER maintenance_cancellation_attribution AFTER INSERT OR UPDATE ON birbcrew_ts.job_operations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.state->>'kind'='cancelled' AND NEW.state->>'reason'='installation_maintenance')
  EXECUTE FUNCTION birbcrew_ts.verify_maintenance_interruption_pair();
CREATE CONSTRAINT TRIGGER maintenance_interruption_cancellation AFTER INSERT ON birbcrew_ts.maintenance_operation_interruptions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.verify_maintenance_interruption_pair();
