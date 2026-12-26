DROP TRIGGER erase_spark_owner ON birbcrew_ts.devices;
DROP FUNCTION birbcrew_ts.erase_spark_owner();
DROP TABLE birbcrew_ts.spark_pins;
DROP TABLE birbcrew_ts.spark_turns;
DROP TABLE birbcrew_ts.spark_chats;
DROP TABLE birbcrew_ts.spark_operations;
DROP TABLE birbcrew_ts.spark_inputs;
DROP TABLE birbcrew_ts.spark_profiles;
DELETE FROM birbcrew_ts.model_readiness WHERE provider='spark-local';

CREATE TABLE birbcrew_ts.image_sources (
    source_id text PRIMARY KEY CHECK (octet_length(source_id) BETWEEN 1 AND 128),
    shared boolean NOT NULL,
    owner_ids text[] NOT NULL,
    configured boolean NOT NULL,
    CHECK (NOT shared OR cardinality(owner_ids)=0)
);

-- The installation uses UTF-8, and the wire digest always hashes UTF-8.
CREATE FUNCTION birbcrew_ts.image_profile(text,text,text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT 'image-' || encode(sha256(convert_to($1 || chr(31) || $2 || chr(31) || $3, 'UTF8')), 'hex')
$$;
CREATE TABLE birbcrew_ts.image_models (
    source_id text NOT NULL REFERENCES birbcrew_ts.image_sources,
    backend_id text NOT NULL CHECK (octet_length(backend_id) BETWEEN 1 AND 128),
    model_id text NOT NULL CHECK (octet_length(model_id) BETWEEN 1 AND 128),
    profile text GENERATED ALWAYS AS (birbcrew_ts.image_profile(source_id,backend_id,model_id)) STORED,
    label text NOT NULL CHECK (octet_length(label) BETWEEN 1 AND 256),
    state text NOT NULL CHECK (state IN ('preparing','ready','unavailable','offline')),
    reason text,
    actions jsonb NOT NULL,
    revision text NOT NULL,
    seen_at timestamptz,
    CHECK (source_id !~ '[[:cntrl:]]' AND backend_id !~ '[[:cntrl:]]' AND model_id !~ '[[:cntrl:]]'),
    PRIMARY KEY(source_id,backend_id,model_id),
    UNIQUE(profile)
);

ALTER TABLE birbcrew_ts.members DROP CONSTRAINT members_engine_check,
    ADD CHECK (engine IN ('pi','claude','codex','cursor','opencode','image'));

CREATE FUNCTION birbcrew_ts.check_image_member() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM birbcrew_ts.image_models WHERE profile=NEW.profile) THEN
        RAISE foreign_key_violation USING MESSAGE='Unknown image member profile';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER check_image_member BEFORE INSERT ON birbcrew_ts.members
    FOR EACH ROW WHEN (NEW.engine='image') EXECUTE FUNCTION birbcrew_ts.check_image_member();

CREATE FUNCTION birbcrew_ts.reject_image_conversation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT FROM birbcrew_ts.members WHERE member_id=NEW.member_id AND engine='image') THEN
        RAISE check_violation USING MESSAGE='Image members cannot open conversations';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER reject_image_conversation BEFORE INSERT ON birbcrew_ts.conversations
    FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.reject_image_conversation();

