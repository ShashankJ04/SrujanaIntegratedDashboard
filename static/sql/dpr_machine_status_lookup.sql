-- Configurable DPR machine status picklist (edit rows here; app reads active codes).
CREATE TABLE IF NOT EXISTS dpr_machine_status (
  status_code INT NOT NULL,
  status_label VARCHAR(32) NOT NULL,
  is_active CHAR(1) NOT NULL DEFAULT 'Y',
  PRIMARY KEY (status_code)
);

INSERT IGNORE INTO dpr_machine_status (status_label, status_code, is_active) VALUES
  ('Running', 1, 'Y'),
  ('Machinedown', 2, 'Y'),
  ('Changeover', 3, 'Y');
