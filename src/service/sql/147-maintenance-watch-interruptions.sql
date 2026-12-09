ALTER TABLE birbcrew_ts.job_watch_reads ADD COLUMN maintenance_hold_id uuid
  REFERENCES birbcrew_ts.installation_maintenance_identities(hold_id);
ALTER TABLE birbcrew_ts.job_watch_reads ADD CONSTRAINT maintenance_watch_discarded
  CHECK(maintenance_hold_id IS NULL OR state='discarded');

CREATE FUNCTION birbcrew_ts.require_maintenance_watch_interruption() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.maintenance_hold_id IS NOT NULL THEN
    IF NEW.maintenance_hold_id IS DISTINCT FROM OLD.maintenance_hold_id OR NEW.state<>'discarded' THEN
      RAISE EXCEPTION 'Maintenance watch attribution is immutable' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.maintenance_hold_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP<>'UPDATE' OR OLD.state<>'reserved' OR NEW.state<>'discarded'
    OR EXISTS(SELECT 1 FROM birbcrew_ts.job_watch_read_claims WHERE read_id=NEW.read_id) THEN
    RAISE EXCEPTION 'Maintenance can only interrupt an unclaimed reservation' USING ERRCODE='55000';
  END IF;
  PERFORM 1 FROM birbcrew_ts.installation_maintenance WHERE singleton AND phase='held' AND hold_id=NEW.maintenance_hold_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Maintenance watch hold does not match' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER maintenance_watch_interruption BEFORE INSERT OR UPDATE ON birbcrew_ts.job_watch_reads
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.require_maintenance_watch_interruption();
