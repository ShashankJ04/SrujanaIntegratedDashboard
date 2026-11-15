-- Machine status + overtime on each DPR line.
ALTER TABLE dpr_daily_review
  ADD COLUMN machine_status VARCHAR(32) NULL AFTER remarks,
  ADD COLUMN ot_flag CHAR(1) NOT NULL DEFAULT 'N' AFTER machine_status,
  ADD COLUMN ot_from TIME NULL AFTER ot_flag,
  ADD COLUMN ot_to TIME NULL AFTER ot_from;
