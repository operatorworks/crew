CREATE UNIQUE INDEX job_message_identity ON birbcrew_ts.job_events(job_id, (event->'payload'->>'messageId'))
  WHERE event->'payload'->>'kind'='message';
CREATE INDEX job_recent_messages ON birbcrew_ts.job_events(owner_id,job_id,sequence DESC)
  WHERE event->'payload'->>'kind'='message';
CREATE INDEX job_open_cards ON birbcrew_ts.job_cards(owner_id,job_id,card_id) WHERE closed_at IS NULL;
ALTER TABLE birbcrew_ts.job_events ADD CONSTRAINT job_event_identity CHECK (
  sequence BETWEEN 1 AND 9007199254740991 AND
  COALESCE(event->>'jobId'=job_id::text AND event->>'sequence'=sequence::text,false));
CREATE FUNCTION birbcrew_ts.protect_job_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'immutable job event' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_job_event BEFORE UPDATE OR DELETE ON birbcrew_ts.job_events
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_job_event();
