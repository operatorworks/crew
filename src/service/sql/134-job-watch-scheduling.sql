ALTER TABLE birbcrew_ts.job_watch_reads ADD COLUMN retirement_digest text
  CHECK(retirement_digest IS NULL OR (retirement_digest ~ '^[a-f0-9]{64}$' AND state<>'reserved'));
CREATE INDEX job_watch_read_retirement_pending ON birbcrew_ts.job_watch_reads(watch_id,sequence)
  WHERE state<>'reserved' AND retirement_digest IS NULL;

CREATE FUNCTION birbcrew_ts.guard_watch_read_retirement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.retirement_digest IS NOT NULL AND NEW.retirement_digest IS DISTINCT FROM OLD.retirement_digest THEN
    RAISE EXCEPTION 'watch physical retirement is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER watch_read_retirement_guard BEFORE UPDATE ON birbcrew_ts.job_watch_reads
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.guard_watch_read_retirement();

CREATE FUNCTION birbcrew_ts.wake_job_watches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH changed AS (
    UPDATE birbcrew_ts.job_watches SET revision=revision+1
      WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id RETURNING owner_id,job_id,watch_id,revision
  ) INSERT INTO birbcrew_ts.job_watch_wakeups(owner_id,job_id,watch_id,revision)
      SELECT owner_id,job_id,watch_id,revision FROM changed
      ON CONFLICT(watch_id) DO UPDATE SET revision=excluded.revision;
  RETURN NEW;
END $$;
CREATE TRIGGER job_wake_watch AFTER INSERT OR UPDATE ON birbcrew_ts.job_wakeups
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.wake_job_watches();
