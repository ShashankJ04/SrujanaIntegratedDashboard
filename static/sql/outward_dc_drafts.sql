-- Shop-floor Outward DC drafts (never written to ERP until Create DC).

CREATE TABLE IF NOT EXISTS outward_dc_drafts (
    id INT NOT NULL AUTO_INCREMENT,
    user_id INT NOT NULL DEFAULT 0,
    dc_date DATE NOT NULL,
    plant_id INT NOT NULL,
    supplier_id INT NOT NULL,
    deliver_plant_id INT NOT NULL,
    lines_json MEDIUMTEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    KEY idx_out_draft_date (dc_date, id),
    KEY idx_out_draft_user (user_id, dc_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
