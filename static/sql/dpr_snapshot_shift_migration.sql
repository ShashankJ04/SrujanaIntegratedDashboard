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

-- Tool downs: persist shift for Floor KPI (backfill Gen when unknown).
ALTER TABLE tool_breakdowns
  ADD COLUMN shift_code CHAR(1) NULL AFTER dpr_row_id;

UPDATE tool_breakdowns t
  INNER JOIN dpr_daily_review d ON d.id = t.dpr_row_id
  SET t.shift_code = d.shift_code
  WHERE (t.shift_code IS NULL OR t.shift_code = '')
    AND d.shift_code IS NOT NULL
    AND d.shift_code <> '';

UPDATE tool_breakdowns
  SET shift_code = 'G'
  WHERE shift_code IS NULL OR shift_code = '';
