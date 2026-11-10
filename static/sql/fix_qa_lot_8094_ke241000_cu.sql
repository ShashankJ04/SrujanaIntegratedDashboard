-- =============================================================================
-- DATA FIX (NOT APPLIED): Add missed QA = 50 for KE241000 (Cu) / lot 8094
-- Work date: 2026-09-28 | Operator: Ambika NK (LW033 / OP_ID 83)
-- Prepared: 2026-10-02
--
-- PATH: NOT whitelisted (SS / plant 1)
--   Part KE241000 (Cu) → CO_ID/parent_id 1679 — NOT in lw_non_lw_part
--   Inspect path: reduce_stock (CT_SOURCE 18, stage 6) + fg_segregate (CT_SOURCE 9)
--
-- CURRENT ROWS (pre-fix snapshot):
--   laser_welding_line.line_id = 17030
--     inspected_qty=200, qa_qty=0, scrap_qty=0, production_date=2026-09-28
--   laser_welding_lot.lot_id = 3079 (LN/2/26-27/8094)
--     total_inwarded=12240, total_okayed=1748, total_qa=0, scrap=0
--   comp_transaction.CT_ID = 55013
--     plant=1, movement=O, qty=200, op/next=6, source=18, date=2026-09-28 16:58:10
--   No FG-segregation reject yet for this lot/comp
--
-- INTENDED END STATE (mirrors a correct entry of insp=200, qa=50):
--   line 17030: qa_qty=50 (+ remark)
--   lot 3079:   total_inwarded/total_okayed each -= 50  (QA excluded from okayed/inwarded)
--               total_qa left at 0 (Part_Inspection never bumps total_qa)
--   CT 55013:   CT_QTY 200 → 150  (inspected - qa)
--   NEW:        CT source=9 qty=50 + comp_rejectdetails status=P qty=50
--               comp_lotstock.CL_FG -= 50
--
-- Review SELECTS first, then run the TRANSACTION block manually.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0) Pre-flight checks (read-only)
-- ---------------------------------------------------------------------------
SELECT 'whitelist?' AS chk,
       EXISTS(
         SELECT 1 FROM lw_non_lw_part WHERE parent_id = 1679 AND is_active = 1
       ) AS is_whitelisted;

SELECT line_id, part_number, lot_id, source_lot_no, production_date,
       inspected_qty, qa_qty, scrap_qty, qa_remark, operator_ids, created_at
FROM laser_welding_line
WHERE line_id = 17030;

SELECT lot_id, part_number, new_lot_no, work_date,
       total_inwarded, total_qa, total_okayed, scrap, plant_id
FROM laser_welding_lot
WHERE lot_id = 3079;

SELECT CT_ID, CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY, CT_OPSTAGE, CT_NEXTSTAGE,
       CT_FG, CT_SOURCE, CT_LOT_DC, CT_DATE, CT_LASTUPDATEDBY
FROM comp_transaction
WHERE CT_ID = 55013;

SELECT CL_ID, CL_PLANTID, CL_COMPID, CL_LOTNO, CL_PRODUCTION, CL_FG,
       CL_SCRAP, CL_DESPATCH, CL_TOTAL
FROM comp_lotstock
WHERE CL_LOTNO = 'LN/2/26-27/8094' AND CL_COMPID = 1679;

SELECT CR_ID, CR_PLANT, CR_SRC, CR_COMPID, CR_LOTNO, CR_QTY, CR_STATUS, CR_DATE
FROM comp_rejectdetails
WHERE CR_LOTNO = 'LN/2/26-27/8094' AND CR_COMPID = 1679 AND CR_SRC = 9;

-- ---------------------------------------------------------------------------
-- 1) APPLY (run only after checks look right)
-- ---------------------------------------------------------------------------
START TRANSACTION;

-- Guard: abort if line already has QA or inspected qty changed
SET @line_ok := (
  SELECT COUNT(*) FROM laser_welding_line
  WHERE line_id = 17030
    AND part_number = 'KE241000 (Cu)'
    AND source_lot_no = 'LN/2/26-27/8094'
    AND production_date = '2026-09-28'
    AND inspected_qty = 200
    AND qa_qty = 0
    AND scrap_qty = 0
);
SET @ct_ok := (
  SELECT COUNT(*) FROM comp_transaction
  WHERE CT_ID = 55013
    AND CT_COMPID = 1679
    AND CT_LOT_DC = 'LN/2/26-27/8094'
    AND CT_SOURCE = 18
    AND CT_QTY = 200
);
SET @dup_reject := (
  SELECT COUNT(*) FROM comp_rejectdetails
  WHERE CR_LOTNO = 'LN/2/26-27/8094'
    AND CR_COMPID = 1679
    AND CR_SRC = 9
    AND CR_STATUS = 'P'
    AND CR_QTY = 50
);

