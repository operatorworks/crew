CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_operation_catalog
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE INDEX job_command_source_event ON birbcrew_ts.job_events(owner_id,job_id,(event->'payload'->>'commandId'),sequence)
  WHERE event->'payload'->>'commandId' IS NOT NULL;
CREATE INDEX job_answer_closure_event ON birbcrew_ts.job_events(owner_id,job_id,(event->'payload'->>'cardId'),(event->'payload'->>'version'),sequence)
  WHERE event->'payload'->>'kind'='card_closed' AND event->'payload'->>'resolution'='answered';
