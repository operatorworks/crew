CREATE TABLE birbcrew_ts.provider_wrapping_policy (
    singleton boolean PRIMARY KEY CHECK (singleton),
    version integer NOT NULL CHECK (version > 0)
);

INSERT INTO birbcrew_ts.provider_wrapping_policy
SELECT true, coalesce(max(wrapping_version), 1) FROM birbcrew_ts.provider_secrets;

CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON birbcrew_ts.provider_wrapping_policy FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation();

CREATE FUNCTION birbcrew_ts.check_provider_wrapping_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM 1 FROM birbcrew_ts.provider_wrapping_policy
        WHERE singleton AND version = NEW.wrapping_version FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'provider wrapping version unavailable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER enforce_wrapping_version BEFORE INSERT OR UPDATE ON birbcrew_ts.provider_secrets
    FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_provider_wrapping_version();