-- If any guard fails, ROLLBACK and investigate (do not COMMIT).
SELECT @line_ok AS line_guard_must_be_1,
       @ct_ok AS ct_guard_must_be_1,
       @dup_reject AS dup_reject_must_be_0;

-- Hard stop unless all guards pass (no writes when this SELECT returns 0 rows).
-- Proceed only when line_guard=1, ct_guard=1, dup_reject=0.

UPDATE laser_welding_line
SET qa_qty = 50,
    qa_remark = 'Missed entry correction — 50 nos QA (applied via SQL 2026-10-02)'
WHERE line_id = 17030
  AND qa_qty = 0
  AND inspected_qty = 200
  AND @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

-- Part_Inspection lot math: okayed/inwarded exclude QA qty
UPDATE laser_welding_lot
SET total_inwarded = total_inwarded - 50,
    total_okayed   = total_okayed - 50
WHERE lot_id = 3079
  AND total_inwarded >= 50
  AND total_okayed >= 50
  AND @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

-- Split original stock-transfer txn: 200 → 150 (inspected - qa)
UPDATE comp_transaction
SET CT_QTY = 150,
    CT_LASTUPDATED = NOW()
WHERE CT_ID = 55013
  AND CT_QTY = 200
  AND CT_SOURCE = 18
  AND @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

-- FG segregation outward (mirrors erp_component_stock.fg_segregate for SS)
INSERT INTO comp_transaction (
    CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
    CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
    CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID,
    CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
)
SELECT
    1, 1679, 'O', 50,
    6, 6, 'Y', 9,
    'LN/2/26-27/8094', 0, 0, 0,
    '2026-09-28 16:58:10', 283, NOW()
WHERE @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

-- Pending QA reject row (weight 10.647 → 50 * 10.647 = 532.3500)
INSERT INTO comp_rejectdetails (
    CR_PLANT, CR_SOURCE, CR_SRC, CR_PDID, CR_CMID, CR_QAID,
    CR_COMPID, CR_OPSTAGE, CR_LOTNO, CR_NEXTSTAGE,
    CR_QTY, CR_QTYKG, CR_STATUS, CR_DATE, CR_LASTUPDATEDBY, CR_LASTUPDATED
)
SELECT
    1, 'F', 9, 0, 0, 0,
    1679, 6, 'LN/2/26-27/8094', 6,
    50, 532.3500, 'P', '2026-09-28 16:58:10', 283, NOW()
WHERE @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

UPDATE comp_lotstock
SET CL_FG = CL_FG - 50
WHERE CL_LOTNO = 'LN/2/26-27/8094'
  AND CL_COMPID = 1679
  AND CL_FG >= 50
  AND @line_ok = 1 AND @ct_ok = 1 AND @dup_reject = 0;

-- Post-fix verification (still inside txn — review before COMMIT)
SELECT line_id, inspected_qty, qa_qty, scrap_qty, qa_remark
FROM laser_welding_line WHERE line_id = 17030;

SELECT lot_id, total_inwarded, total_qa, total_okayed, scrap
FROM laser_welding_lot WHERE lot_id = 3079;

SELECT CT_ID, CT_QTY, CT_SOURCE, CT_DATE
FROM comp_transaction
WHERE CT_LOT_DC = 'LN/2/26-27/8094' AND CT_COMPID = 1679
  AND CT_SOURCE IN (18, 9) AND DATE(CT_DATE) = '2026-09-28'
ORDER BY CT_SOURCE, CT_ID;

SELECT CR_ID, CR_QTY, CR_QTYKG, CR_STATUS, CR_DATE
FROM comp_rejectdetails
WHERE CR_LOTNO = 'LN/2/26-27/8094' AND CR_COMPID = 1679 AND CR_SRC = 9
ORDER BY CR_ID DESC LIMIT 3;

SELECT CL_FG, CL_DESPATCH, CL_TOTAL
FROM comp_lotstock
WHERE CL_LOTNO = 'LN/2/26-27/8094' AND CL_COMPID = 1679;

-- Expected after fix:
--   line 17030: qa_qty=50
--   lot 3079:   total_inwarded=12190, total_okayed=1698, total_qa=0
--   CT 55013:   qty=150 source=18
--   new CT:     qty=50  source=9
--   new CR:     qty=50  status=P
--   CL_FG:      12190  (was 12240)

-- COMMIT;   -- uncomment after verifying the SELECTs above
-- ROLLBACK; -- use this instead if anything looks wrong
