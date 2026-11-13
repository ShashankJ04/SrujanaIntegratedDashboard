-- DPR production shifts.
-- Applied at startup by ensure_dpr_shift_code() / ensure_dpr_bin_cards_table().
-- Legacy rows are 1st shift. Night shift (22:00–06:00) is stored on the shift start date.

ALTER TABLE dpr_daily_review
  ADD COLUMN shift_code CHAR(1) NOT NULL DEFAULT '1' AFTER part_no;

UPDATE dpr_daily_review SET shift_code = '1' WHERE shift_code IS NULL OR shift_code = '';

-- Replace the old (review_date, machine_id, part_no) unique key if present, then:
ALTER TABLE dpr_daily_review
  ADD UNIQUE KEY uq_dpr_date_machine_part_shift (review_date, machine_id, part_no, shift_code);

ALTER TABLE dpr_bin_cards
  ADD COLUMN shift_code CHAR(1) NOT NULL DEFAULT '1' AFTER part_no;

UPDATE dpr_bin_cards SET shift_code = '1' WHERE shift_code IS NULL OR shift_code = '';
