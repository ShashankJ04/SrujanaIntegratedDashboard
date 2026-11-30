-- Link bin cards to the DPR line they came from. Run once.
-- Skip if review_id already exists (also included in dpr_bin_cards.sql).

ALTER TABLE dpr_bin_cards
  ADD COLUMN review_id INT NULL AFTER rd_id;

UPDATE dpr_bin_cards b
INNER JOIN dpr_daily_review r
  ON r.review_date = b.production_date
 AND r.machine_id = b.machine_id
 AND r.part_no = b.part_no
 AND r.shift_code = b.shift_code
 AND r.ot_flag = COALESCE(NULLIF(b.ot_flag, ''), 'N')
SET b.review_id = r.id
WHERE b.review_id IS NULL;

ALTER TABLE dpr_bin_cards
  ADD KEY idx_dpr_bin_review (review_id);
