CREATE FUNCTION birbcrew_ts.protect_recovery_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.body->>'kind' IN ('linked_operation_scope','recovery_cleanup_attempts') AND (TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'immutable recovery artifact' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_recovery_artifact BEFORE UPDATE OR DELETE ON birbcrew_ts.job_artifacts
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.protect_recovery_artifact();
