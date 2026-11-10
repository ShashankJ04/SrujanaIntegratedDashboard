-- =============================================================================
-- DATA FIX (NOT APPLIED): Backfill missing CT inward for whitelist Part Inspection QA
-- Prepared: 2026-10-07
--
-- Context (code fix already live):
--   whitelist_reduce_stock  → O full inspected (source 1, typically op 1→19 or 19→19)
--   fg_segregate + balance   → I QA qty (source 18, op 19→6)  THEN  O QA qty (source 9)
--
-- Historical rows only did the two outwards, so QA was double-counted in CT.
-- This script inserts the missing packing-style balancing inward for each
-- historical whitelist QA outward that already has a nearby source-1 reduce.
--
-- Scope (probe snapshot):
--   ~555 candidate QA outwards (source 9), total QA qty ~130,111
--   Date range ~2026-06-18 → 2026-10-05
--   Plants 1 and 2
--   Excludes ~55 older source-9 rows with no nearby source-1 reduce (not our inspect path)
--
-- CT shape inserted (matches live balance_inward=True):
--   CT_MOVEMENT='I', CT_OPSTAGE=19, CT_NEXTSTAGE=6, CT_FG='Y', CT_SOURCE=18
--   CT_QTY / plant / lot / comp / user / CT_DATE copied from the QA outward
--   No comp_stock / lotstock changes (CT-only, same as live code)
--
-- Note on "in between":
--   New CT_ID values will be higher than both historical outwards (auto-increment).
--   CT_DATE is set equal to the QA outward timestamp so date-ordered reports show
--   I alongside the O pair. Accounting balance is what matters.
--
-- Review section 0, then run section 1 inside a transaction. COMMIT is commented out.
-- Re-run safe: NOT EXISTS guard skips rows that already have a matching inward.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0) Pre-flight (read-only)
-- ---------------------------------------------------------------------------

-- Candidate count / qty
SELECT COUNT(*) AS candidate_rows,
       COALESCE(SUM(qa.CT_QTY), 0) AS candidate_qa_qty
FROM comp_transaction qa
INNER JOIN components c
  ON c.CO_ID = qa.CT_COMPID AND c.CO_ACTIVEYN = 'Y'
INNER JOIN lw_non_lw_part wl
  ON wl.is_active = 1
 AND (wl.parent_id = c.CO_PARENTID OR wl.parent_id = c.CO_ID)
WHERE qa.CT_MOVEMENT = 'O'
  AND qa.CT_SOURCE = 9
  AND qa.CT_OPSTAGE = 6
  AND qa.CT_NEXTSTAGE = 6
  AND EXISTS (
    SELECT 1
    FROM comp_transaction red
    WHERE red.CT_COMPID = qa.CT_COMPID
      AND red.CT_LOT_DC = qa.CT_LOT_DC
      AND red.CT_PLANTID = qa.CT_PLANTID
      AND red.CT_MOVEMENT = 'O'
      AND red.CT_SOURCE = 1
      AND red.CT_ID < qa.CT_ID
      AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                          AND qa.CT_DATE + INTERVAL 1 DAY
  )
  AND NOT EXISTS (
    SELECT 1
    FROM comp_transaction bal
    WHERE bal.CT_COMPID = qa.CT_COMPID
      AND bal.CT_LOT_DC = qa.CT_LOT_DC
      AND bal.CT_PLANTID = qa.CT_PLANTID
      AND bal.CT_MOVEMENT = 'I'
      AND bal.CT_SOURCE = 18
      AND bal.CT_OPSTAGE = 19
      AND bal.CT_NEXTSTAGE = 6
      AND bal.CT_QTY = qa.CT_QTY
      AND bal.CT_DATE = qa.CT_DATE
  );

-- Sample candidates (first 30)
SELECT qa.CT_ID AS qa_ct_id,
       qa.CT_PLANTID AS plant_id,
       qa.CT_COMPID AS comp_id,
       TRIM(c.CO_PARTNO) AS part_no,
       qa.CT_LOT_DC AS lot_no,
       qa.CT_QTY AS qa_qty,
       qa.CT_DATE AS qa_date,
       qa.CT_LASTUPDATEDBY AS user_id,
       (
         SELECT red.CT_ID
         FROM comp_transaction red
         WHERE red.CT_COMPID = qa.CT_COMPID
           AND red.CT_LOT_DC = qa.CT_LOT_DC
           AND red.CT_PLANTID = qa.CT_PLANTID
           AND red.CT_MOVEMENT = 'O'
           AND red.CT_SOURCE = 1
           AND red.CT_ID < qa.CT_ID
           AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                               AND qa.CT_DATE + INTERVAL 1 DAY
         ORDER BY red.CT_ID DESC
         LIMIT 1
       ) AS reduce_ct_id
