-- Keep each bounded review receipt independent of the number of prior reviews.
CREATE TABLE birbcrew_ts.recovery_github_reviews (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  generation uuid NOT NULL REFERENCES birbcrew_ts.recovery_runs(generation),
  acceptance_key text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('inventory','resolution')),
  receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=8388608),
  CHECK(acceptance_key=receipt->>'acceptanceKey' AND receipt?'acceptanceKey')
);

INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,kind,receipt)
  SELECT generation,entry->>'acceptanceKey','inventory',entry FROM birbcrew_ts.recovery_runs
  CROSS JOIN LATERAL jsonb_array_elements(github_inventories) WITH ORDINALITY AS reviewed(entry,position)
  ORDER BY generation,position;
INSERT INTO birbcrew_ts.recovery_github_reviews(generation,acceptance_key,kind,receipt)
  SELECT generation,entry->>'acceptanceKey','resolution',entry FROM birbcrew_ts.recovery_runs
  CROSS JOIN LATERAL jsonb_array_elements(github_resolutions) WITH ORDINALITY AS reviewed(entry,position)
  ORDER BY generation,position;
CREATE INDEX recovery_github_reviews_latest
  ON birbcrew_ts.recovery_github_reviews(generation,acceptance_key,kind,revision DESC);

CREATE FUNCTION birbcrew_ts.protect_recovery_github_reviews() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote recovery review requires the operator session' USING ERRCODE='42501';
  END IF;
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'Remote recovery reviews are immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR control.accepted_restore_key IS DISTINCT FROM NEW.acceptance_key THEN
    RAISE EXCEPTION 'Remote recovery review requires its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE ON birbcrew_ts.recovery_github_reviews
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_reviews();
CREATE TRIGGER recovery_github_reviews_truncate BEFORE TRUNCATE ON birbcrew_ts.recovery_github_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_reviews();