CREATE TABLE birbcrew_ts.image_inputs (
    owner_id text NOT NULL, upload_key uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
    media text NOT NULL, original_hash text, digest text, content bytea,
    reserved integer NOT NULL DEFAULT 8388608 CHECK(reserved BETWEEN 0 AND 8388608),
    expires_at timestamptz NOT NULL DEFAULT now()+interval '1 minute',
    PRIMARY KEY(owner_id,upload_key), UNIQUE(owner_id,id),
    CHECK(content IS NULL OR octet_length(content)=reserved)
);
CREATE TABLE birbcrew_ts.image_operations (
    owner_id text NOT NULL,
    member_id uuid NOT NULL,
    request_id uuid NOT NULL,
    execution_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    submitted_digest text NOT NULL,
    execution_digest text,
    source_id text NOT NULL,
    backend_id text NOT NULL,
    model_id text NOT NULL,
    revision text NOT NULL,
    action text NOT NULL CHECK(action IN ('generate','edit')),
    prompt text,
    settings jsonb NOT NULL,
    lease uuid,
    lease_until timestamptz,
    send_intent timestamptz,
    installation uuid,
    generation bigint CHECK(generation>0),
    cancel_requested boolean NOT NULL DEFAULT false,
    state text NOT NULL CHECK(state IN ('waiting','running','cancel_requested','succeeded','failed','cancelled','indeterminate')),
    created_at timestamptz NOT NULL DEFAULT now(),
    deadline timestamptz NOT NULL DEFAULT now()+interval '30 minutes',
    finished_at timestamptz,
    evidence text,
    reserved integer NOT NULL DEFAULT 8388608 CHECK(reserved BETWEEN 0 AND 8388608),
    ack_pending boolean NOT NULL DEFAULT false,
    digest text, content bytea CHECK(octet_length(content) BETWEEN 1 AND 8388608),
    PRIMARY KEY(owner_id, request_id),
    FOREIGN KEY(owner_id, member_id) REFERENCES birbcrew_ts.members(owner_id, member_id),
    FOREIGN KEY(source_id,backend_id,model_id) REFERENCES birbcrew_ts.image_models,
    CHECK((state IN ('waiting','running','cancel_requested'))=(finished_at IS NULL)),
    CHECK(finished_at IS NULL OR reserved=0),
    CHECK(content IS NULL OR (state='succeeded' AND digest IS NOT NULL)),
    CHECK(send_intent IS NULL OR (installation IS NOT NULL AND generation IS NOT NULL AND execution_digest IS NOT NULL))
);
CREATE UNIQUE INDEX image_unfinished_member ON birbcrew_ts.image_operations(member_id) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX image_claimed_source ON birbcrew_ts.image_operations(source_id)
    WHERE finished_at IS NULL AND (lease IS NOT NULL OR send_intent IS NOT NULL);
CREATE INDEX image_member_history ON birbcrew_ts.image_operations(owner_id, member_id, created_at DESC, request_id);
CREATE TABLE birbcrew_ts.image_pins (
    owner_id text NOT NULL, request_id uuid NOT NULL, position integer NOT NULL CHECK(position BETWEEN 0 AND 9),
    input_id uuid NOT NULL,
    PRIMARY KEY(owner_id,request_id,position),
    FOREIGN KEY(owner_id,request_id) REFERENCES birbcrew_ts.image_operations ON DELETE CASCADE,
    FOREIGN KEY(owner_id,input_id) REFERENCES birbcrew_ts.image_inputs(owner_id,id)
);
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['image_sources','image_models','image_inputs','image_operations','image_pins'] LOOP
        EXECUTE format('CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.%I
            FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation()',t);
    END LOOP;
    FOREACH t IN ARRAY ARRAY['image_inputs','image_operations','image_pins'] LOOP
        EXECUTE format('CREATE TRIGGER maintenance_barrier BEFORE INSERT ON birbcrew_ts.%I
            FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_maintenance_admission()',t);
    END LOOP;
END $$;
CREATE FUNCTION birbcrew_ts.erase_image_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('image-capacity',0));
    PERFORM pg_advisory_xact_lock(hashtextextended('image-owner:'||OLD.owner_id,0));
    IF NOT EXISTS (SELECT FROM birbcrew_ts.devices WHERE owner_id=OLD.owner_id) THEN
        DELETE FROM birbcrew_ts.image_operations WHERE owner_id=OLD.owner_id;
        DELETE FROM birbcrew_ts.image_inputs WHERE owner_id=OLD.owner_id;
    END IF;
    RETURN OLD;
END $$;
CREATE TRIGGER erase_image_owner AFTER DELETE ON birbcrew_ts.devices FOR EACH ROW
    EXECUTE FUNCTION birbcrew_ts.erase_image_owner();