FROM comp_transaction qa
INNER JOIN components c
  ON c.CO_ID = qa.CT_COMPID AND c.CO_ACTIVEYN = 'Y'
INNER JOIN lw_non_lw_part wl
  ON wl.is_active = 1
 AND (wl.parent_id = c.CO_PARENTID OR wl.parent_id = c.CO_ID)
WHERE qa.CT_MOVEMENT = 'O'
  AND qa.CT_SOURCE = 9
  AND qa.CT_OPSTAGE = 6
  AND qa.CT_NEXTSTAGE = 6
  AND EXISTS (
    SELECT 1
    FROM comp_transaction red
    WHERE red.CT_COMPID = qa.CT_COMPID
      AND red.CT_LOT_DC = qa.CT_LOT_DC
      AND red.CT_PLANTID = qa.CT_PLANTID
      AND red.CT_MOVEMENT = 'O'
      AND red.CT_SOURCE = 1
      AND red.CT_ID < qa.CT_ID
      AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                          AND qa.CT_DATE + INTERVAL 1 DAY
  )
  AND NOT EXISTS (
    SELECT 1
    FROM comp_transaction bal
    WHERE bal.CT_COMPID = qa.CT_COMPID
      AND bal.CT_LOT_DC = qa.CT_LOT_DC
      AND bal.CT_PLANTID = qa.CT_PLANTID
      AND bal.CT_MOVEMENT = 'I'
      AND bal.CT_SOURCE = 18
      AND bal.CT_OPSTAGE = 19
      AND bal.CT_NEXTSTAGE = 6
      AND bal.CT_QTY = qa.CT_QTY
      AND bal.CT_DATE = qa.CT_DATE
  )
ORDER BY qa.CT_DATE, qa.CT_ID
LIMIT 30;

-- Excluded (source-9 with no nearby source-1 reduce) — for awareness only
SELECT COUNT(*) AS excluded_no_reduce
FROM comp_transaction qa
INNER JOIN components c
  ON c.CO_ID = qa.CT_COMPID AND c.CO_ACTIVEYN = 'Y'
INNER JOIN lw_non_lw_part wl
  ON wl.is_active = 1
 AND (wl.parent_id = c.CO_PARENTID OR wl.parent_id = c.CO_ID)
WHERE qa.CT_MOVEMENT = 'O'
  AND qa.CT_SOURCE = 9
  AND qa.CT_OPSTAGE = 6
  AND qa.CT_NEXTSTAGE = 6
  AND NOT EXISTS (
    SELECT 1
    FROM comp_transaction red
    WHERE red.CT_COMPID = qa.CT_COMPID
      AND red.CT_LOT_DC = qa.CT_LOT_DC
      AND red.CT_PLANTID = qa.CT_PLANTID
      AND red.CT_MOVEMENT = 'O'
      AND red.CT_SOURCE = 1
      AND red.CT_ID < qa.CT_ID
      AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                          AND qa.CT_DATE + INTERVAL 1 DAY
  );

-- ---------------------------------------------------------------------------
-- 1) APPLY — insert missing balancing inwards
-- ---------------------------------------------------------------------------
START TRANSACTION;

INSERT INTO comp_transaction (
    CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
    CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
    CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID,
    CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
)
SELECT
    qa.CT_PLANTID,
    qa.CT_COMPID,
    'I',
    qa.CT_QTY,
    19,
    6,
    'Y',
    18,
    qa.CT_LOT_DC,
    0,
    0,
    0,
    qa.CT_DATE,
    qa.CT_LASTUPDATEDBY,
    NOW()
FROM comp_transaction qa
INNER JOIN components c
  ON c.CO_ID = qa.CT_COMPID AND c.CO_ACTIVEYN = 'Y'
INNER JOIN lw_non_lw_part wl
  ON wl.is_active = 1
 AND (wl.parent_id = c.CO_PARENTID OR wl.parent_id = c.CO_ID)
