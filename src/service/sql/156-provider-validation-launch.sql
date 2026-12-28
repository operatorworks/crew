-- A validation launch has no member yet. Replacement and deletion remove
-- the model and cascade to every unused authorization for the old binding.
CREATE TABLE birbcrew_ts.provider_validation_launches (
    profile text PRIMARY KEY REFERENCES birbcrew_ts.provider_models(profile) ON DELETE CASCADE,
    launch_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
    revision integer NOT NULL,
    policy_digest text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '15 seconds')
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_validation_launches FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

ALTER TABLE birbcrew_ts.provider_models
    ADD COLUMN validated_at timestamptz,
    ADD COLUMN validation_after timestamptz NOT NULL DEFAULT clock_timestamp();

CREATE TABLE birbcrew_ts.provider_turn_launches (
    conversation_id uuid NOT NULL,
    request_id uuid NOT NULL,
    token uuid NOT NULL,
    profile text NOT NULL,
    poller_id uuid NOT NULL,
    revision integer NOT NULL,
    launch_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '30 seconds'),
    consumed boolean NOT NULL DEFAULT false,
    purpose text NOT NULL DEFAULT 'turn' CHECK (purpose IN ('turn','recovery')),
    PRIMARY KEY (conversation_id,request_id,token,purpose),
    FOREIGN KEY (conversation_id,request_id,token) REFERENCES birbcrew_ts.native_launches
);
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_turn_launches FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

ALTER TABLE birbcrew_ts.provider_models ADD COLUMN poller_id uuid;
