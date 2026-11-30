-- Shift + overtime fields on ERP production entry (weighing post writes these).
-- Run against the ERP database before deploying the weighing post that inserts them.
--
-- PD_SHIFT: 1=First, 2=Second, 3=Third, 4=General
-- PD_OT_FLAG: Y=OT, N=No OT

ALTER TABLE production_details
    ADD COLUMN PD_SHIFT TINYINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT '1=First, 2=Second, 3=Third, 4=General',
    ADD COLUMN PD_OT_FLAG VARCHAR(1) NOT NULL DEFAULT 'N'
        COMMENT 'Y=OT, N=No OT',
    ADD COLUMN PD_OT_FROM_TIME TIME NULL,
    ADD COLUMN PD_OT_TO_TIME TIME NULL;
