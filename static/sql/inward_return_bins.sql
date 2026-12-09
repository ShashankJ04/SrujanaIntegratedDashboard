-- Per-receipt bin count for supplier return / QA QR print copies.
-- Run once (also auto-created by inward_dc._ensure_return_bins_table).

CREATE TABLE IF NOT EXISTS inward_return_bins (
    qd_id INT NOT NULL,
    bins_count INT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (qd_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
