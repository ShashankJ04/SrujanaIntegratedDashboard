-- Bin-card post sync writes here; produced_qty stays manual DPR entry.
ALTER TABLE dpr_daily_review
  ADD COLUMN production_entry_qty DECIMAL(18, 4) NULL AFTER produced_qty;
