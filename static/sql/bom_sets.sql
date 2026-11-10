-- BOM Sets (RM Calculator): one customer, auto-named set, BOM or child-part lines.
-- Matches backend/bom_sets.py ensure_bom_set_tables() final schema.
-- Safe to re-run (CREATE IF NOT EXISTS). Skip ALTER lines that already applied.

CREATE TABLE IF NOT EXISTS bom_set (
    set_id INT NOT NULL AUTO_INCREMENT,
    cust_id INT NULL,
    name VARCHAR(128) NOT NULL,
    sort_order INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    PRIMARY KEY (set_id),
    UNIQUE KEY uq_bom_set_cust_name (cust_id, name),
    INDEX idx_bom_set_sort (cust_id, sort_order, name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bom_set_line (
    line_id INT NOT NULL AUTO_INCREMENT,
    set_id INT NOT NULL,
    line_type VARCHAR(8) NOT NULL DEFAULT 'BOM',
    bom_id VARCHAR(64) NULL,
    part_no VARCHAR(128) NULL,
    qty_per_set DECIMAL(18, 6) NOT NULL,
    sort_order INT NOT NULL DEFAULT 0,
    PRIMARY KEY (line_id),
    UNIQUE KEY uq_bom_set_line_bom (set_id, bom_id),
    INDEX idx_bom_set_line_set (set_id),
    CONSTRAINT fk_bom_set_line_set
        FOREIGN KEY (set_id) REFERENCES bom_set (set_id)
        ON DELETE CASCADE
) ENGINE=InnoDB;

-- Legacy upgrades (from early customer_label / BOM-only shape). Skip if not needed.
-- ALTER TABLE bom_set ADD COLUMN cust_id INT NULL AFTER set_id;
-- ALTER TABLE bom_set_line ADD COLUMN line_type VARCHAR(8) NOT NULL DEFAULT 'BOM' AFTER set_id;
-- ALTER TABLE bom_set_line ADD COLUMN part_no VARCHAR(128) NULL AFTER bom_id;
-- ALTER TABLE bom_set_line MODIFY bom_id VARCHAR(64) NULL;
