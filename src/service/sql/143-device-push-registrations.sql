CREATE TABLE birbcrew_ts.device_push_registrations (
  device_id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  generation bigint NOT NULL DEFAULT 1 CHECK(generation BETWEEN 1 AND 9007199254740991),
  token text CHECK(token ~ '^[a-f0-9]{64,200}$' AND length(token)%2=0),
  topic text NOT NULL CHECK(topic IN ('com.birbcrew.CrewMac','com.birbcrew.CrewIOS')),
  environment text NOT NULL CHECK(environment IN ('sandbox','production')),
  active boolean NOT NULL DEFAULT true,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at timestamptz,
  FOREIGN KEY(owner_id,device_id) REFERENCES birbcrew_ts.devices(owner_id,device_id),
  CHECK(active=(token IS NOT NULL)),
  CHECK(active=(disabled_at IS NULL))
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.device_push_registrations
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
