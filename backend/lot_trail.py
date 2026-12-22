"""Forward lot trail for shop-floor weighing cards (outward DCs + stage stock)."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence

from .db import fetch_all
from .outward_dc import build_dc_path, stages_with_qty_for_lot


def _as_int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _as_float(value: Any) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def _outward_lines_for_lot(lot_no: str) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            d.CD_ID AS line_id,
            om.CM_REPORTNO AS report_no,
            DATE_FORMAT(om.CM_DATE, '%%Y-%%m-%%d') AS dc_date,
            TRIM(s.SS_Name) AS supplier_name,
            d.CD_QTY AS qty,
            d.CD_KGQTY AS kg_qty,
            d.CD_OPSTAGE AS stage_id,
            d.CD_COMPID AS comp_id,
            IF(
                d.CD_OPSTAGE = 3,
                TRIM(BOTH ' ·' FROM CONCAT_WS(
                    ' · ',
                    NULLIF(TRIM(COALESCE(PL_Name, '')), ''),
                    NULLIF(TRIM(COALESCE(MI_Name, '')), ''),
                    NULLIF(TRIM(COALESCE(FT_Name, '')), '')
                )),
                TRIM(OS_Name)
            ) AS process_desc
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        LEFT JOIN supplier s ON s.SS_Id = om.CM_SUPPLIERID
        LEFT JOIN plating ON PL_Id = c.CO_Electroplating
        LEFT JOIN micron ON MI_Id = c.CO_Micron
        LEFT JOIN finishtype ON FT_Id = c.CO_Finish
        LEFT JOIN comp_opstages ON OS_Id = d.CD_OPSTAGE
        WHERE TRIM(d.CD_LOTNO) = %s
          AND om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
        ORDER BY om.CM_DATE ASC, om.CM_ID ASC, d.CD_ID ASC
        """,
        (lot_no,),
    )
    return rows or []


def _receipts_by_outward_line(line_ids: Sequence[int]) -> Dict[int, List[Dict[str, Any]]]:
    ids = [int(i) for i in line_ids if int(i) > 0]
    if not ids:
        return {}
    ph = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"""
        SELECT
            i.CD_OutwardId AS outward_id,
            i.CD_ID AS cd_id,
            im.CM_REPORTNO AS report_no,
            DATE_FORMAT(im.CM_DATE, '%%Y-%%m-%%d') AS recv_date,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty
        FROM comp_inwarddetails i
        INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
        LEFT JOIN qa_details q
            ON q.QD_CMID = im.CM_ID
           AND q.QD_CRID = 0
           AND q.QD_SOURCE IN (3, 18)
        WHERE im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND i.CD_OutwardId IN ({ph})
        ORDER BY im.CM_DATE ASC, im.CM_ID ASC, i.CD_ID ASC
        """,
        tuple(ids),
    )
    out: Dict[int, List[Dict[str, Any]]] = {}
    for row in rows or []:
        oid = _as_int(row.get("outward_id"))
        if oid <= 0:
            continue
        qd_id = _as_int(row.get("qd_id"))
        receipt: Dict[str, Any] = {
            "kind": (
                "internal_receipt"
                if str(row.get("report_no") or "").strip().upper().startswith("INT/")
                else "supplier_receipt"
            ),
            "reportNo": str(row.get("report_no") or "").strip(),
            "date": str(row.get("recv_date") or "").strip(),
            "qty": _as_int(row.get("qty")),
            "kgQty": _as_float(row.get("kg_qty")),
            "cdId": _as_int(row.get("cd_id")),
            "qdId": qd_id,
            "qaStatus": str(row.get("qa_status") or "").strip(),
            "offeredQty": _as_int(row.get("offered_qty")),
        }
        if qd_id > 0:
            receipt["returnPath"] = f"/return/{qd_id}"
            receipt["printPath"] = f"/return/{qd_id}/print"
        out.setdefault(oid, []).append(receipt)
    return out


def _resolve_comp_plant(
    lot_no: str, *, plant_id: Optional[int], comp_id: Optional[int]
) -> tuple[Optional[int], Optional[int]]:
    cid = _as_int(comp_id) or None
    pid = _as_int(plant_id) or None
    if cid and pid:
        return cid, pid
    try:
        from .outward_dc import _component_for_lot

        info = _component_for_lot(lot_no, pid)
        cid = cid or _as_int(info.get("compId")) or None
        pid = pid or _as_int(info.get("plantId")) or None
    except Exception:
        pass
    return cid, pid


def lot_trail(
    lot_no: str,
    *,
    plant_id: Optional[int] = None,
    comp_id: Optional[int] = None,
) -> Dict[str, Any]:
    """Forward trail for a posted LN: outward DCs, receipts, and stage stock."""
    lot = str(lot_no or "").strip()
    if not lot:
        return {"lotNo": "", "events": [], "stages": []}

    rows = _outward_lines_for_lot(lot)
    line_ids = [_as_int(r.get("line_id")) for r in rows]
    receipts_map = _receipts_by_outward_line(line_ids)

    events: List[Dict[str, Any]] = []
    for row in rows:
        line_id = _as_int(row.get("line_id"))
        report_no = str(row.get("report_no") or "").strip()
        events.append(
            {
                "kind": "outward_dc",
                "lineId": line_id,
                "reportNo": report_no,
                "path": build_dc_path(report_no) if report_no else "",
                "date": str(row.get("dc_date") or "").strip(),
                "supplierName": str(row.get("supplier_name") or "").strip(),
                "qty": _as_int(row.get("qty")),
                "kgQty": _as_float(row.get("kg_qty")),
                "stageId": _as_int(row.get("stage_id")),
                "process": str(row.get("process_desc") or "").strip(),
                "receipts": receipts_map.get(line_id, []),
            }
        )

    cid, pid = _resolve_comp_plant(lot, plant_id=plant_id, comp_id=comp_id)
    if not cid and rows:
        cid = _as_int(rows[0].get("comp_id")) or None
    stages: List[Dict[str, Any]] = []
    if cid and pid:
        try:
            stages = stages_with_qty_for_lot(cid, pid, lot)
        except Exception:
            stages = []

    return {"lotNo": lot, "events": events, "stages": stages}
