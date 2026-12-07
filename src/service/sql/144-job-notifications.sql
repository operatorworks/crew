-- Job transactions write only this device-independent outbox. Device fanout
-- happens after commit, preserving the gateway's device-before-job lock order.
CREATE TABLE birbcrew_ts.job_notifications (
  notification_id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE CHECK(sequence BETWEEN 1 AND 9007199254740991),
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  event_sequence bigint NOT NULL CHECK(event_sequence>0),
  kind text NOT NULL CHECK(kind IN ('question','approval','blocked','recovery_required','repair_budget','github_unavailable','pr_opened','terminal')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(job_id,event_sequence,kind),
  FOREIGN KEY(job_id,event_sequence) REFERENCES birbcrew_ts.job_events(job_id,sequence),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE INDEX job_notifications_owner ON birbcrew_ts.job_notifications(owner_id,sequence DESC);
CREATE TABLE birbcrew_ts.job_notification_reads (
  device_id uuid NOT NULL,
  owner_id text NOT NULL,
  job_id uuid NOT NULL,
  through bigint NOT NULL CHECK(through>=0),
  PRIMARY KEY(device_id,job_id),
  FOREIGN KEY(owner_id,device_id) REFERENCES birbcrew_ts.devices(owner_id,device_id),
  FOREIGN KEY(owner_id,job_id) REFERENCES birbcrew_ts.coding_jobs(owner_id,job_id)
);
CREATE TABLE birbcrew_ts.job_notification_deliveries (
  notification_id uuid NOT NULL REFERENCES birbcrew_ts.job_notifications(notification_id),
  device_id uuid NOT NULL REFERENCES birbcrew_ts.devices(device_id),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','delivered','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_id uuid,
  lease_until timestamptz,
  registration_generation bigint,
  token text,
  topic text CHECK(topic IN ('com.birbcrew.CrewMac','com.birbcrew.CrewIOS')),
  environment text CHECK(environment IN ('sandbox','production')),
  last_failure text CHECK(last_failure IN ('transport','throttled','server_error','invalid_registration','provider_rejected','malformed_response')),
  PRIMARY KEY(notification_id,device_id),
  CHECK((status='sending')=(lease_id IS NOT NULL)),
  CHECK((status='sending')=(lease_until IS NOT NULL)),
  CHECK((status='sending')=(token IS NOT NULL))
);
CREATE INDEX job_notification_delivery_due ON birbcrew_ts.job_notification_deliveries(due_at) WHERE status IN ('pending','sending');
CREATE TABLE birbcrew_ts.job_notification_attempts (
  attempt_id uuid PRIMARY KEY,
  notification_id uuid NOT NULL,
  device_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK(ordinal BETWEEN 1 AND 5),
  registration_generation bigint NOT NULL,
  token_digest text NOT NULL CHECK(token_digest ~ '^[a-f0-9]{64}$'),
  topic text NOT NULL CHECK(topic IN ('com.birbcrew.CrewMac','com.birbcrew.CrewIOS')),
  environment text NOT NULL CHECK(environment IN ('sandbox','production')),
  registered_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  outcome text CHECK(outcome IN ('delivered','retry','failed','cancelled')),
  UNIQUE(notification_id,device_id,ordinal),
  FOREIGN KEY(notification_id,device_id) REFERENCES birbcrew_ts.job_notification_deliveries(notification_id,device_id)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_notifications
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_notification_reads
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_notification_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_notification_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
