-- LW part-inspection supplier bifurcation tag on ERP comp_transaction.
-- Run against the ERP database before deploying code that writes/reads ct_lot_supplier_id.
-- Do not use CT_SUPPID for this purpose (it is used elsewhere in ERP).

ALTER TABLE comp_transaction
    ADD COLUMN ct_lot_supplier_id INT NOT NULL DEFAULT 0
        COMMENT 'LW part-inspection supplier bifurcation tag; do not use CT_SUPPID';
