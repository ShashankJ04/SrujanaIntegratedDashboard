"""Shared outward-line consumption helpers for DC open-qty.

Kept separate so ``outward_dc`` and ``inward_dc`` never import each other
at module load (Flask serves /inward pending+posted in parallel).
"""

from __future__ import annotations

from typing import Any, Dict, Sequence, Tuple

from .db import fetch_all

# ERP inv-sql.xml consumed-qty subquery keyed by CD_OutwardId.
_CONSUMED_QTY_EXPR = """
COALESCE(SUM(IF(q.QD_Status = 'P', i.CD_QTY, q.QD_ReceivedQty)), 0)
    + COALESCE(SUM(sc.SD_QTY), 0)
    + COALESCE(SUM(rj.CR_QTY), 0)
""".strip()

_CONSUMED_FROM = """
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
""".strip()

_CONSUMED_SQL = f"""
SELECT
    i.CD_OutwardId AS outward_id,
    {_CONSUMED_QTY_EXPR} AS consumed_qty,
    COALESCE(SUM(IF(q.QD_Status = 'P', i.CD_KGQTY, q.QD_QTYKG)), 0)
        + COALESCE(SUM(sc.SD_QTYKG), 0)
        + COALESCE(SUM(rj.CR_QTYKG), 0) AS consumed_kg
{_CONSUMED_FROM}
  AND i.CD_OutwardId IN ({{ph}})
GROUP BY i.CD_OutwardId
"""


def open_outward_line_sql(alias: str = "d") -> str:
    """SQL predicate: outward detail ``alias`` still has open nos.

    Same consumed formula as ``consumed_by_outward_ids``. Use before LIMIT so
    month pending lists are not filled by closed recent lines.
    """
    col = f"{alias}.CD_ID"
    qty = f"{alias}.CD_QTY"
    return f"""
{qty} > COALESCE((
    SELECT {_CONSUMED_QTY_EXPR}
    {_CONSUMED_FROM}
      AND i.CD_OutwardId = {col}
), 0)
""".strip()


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
