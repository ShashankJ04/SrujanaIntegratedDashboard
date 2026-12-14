-- DPR bin cards (weighing / SF posting queue). Run once.
-- Canonical DDL, including columns added by later ALTER scripts.

CREATE TABLE IF NOT EXISTS dpr_bin_cards (
    id INT NOT NULL AUTO_INCREMENT,
    qr_token VARCHAR(64) NULL,
    production_date DATE NOT NULL,
    machine_id VARCHAR(32) NOT NULL,
    op_id INT NOT NULL,
    part_no VARCHAR(64) NOT NULL,
    shift_code CHAR(1) NOT NULL DEFAULT '1',
    ot_flag CHAR(1) NOT NULL DEFAULT 'N',
    ot_from TIME NULL,
    ot_to TIME NULL,
    ecs_id INT NOT NULL DEFAULT 8,
    comp_id INT NOT NULL DEFAULT 0,
    bins_count INT NULL,
    machine_qty DECIMAL(18, 4) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    produced_qty DECIMAL(18, 4) NULL,
    weight_kg DECIMAL(18, 4) NULL,
    sf_reject_nos DECIMAL(18, 4) NULL,
    sf_reject_kg DECIMAL(18, 4) NULL,
    wastage_nos DECIMAL(18, 4) NULL,
    wastage_kg DECIMAL(18, 4) NULL,
    scrap_qty DECIMAL(18, 4) NULL,
    heat_no VARCHAR(64) NULL,
    rd_id INT NULL,
    review_id INT NULL,
    tool_id INT NULL,
    pd_id INT NULL,
    lot_no VARCHAR(64) NULL,
    -- N = not via weighing; A = Accept on weigh post; R = Disposition on weigh post
    qa_via_weigh CHAR(1) NOT NULL DEFAULT 'N',
    created_by INT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    posted_by INT NULL,
    posted_at DATETIME NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uq_dpr_bin_qr (qr_token),
    KEY idx_dpr_bin_machine_date (machine_id, production_date, status),
    KEY idx_dpr_bin_status (status, production_date),
    KEY idx_dpr_bin_review (review_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS dpr_bin_card_reasons (
    id INT NOT NULL AUTO_INCREMENT,
    card_id INT NOT NULL,
    rejection_type_id INT NOT NULL,
    quantity DECIMAL(18, 4) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_dpr_bin_reason_card (card_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
