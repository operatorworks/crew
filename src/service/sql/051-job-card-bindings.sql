ALTER TABLE birbcrew_ts.job_cards
  ADD COLUMN episode_id uuid,
  ADD COLUMN native_call_id text,
  ADD CONSTRAINT card_body_identity CHECK (COALESCE(body->>'cardId'=card_id::text AND body->>'version'=version::text,false)),
  ADD CONSTRAINT paired_native_card_binding CHECK ((episode_id IS NULL)=(native_call_id IS NULL)),
  ADD CONSTRAINT native_card_identity CHECK (native_call_id IS NULL OR
    (octet_length(native_call_id) BETWEEN 1 AND 256 AND
      COALESCE(body->>'nativeCallId'=native_call_id AND body->>'kind' IN ('question','approval'),false))),
  ADD FOREIGN KEY(owner_id,job_id,episode_id) REFERENCES birbcrew_ts.job_episodes(owner_id,job_id,episode_id);
CREATE UNIQUE INDEX one_card_per_native_call ON birbcrew_ts.job_cards(job_id,episode_id,native_call_id)
  WHERE native_call_id IS NOT NULL;
