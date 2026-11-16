-- DPR floor/bottleneck snapshot per shift.
-- Applied at startup by ensure_dpr_snapshot_shift().
-- Legacy day-level rows are assigned to Gen (G).

ALTER TABLE dpr_daily_snapshot
  ADD COLUMN shift_code CHAR(1) NULL AFTER review_date;

UPDATE dpr_daily_snapshot
  SET shift_code = 'G'
  WHERE shift_code IS NULL OR shift_code = '';

ALTER TABLE dpr_daily_snapshot
  MODIFY shift_code CHAR(1) NOT NULL DEFAULT 'G';

-- If primary key is review_date alone, replace with composite:
-- ALTER TABLE dpr_daily_snapshot DROP PRIMARY KEY, ADD PRIMARY KEY (review_date, shift_code);
-- Else drop unique(review_date) and:
ALTER TABLE dpr_daily_snapshot
  ADD UNIQUE KEY uq_dpr_snapshot_date_shift (review_date, shift_code);