WHERE qa.CT_MOVEMENT = 'O'
  AND qa.CT_SOURCE = 9
  AND qa.CT_OPSTAGE = 6
  AND qa.CT_NEXTSTAGE = 6
  AND EXISTS (
    SELECT 1
    FROM comp_transaction red
    WHERE red.CT_COMPID = qa.CT_COMPID
      AND red.CT_LOT_DC = qa.CT_LOT_DC
      AND red.CT_PLANTID = qa.CT_PLANTID
      AND red.CT_MOVEMENT = 'O'
      AND red.CT_SOURCE = 1
      AND red.CT_ID < qa.CT_ID
      AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                          AND qa.CT_DATE + INTERVAL 1 DAY
  )
  AND NOT EXISTS (
    SELECT 1
    FROM comp_transaction bal
    WHERE bal.CT_COMPID = qa.CT_COMPID
      AND bal.CT_LOT_DC = qa.CT_LOT_DC
      AND bal.CT_PLANTID = qa.CT_PLANTID
      AND bal.CT_MOVEMENT = 'I'
      AND bal.CT_SOURCE = 18
      AND bal.CT_OPSTAGE = 19
      AND bal.CT_NEXTSTAGE = 6
      AND bal.CT_QTY = qa.CT_QTY
      AND bal.CT_DATE = qa.CT_DATE
  );

-- Rows inserted this run
SELECT ROW_COUNT() AS inserted_rows;

-- Remaining candidates after insert (should be 0)
SELECT COUNT(*) AS remaining_candidates
FROM comp_transaction qa
INNER JOIN components c
  ON c.CO_ID = qa.CT_COMPID AND c.CO_ACTIVEYN = 'Y'
INNER JOIN lw_non_lw_part wl
  ON wl.is_active = 1
 AND (wl.parent_id = c.CO_PARENTID OR wl.parent_id = c.CO_ID)
WHERE qa.CT_MOVEMENT = 'O'
  AND qa.CT_SOURCE = 9
  AND qa.CT_OPSTAGE = 6
  AND qa.CT_NEXTSTAGE = 6
  AND EXISTS (
    SELECT 1
    FROM comp_transaction red
    WHERE red.CT_COMPID = qa.CT_COMPID
      AND red.CT_LOT_DC = qa.CT_LOT_DC
      AND red.CT_PLANTID = qa.CT_PLANTID
      AND red.CT_MOVEMENT = 'O'
      AND red.CT_SOURCE = 1
      AND red.CT_ID < qa.CT_ID
      AND red.CT_DATE BETWEEN qa.CT_DATE - INTERVAL 1 DAY
                          AND qa.CT_DATE + INTERVAL 1 DAY
  )
  AND NOT EXISTS (
    SELECT 1
    FROM comp_transaction bal
    WHERE bal.CT_COMPID = qa.CT_COMPID
      AND bal.CT_LOT_DC = qa.CT_LOT_DC
      AND bal.CT_PLANTID = qa.CT_PLANTID
      AND bal.CT_MOVEMENT = 'I'
      AND bal.CT_SOURCE = 18
      AND bal.CT_OPSTAGE = 19
      AND bal.CT_NEXTSTAGE = 6
      AND bal.CT_QTY = qa.CT_QTY
      AND bal.CT_DATE = qa.CT_DATE
  );

-- Spot-check one historical pair (edit CT_ID if desired)
-- Example from probe: reduce 14291 / qa 14292 / lot LN/2/26-27/3019 / qty 30
SELECT CT_ID, CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
       CT_OPSTAGE, CT_NEXTSTAGE, CT_SOURCE, CT_LOT_DC, CT_DATE
FROM comp_transaction
WHERE CT_LOT_DC = 'LN/2/26-27/3019'
  AND CT_COMPID = 1624
  AND CT_DATE = '2026-06-18 11:27:12'
ORDER BY CT_SOURCE, CT_MOVEMENT, CT_ID;
-- Expected after fix for that timestamp:
--   O source 1 qty 2500 (existing reduce)
--   I source 18 qty 30 op 19→6 (new balance)
--   O source 9 qty 30 (existing QA)

-- COMMIT;   -- uncomment after verifying remaining_candidates = 0
-- ROLLBACK; -- use this instead if anything looks wrong
