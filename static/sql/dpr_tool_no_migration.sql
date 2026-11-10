-- Persist selected tool on each DPR line (survives tab switch / reload).
ALTER TABLE dpr_daily_review ADD COLUMN tool_no VARCHAR(64) NULL AFTER part_no;
