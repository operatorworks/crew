-- The URL is a display projection; numeric registration remains journal-derived.
CREATE FUNCTION birbcrew_ts.check_job_published_pull_request() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,birbcrew_ts,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.state->>'pullRequest' IS NOT NULL THEN RAISE EXCEPTION 'PR display requires confirmed publication' USING ERRCODE='23514'; END IF;
  ELSIF NEW.state->>'pullRequest' IS DISTINCT FROM OLD.state->>'pullRequest' THEN
    IF NEW.state->>'pullRequest' IS NULL AND NEW.state->>'repository' IS DISTINCT FROM OLD.state->>'repository' AND EXISTS(
      SELECT 1 FROM birbcrew_ts.job_repository_bindings binding WHERE binding.owner_id=NEW.owner_id AND binding.job_id=NEW.job_id
        AND binding.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id)
        AND NEW.state->>'repository'=(binding.record->'repository'->>'owner')||'/'||(binding.record->'repository'->>'name')) THEN RETURN NEW; END IF;
    IF NOT COALESCE(EXISTS(SELECT 1 FROM birbcrew_ts.job_operations operation JOIN birbcrew_ts.job_repository_bindings binding
      ON binding.owner_id=operation.owner_id AND binding.job_id=operation.job_id AND binding.revision::text=operation.prepared_json::jsonb->>'bindingRevision'
      WHERE operation.owner_id=NEW.owner_id AND operation.job_id=NEW.job_id AND operation.kind='create_draft_pr'
        AND NEW.state->>'pullRequest'=birbcrew_ts.job_confirmed_publication_draft_facts(operation)->'pull'->>'html_url'
        AND binding.revision=(SELECT max(revision) FROM birbcrew_ts.job_repository_bindings WHERE owner_id=NEW.owner_id AND job_id=NEW.job_id)),false) THEN
      RAISE EXCEPTION 'PR display requires confirmed publication in the current binding' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER job_published_pull_request BEFORE INSERT OR UPDATE ON birbcrew_ts.coding_jobs
  FOR EACH ROW EXECUTE FUNCTION birbcrew_ts.check_job_published_pull_request();
