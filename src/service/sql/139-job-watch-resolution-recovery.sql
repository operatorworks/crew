DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['job_watch_resolution_requests','job_watch_resolution_sources'] LOOP
    EXECUTE format('CREATE TRIGGER recovery_write_barrier BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.%I FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.require_active_installation()',name);
  END LOOP;
END $$;
