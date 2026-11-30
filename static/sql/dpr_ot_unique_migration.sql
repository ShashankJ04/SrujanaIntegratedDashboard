-- DPR line uniqueness includes overtime flag (regular vs OT are separate rows).
-- Run once, after dpr_machine_status_ot_migration.sql.
-- Drop the legacy key first if it exists:
--   ALTER TABLE dpr_daily_review DROP INDEX uq_dpr_date_machine_part_shift;
-- Legacy: uq_dpr_date_machine_part_shift (review_date, machine_id, part_no, shift_code)

ALTER TABLE dpr_daily_review
  ADD UNIQUE KEY uq_dpr_date_machine_part_shift_ot (
    review_date, machine_id, part_no, shift_code, ot_flag
  );