-- DPR line uniqueness includes overtime flag (regular vs OT are separate rows).
-- Applied at startup by ensure_dpr_row_unique_key() (after ot_flag column exists).
-- Legacy: uq_dpr_date_machine_part_shift (review_date, machine_id, part_no, shift_code)

ALTER TABLE dpr_daily_review
  ADD UNIQUE KEY uq_dpr_date_machine_part_shift_ot (
    review_date, machine_id, part_no, shift_code, ot_flag
  );