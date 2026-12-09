-- A complete decision can retain up to 500,000 UUIDs in a single review receipt.
ALTER TABLE birbcrew_ts.recovery_github_reviews
  DROP CONSTRAINT recovery_github_reviews_receipt_check,
  ADD CONSTRAINT recovery_github_reviews_receipt_size CHECK(
    jsonb_typeof(receipt)='object'
    AND octet_length(receipt::text)<=CASE kind WHEN 'resolution' THEN 20971520 ELSE 8388608 END
  );
