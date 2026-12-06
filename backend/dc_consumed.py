"""Shared outward-line consumption helpers for DC open-qty.

Kept separate so ``outward_dc`` and ``inward_dc`` never import each other
at module load (Flask serves /inward pending+posted in parallel).
"""

from __future__ import annotations

from typing import Any, Dict, Sequence, Tuple

from .db import fetch_all

# ERP inv-sql.xml consumed-qty subquery keyed by CD_OutwardId.
_CONSUMED_SQL = """
SELECT
    i.CD_OutwardId AS outward_id,
    COALESCE(SUM(IF(q.QD_Status = 'P', i.CD_QTY, q.QD_ReceivedQty)), 0)
        + COALESCE(SUM(sc.SD_QTY), 0)
        + COALESCE(SUM(rj.CR_QTY), 0) AS consumed_qty,
    COALESCE(SUM(IF(q.QD_Status = 'P', i.CD_KGQTY, q.QD_QTYKG)), 0)
        + COALESCE(SUM(sc.SD_QTYKG), 0)
        + COALESCE(SUM(rj.CR_QTYKG), 0) AS consumed_kg
FROM comp_inwarddetails i
INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
LEFT JOIN qa_details q ON q.QD_CMID = im.CM_ID AND q.QD_CRID = 0
LEFT JOIN comp_scrapdetails sc
    ON sc.SD_REFNO = im.CM_ID
   AND sc.SD_SOURCE = 'S'
   AND sc.SD_SUPPLIER = im.CM_SUPPLIERID
LEFT JOIN comp_rejectdetails rj
    ON rj.CR_CMID = im.CM_ID
   AND rj.CR_SOURCE = 'S'
WHERE im.CM_MOVEMENT = 'I'
  AND i.CD_SOURCE = 'C'
  AND i.CD_OutwardId IN ({ph})
GROUP BY i.CD_OutwardId
"""


def consumed_by_outward_ids(line_ids: Sequence[int]) -> Dict[int, Tuple[int, float]]:
    ids = [int(i) for i in line_ids if int(i) > 0]
    if not ids:
        return {}
    ph = ", ".join(["%s"] * len(ids))
    rows = fetch_all(_CONSUMED_SQL.format(ph=ph), tuple(ids))
    out: Dict[int, Tuple[int, float]] = {}
    for row in rows or []:
        oid = int(row.get("outward_id") or 0)
        out[oid] = (
            int(float(row.get("consumed_qty") or 0)),
            float(row.get("consumed_kg") or 0),
        )
    return out
