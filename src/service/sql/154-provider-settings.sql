CREATE TABLE birbcrew_ts.provider_settings (
    owner_id text NOT NULL CHECK (octet_length(owner_id) BETWEEN 1 AND 256),
    provider text NOT NULL CHECK (provider IN ('openai','anthropic','opencode-go','cursor','opencode')),
    revision integer NOT NULL CHECK (revision > 0),
    slot_id uuid,
    PRIMARY KEY (owner_id, provider),
    UNIQUE (owner_id, provider, revision, slot_id)
);

CREATE TABLE birbcrew_ts.provider_secrets (
    owner_id text NOT NULL,
    provider text NOT NULL,
    revision integer NOT NULL,
    slot_id uuid NOT NULL,
    wrapping_version integer NOT NULL CHECK (wrapping_version > 0),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 98304),
    tag bytea NOT NULL CHECK (octet_length(tag) = 16),
    PRIMARY KEY (owner_id, provider),
    FOREIGN KEY (owner_id, provider, revision, slot_id)
        REFERENCES birbcrew_ts.provider_settings(owner_id, provider, revision, slot_id)
);

CREATE TABLE birbcrew_ts.provider_models (
    owner_id text NOT NULL,
    provider text NOT NULL,
    revision integer NOT NULL,
    slot_id uuid NOT NULL,
    template_id text NOT NULL,
    model text NOT NULL,
    policy_digest text NOT NULL CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
    engine text NOT NULL CHECK (engine IN ('codex','claude','pi','cursor','opencode')),
    profile text NOT NULL UNIQUE CHECK (profile ~ '^managed-[0-9a-f]{64}$'),
    status text NOT NULL CHECK (status IN ('stored','checking','ready','invalid_credential','unsupported_runtime','unavailable')),
    lease_until timestamptz,
    probe_consented_at timestamptz,
    probe_consumed_at timestamptz CHECK (probe_consumed_at IS NULL OR probe_consented_at IS NOT NULL),
    PRIMARY KEY (owner_id, provider, template_id),
    FOREIGN KEY (owner_id, provider, revision, slot_id)
        REFERENCES birbcrew_ts.provider_settings(owner_id, provider, revision, slot_id)
);

CREATE TABLE birbcrew_ts.provider_consumed_operations (
    owner_id text NOT NULL,
    operation_id uuid NOT NULL,
    PRIMARY KEY (owner_id, operation_id)
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_consumed_operations FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TABLE birbcrew_ts.provider_operations (
    owner_id text NOT NULL,
    operation_id uuid NOT NULL,
    provider text NOT NULL,
    revision integer NOT NULL,
    status text NOT NULL CHECK (status IN ('stored','disconnected','checking','revision_conflict')),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '7 days'),
    PRIMARY KEY (owner_id, operation_id)
);

REVOKE ALL ON birbcrew_ts.provider_secrets FROM PUBLIC;

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_settings FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_models FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_secrets FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_operations FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();
