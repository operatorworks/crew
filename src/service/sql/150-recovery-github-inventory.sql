-- Operator recovery evidence stays outside the ordinary application write lane.
ALTER TABLE birbcrew_ts.recovery_runs ADD COLUMN github_inventories jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK(jsonb_typeof(github_inventories)='array' AND octet_length(github_inventories::text)<=8388608);

CREATE FUNCTION birbcrew_ts.protect_recovery_github_inventory() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
DECLARE control birbcrew_ts.recovery_control;
BEGIN
  IF TG_OP='UPDATE' AND NEW.github_inventories=OLD.github_inventories THEN RETURN NEW; END IF;
  IF TG_OP='INSERT' AND NEW.github_inventories='[]'::jsonb THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND rolsuper) THEN
    RAISE EXCEPTION 'Remote recovery inventory requires the operator session' USING ERRCODE='42501';
  END IF;
  SELECT * INTO STRICT control FROM birbcrew_ts.recovery_control WHERE singleton FOR UPDATE;
  IF TG_OP<>'UPDATE' OR control.phase<>'restored' OR control.generation IS DISTINCT FROM NEW.generation
    OR jsonb_array_length(NEW.github_inventories)<>jsonb_array_length(OLD.github_inventories)+1
    OR NEW.github_inventories-(jsonb_array_length(NEW.github_inventories)-1)<>OLD.github_inventories
    OR NEW.github_inventories->-1->>'acceptanceKey' IS DISTINCT FROM control.accepted_restore_key THEN
    RAISE EXCEPTION 'Remote recovery inventory requires an append on its held target' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recovery_github_inventory BEFORE INSERT OR UPDATE ON birbcrew_ts.recovery_runs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_github_inventory();
