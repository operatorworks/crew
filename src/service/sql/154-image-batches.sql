-- Mandatory lineage columns require an empty, quiesced installation.
ALTER TABLE birbcrew_ts.image_operations
  ADD COLUMN batch_id uuid NOT NULL,
  ADD COLUMN slot integer NOT NULL CHECK (slot BETWEEN 0 AND 3),
  ADD COLUMN parent_batch uuid,
  ADD COLUMN selected_candidate uuid,
  ADD COLUMN recipe jsonb,
  ADD COLUMN thumbnail text,
  ADD COLUMN summary varchar(120),
  ADD UNIQUE(owner_id,batch_id,slot);
DROP INDEX birbcrew_ts.image_unfinished_member;
CREATE INDEX image_unfinished_member ON birbcrew_ts.image_operations(member_id) WHERE finished_at IS NULL;

ALTER TABLE birbcrew_ts.image_operations
  ADD COLUMN candidate_ids uuid[] NOT NULL CHECK (cardinality(candidate_ids)=4 AND candidate_ids[slot+1]=request_id),
  ADD COLUMN summary_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN summary_lease uuid,
  ADD COLUMN summary_until timestamptz,
  ADD COLUMN summary_revision text;

CREATE FUNCTION birbcrew_ts.clear_removed_image() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.thumbnail := NULL;
  NEW.summary := NULL;
  NEW.summary_lease := NULL;
  NEW.summary_revision := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER clear_removed_image BEFORE UPDATE OF content ON birbcrew_ts.image_operations
  FOR EACH ROW WHEN (NEW.content IS NULL) EXECUTE FUNCTION birbcrew_ts.clear_removed_image();
ALTER TABLE birbcrew_ts.image_operations ALTER COLUMN deadline SET DEFAULT now()+interval '8 hours';
