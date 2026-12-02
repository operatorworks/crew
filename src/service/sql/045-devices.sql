CREATE TABLE birbcrew_ts.devices (
  device_id uuid PRIMARY KEY,
  owner_id text NOT NULL CHECK (octet_length(owner_id) BETWEEN 1 AND 256),
  bearer_digest bytea NOT NULL CHECK (octet_length(bearer_digest)=32),
  name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 200),
  platform text NOT NULL CHECK (platform IN ('macos','ios','ipados')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE(owner_id,device_id)
);
CREATE INDEX devices_owner ON birbcrew_ts.devices(owner_id,device_id);
CREATE TABLE birbcrew_ts.device_pairings (
  invitation_digest bytea PRIMARY KEY CHECK (octet_length(invitation_digest)=32),
  owner_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  device_id uuid REFERENCES birbcrew_ts.devices,
  redemption_receipt jsonb,
  redemption_digest text CHECK (redemption_digest ~ '^[a-f0-9]{64}$'),
  CHECK ((consumed_at IS NULL) = (device_id IS NULL)),
  CHECK ((device_id IS NULL) = (redemption_digest IS NULL)),
  CHECK ((device_id IS NULL) = (redemption_receipt IS NULL))
);
CREATE INDEX device_pairings_owner ON birbcrew_ts.device_pairings(owner_id);
CREATE TABLE birbcrew_ts.pairing_rate_limits (
  bucket text PRIMARY KEY,
  starts_at timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0)
);

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.devices
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.device_pairings
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.pairing_rate_limits
    FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
