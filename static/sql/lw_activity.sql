-- Laser welding badge activities (shop-floor /lw).
-- One row per Start: operator badge + scanned lot + task. Finish stamps ended_at and
-- duration, after the existing LW screen's submit has written stock, lots and QA.
-- line_id is the pending draft row on laser_welding_line the task screen already uses;
-- two activities may share one draft (that screen allows one open row per part,
-- operator and day). A shared draft consumed by an earlier finish is recreated at finish.

CREATE TABLE IF NOT EXISTS lw_activity (
  activity_id        INT AUTO_INCREMENT PRIMARY KEY,
  operator_id        INT NOT NULL,
  task               VARCHAR(32) NOT NULL,          -- inspection | qa_disposition | packing | sub_assembly | sa_inspection | sa_rework | laser_welding | lw_cleaning | lw_inspection | lw_rework
  scan_code          VARCHAR(160) NOT NULL DEFAULT '',
  lot_no             VARCHAR(100) NOT NULL,
  qd_id              INT NULL,                      -- set when the scan was a /return/<QD_ID> QR
  part_number        VARCHAR(100) NOT NULL,
  supplier_id        INT NULL,                      -- inspection: supplier pool chosen at start (0 = in-house)
  target_lot_id      INT NULL,                      -- qa_disposition / packing / SA-LW lot tasks: laser_welding_lot.lot_id
  machine_id         INT NULL,
  bom_id             VARCHAR(36) NULL,              -- Sub-Assembly / Laser Welding / SA-LW lot tasks
  sub_assembly_part_no VARCHAR(100) NULL,           -- Sub-Assembly / SA Inspection / SA Re-Work
  line_id            INT NULL,                      -- laser_welding_line draft row
  draft_created      TINYINT(1) NOT NULL DEFAULT 0, -- 1 = this activity created the draft (cancel may remove it)
  work_date          DATE NOT NULL,
  status             ENUM('open','done','cancelled') NOT NULL DEFAULT 'open',
  started_at         DATETIME NOT NULL,
  ended_at           DATETIME NULL,
  duration_minutes   INT NULL,
  result_ref         VARCHAR(100) NULL,             -- lot / PCK lot the submit returned
  created_by         INT NULL,
  finished_by        INT NULL,
  finish_state       VARCHAR(16) NULL,              -- posting | welded | inspecting | posted: how far Finish got, so a retry never posts twice
  finish_payload     MEDIUMTEXT NULL,               -- result saved with finish_state, used to complete an interrupted Finish
  created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_lwa_operator_open (operator_id, status, started_at),
  INDEX idx_lwa_lot (lot_no),
  INDEX idx_lwa_line (line_id),
  INDEX idx_lwa_work_date (work_date)
);

-- Bins scanned at Finish for Sub-Assembly / Laser Welding / Re-Work (and the Start bin).
-- Remaining qty on a bin is its label qty less what finished tasks took out of it.
CREATE TABLE IF NOT EXISTS lw_activity_consume (
  consume_id         INT AUTO_INCREMENT PRIMARY KEY,
  activity_id        INT NOT NULL,
  scan_code          VARCHAR(160) NOT NULL DEFAULT '',
  lot_id             INT NULL,
  part_number        VARCHAR(100) NOT NULL DEFAULT '',
  consumed_qty       INT NOT NULL DEFAULT 0,
  created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_lwac_activity (activity_id),
  INDEX idx_lwac_scan (scan_code),
  INDEX idx_lwac_lot (lot_id)
);
