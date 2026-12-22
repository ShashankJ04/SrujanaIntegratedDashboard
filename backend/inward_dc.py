"""Shop-floor Component Inward against an outward DC.

Mirrors ERP ``updateInwardWIPComponents`` / ``inwardSuppComponents.htm`` plus
optional on-the-spot Component QA (``updatePendingQA`` / ``compInwardInspectionList``):

- Always: ``comp_inwardmaster`` (I), ``comp_inwarddetails`` (``CD_OutwardId``,
  ``CD_SRC=3``), ``qa_details`` (``QD_SOURCE=3``; pending leaves received qty 0)
- ``CM_REPORTNO`` = typed Supplier DC Number (ERP ``cmReportNo``), not our
  outward ``DC/…``; app navigation still keys off the outward report via
  ``CD_OUTWARDID``
- Plants: ``CM_PLANT`` = ``CM_DELIVERPLANT`` = outward deliver plant (ERP form)
- Optional scrap: ``comp_scrapdetails`` (``SD_SOURCE='S'``, ``SD_SRC=3``)
- ACCEPTED: ``comp_transaction`` / ``comp_stock`` / ``comp_lotstock``, inspection Y
- Disposition: ``comp_rejectdetails`` (``CR_SOURCE='Q'``), inspection Y
- Supplier WIP inward hides SF rejection in ERP; app sends sf=0

Return QR identity: ``/return/<QD_ID>`` (supplier inward QD_SOURCE=3,
internal transfer QD_SOURCE=18).

Internal stock inward mirrors ERP ``updateIWCompStock`` / ``iwComponentList.htm``:
one receipt per outward line, ``INT/…`` number at the receiving unit,
``CM_PLANT`` = receiving unit, ``CM_RECEIVEPLANT`` = sending unit.
"""

from __future__ import annotations

import os
import re
import threading
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .db import execute, fetch_all, fetch_one, get_cursor
from .dc_consumed import consumed_by_outward_ids, open_outward_line_sql
from .dpr_qr_util import get_app_port_for_qr, get_machine_ip_for_qr

# Keep outward_dc imports local (inside helpers) so this module never pulls
# outward_dc at load time — Flask serves pending+posted in parallel on first open.
FG_STAGE_ID = 6
CT_SOURCE_SUPPLIER_DC = 3
QD_SOURCE_SUPPLIER_DC = 3
QD_SOURCE_INTERNAL = 18
CT_SOURCE_INTERNAL = 18
CR_SRC_SUPPLIER_SF = 13
_MAX_RETURN_TAG_COPIES = 50

_RETURN_BINS_READY = False
_RETURN_BINS_LOCK = threading.Lock()


def _ensure_return_bins_table() -> None:
    """App-owned print meta for return/QA QR copies (ERP has no bins column)."""
    global _RETURN_BINS_READY
    if _RETURN_BINS_READY:
        return
    with _RETURN_BINS_LOCK:
        if _RETURN_BINS_READY:
            return
        execute(
            """
            CREATE TABLE IF NOT EXISTS inward_return_bins (
                qd_id INT NOT NULL,
                bins_count INT NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (qd_id)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """
        )
        _RETURN_BINS_READY = True


def _clamp_bins_count(raw: Any, *, label: str = "bins") -> int:
    try:
        bins_count = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{label}: enter the number of bins") from None
    if bins_count < 1:
        raise ValueError(f"{label}: bins must be at least 1")
    return min(bins_count, _MAX_RETURN_TAG_COPIES)


def _save_return_bins(cursor: Any, qd_id: int, bins_count: int) -> None:
    _ensure_return_bins_table()
    cursor.execute(
        """
        INSERT INTO inward_return_bins (qd_id, bins_count)
        VALUES (%s, %s)
        ON DUPLICATE KEY UPDATE bins_count = VALUES(bins_count)
        """,
        (int(qd_id), int(bins_count)),
    )


def _bins_for_qd_ids(qd_ids: Sequence[int]) -> Dict[int, int]:
    ids = [int(q) for q in qd_ids if int(q or 0) > 0]
    if not ids:
        return {}
    _ensure_return_bins_table()
    placeholders = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"""
        SELECT qd_id, bins_count
        FROM inward_return_bins
        WHERE qd_id IN ({placeholders})
        """,
        tuple(ids),
    ) or []
    out: Dict[int, int] = {}
    for row in rows:
        qid = int(row.get("qd_id") or 0)
        if qid > 0:
            out[qid] = max(1, min(int(row.get("bins_count") or 1), _MAX_RETURN_TAG_COPIES))
    return out


def _build_dc_path(report_no: str) -> str:
    from .outward_dc import build_dc_path

    return build_dc_path(report_no)


def _normalize_dc_report_no(report_no: Any) -> str:
    from .outward_dc import normalize_dc_report_no

    return normalize_dc_report_no(report_no)


def _is_dc_report_no(report_no: Any) -> bool:
    from .outward_dc import is_dc_report_no

    return is_dc_report_no(report_no)


def _is_internal_report_no(report_no: Any) -> bool:
    from .outward_dc import is_internal_report_no

    return is_internal_report_no(report_no)


def _is_transfer_report_no(report_no: Any) -> bool:
    from .outward_dc import is_transfer_report_no

    return is_transfer_report_no(report_no)


_SUPPLIER_REPORT_MAX_BYTES = 1 * 1024 * 1024
_SUPPLIER_DC_MAX_LEN = 45
_QA_STATUS_ACCEPTED = "A"
_QA_STATUS_DISPOSITION = "R"


def _normalize_supplier_dc_no(value: Any) -> str:
    """ERP Inward Components ``cmReportNo`` — required free text, max 45."""
    text = str(value or "").strip()
    if not text:
        raise ValueError("Supplier DC number is required")
    if len(text) > _SUPPLIER_DC_MAX_LEN:
        raise ValueError(
            f"Supplier DC number must be {_SUPPLIER_DC_MAX_LEN} characters or fewer"
        )
    return text


def build_return_path(qd_id: int) -> str:
    return f"/return/{int(qd_id)}"


def build_return_scan_url(config: Any, qd_id: int) -> str:
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    return f"http://{host}:{port}{build_return_path(qd_id)}"


def _today() -> date:
    return datetime.now().date()


def _as_date(value: Any, *, default: Optional[date] = None) -> date:
    if value is None or value == "":
        return default or _today()
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"Invalid date: {value!r}")


def _as_int(value: Any, *, name: str = "value") -> int:
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid {name}") from exc


def _as_float(value: Any, *, name: str = "value") -> float:
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid {name}") from exc


def _date_window(day: date, *, month_scope: bool) -> Tuple[date, date]:
    if not month_scope:
        return day, day + timedelta(days=1)
    start = day.replace(day=1)
    if day.month == 12:
        end = date(day.year + 1, 1, 1)
    else:
        end = date(day.year, day.month + 1, 1)
    return start, end


def _consumed_by_outward_ids(line_ids: Sequence[int]) -> Dict[int, Tuple[int, float]]:
    """Alias for callers inside this module; shared impl lives in dc_consumed."""
    return consumed_by_outward_ids(line_ids)


def _consumed_for_line_locked(cursor: Any, outward_cd_id: int) -> Tuple[int, float]:
    cursor.execute(
        """
        SELECT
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
          AND i.CD_OutwardId = %s
        """,
        (int(outward_cd_id),),
    )
    row = cursor.fetchone() or {}
    return (
        int(float(row.get("consumed_qty") or 0)),
        float(row.get("consumed_kg") or 0),
    )


def _line_payload(row: Dict[str, Any], consumed: Dict[int, Tuple[int, float]]) -> Dict[str, Any]:
    cd_id = _as_int(row.get("cd_id"))
    sent_qty = int(float(row.get("qty") or 0))
    sent_kg = float(row.get("kg_qty") or 0)
    c_qty, c_kg = consumed.get(cd_id, (0, 0.0))
    open_qty = max(0, sent_qty - c_qty)
    open_kg = round(max(0.0, sent_kg - c_kg), 3)
    report_no = str(row.get("report_no") or "").strip()
    return {
        "cdId": cd_id,
        "cmId": _as_int(row.get("cm_id")),
        "reportNo": report_no,
        "path": _build_dc_path(report_no) if report_no else "",
        "inwardPath": f"/inward?dc={report_no}" if report_no else "",
        "date": str(row.get("date_disp") or "").strip(),
        "plantId": _as_int(row.get("plant_id")),
        "deliverPlantId": _as_int(row.get("deliver_plant_id")),
        "supplierId": _as_int(row.get("supplier_id")),
        "supplierName": str(row.get("supplier_name") or "").strip(),
        "compId": _as_int(row.get("comp_id")),
        "partNo": str(row.get("part_no") or "").strip(),
        "partName": str(row.get("part_name") or "").strip(),
        "lotNo": str(row.get("lot_no") or "").strip(),
        "stageId": _as_int(row.get("stage_id")),
        "process": str(row.get("process_desc") or "").strip(),
        "materialType": _as_int(row.get("m_type")),
        "sentQty": sent_qty,
        "sentKg": sent_kg,
        "receivedQty": c_qty,
        "receivedKg": round(c_kg, 3),
        "openQty": open_qty,
        "openKg": open_kg,
        "targetDate": str(row.get("target_disp") or "").strip(),
    }


_LINE_SELECT = """
SELECT
    d.CD_ID AS cd_id,
    d.CD_CMID AS cm_id,
    om.CM_REPORTNO AS report_no,
    DATE_FORMAT(om.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
    om.CM_PLANT AS plant_id,
    om.CM_DELIVERPLANT AS deliver_plant_id,
    om.CM_SUPPLIERID AS supplier_id,
    TRIM(s.SS_Name) AS supplier_name,
    d.CD_COMPID AS comp_id,
    TRIM(c.CO_PARTNO) AS part_no,
    TRIM(c.CO_PARTNAME) AS part_name,
    d.CD_LOTNO AS lot_no,
    d.CD_OPSTAGE AS stage_id,
    d.CD_MTYPE AS m_type,
    d.CD_QTY AS qty,
    d.CD_KGQTY AS kg_qty,
    COALESCE(DATE_FORMAT(d.CD_TARGETDT, '%%d-%%m-%%Y'), '') AS target_disp,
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
INNER JOIN supplier s ON s.SS_Id = om.CM_SUPPLIERID
LEFT JOIN plating ON PL_Id = c.CO_Electroplating
LEFT JOIN micron ON MI_Id = c.CO_Micron
LEFT JOIN finishtype ON FT_Id = c.CO_Finish
LEFT JOIN comp_opstages ON OS_Id = d.CD_OPSTAGE
WHERE om.CM_MOVEMENT = 'O'
  AND d.CD_SOURCE = 'C'
  AND om.CM_SUPPLIERID != 0
"""


def list_pending_inward_lines(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    report_no: Optional[str] = None,
    limit: int = 200,
) -> List[Dict[str, Any]]:
    """Outward lines with open balance > 0 (ERP All Pending: dispatched SS only)."""
    rn = _normalize_dc_report_no(report_no) if report_no else ""
    params: List[Any] = []
    # ERP getAllPendingOutwardComponentList: CM_EWAYBILLSTATUS = 'SS'
    # Open-qty filter runs in SQL before LIMIT so month lists are not
    # dominated by fully-received recent DCs (hiding older open ones).
    # Month windows often exceed 200 open lines (~300 in Dec 2026), so
    # raise the cap or early DCs in the month disappear from Pending.
    fetch_limit = max(int(limit), 2000 if month_scope else int(limit))
    sql = (
        _LINE_SELECT
        + " AND om.CM_EWAYBILLSTATUS = 'SS'"
        + " AND "
        + open_outward_line_sql("d")
    )
    if rn:
        sql += " AND om.CM_REPORTNO = %s"
        params.append(rn)
    elif cm_date:
        day = date.fromisoformat(str(cm_date)[:10])
        start, end = _date_window(day, month_scope=month_scope)
        sql += " AND om.CM_DATE >= %s AND om.CM_DATE < %s"
        params.extend([start.isoformat(), end.isoformat()])
    sql += " ORDER BY om.CM_DATE DESC, om.CM_ID DESC, d.CD_ID ASC LIMIT %s"
    params.append(fetch_limit)

    rows = fetch_all(sql, tuple(params)) or []
    ids = [_as_int(r.get("cd_id")) for r in rows]
    consumed = _consumed_by_outward_ids(ids)
    out: List[Dict[str, Any]] = []
    for row in rows:
        payload = _line_payload(row, consumed)
        if payload["openQty"] > 0:
            out.append(payload)
    return out


def _dispatch_hold_status_label(eway_status: Any) -> str:
    """CM_EWAYBILLSTATUS → user-facing stage when inward is blocked (not SS)."""
    code = str(eway_status or "").strip().upper()
    if code == "SP":
        return "Security"
    return "E Way bill"


def get_dc_open_lines(report_no: str) -> Dict[str, Any]:
    rn = _normalize_dc_report_no(report_no)
    if rn and _is_internal_report_no(rn):
        return get_internal_open_lines(rn)
    if not rn or not _is_dc_report_no(rn):
        raise ValueError("DC number is required")
    # Also load closed lines for context when opening a DC.
    all_rows = fetch_all(
        _LINE_SELECT + " AND om.CM_REPORTNO = %s ORDER BY d.CD_ID ASC",
        (rn,),
    ) or []
    if not all_rows:
        raise ValueError(f"DC {rn} not found")
    eway = fetch_one(
        """
        SELECT CM_EWAYBILLSTATUS AS eway_status
        FROM comp_inwardmaster
        WHERE CM_REPORTNO = %s AND CM_MOVEMENT = 'O'
        LIMIT 1
        """,
        (rn,),
    )
    status = str((eway or {}).get("eway_status") or "").strip().upper()
    if status != "SS":
        label = _dispatch_hold_status_label(status)
        raise ValueError(f"DC {rn} is not dispatched yet (status {label}).")
    ids = [_as_int(r.get("cd_id")) for r in all_rows]
    consumed = _consumed_by_outward_ids(ids)
    all_lines = [_line_payload(r, consumed) for r in all_rows]
    head = all_lines[0]
    return {
        "reportNo": rn,
        "supplierName": head.get("supplierName") or "",
        "supplierId": head.get("supplierId") or 0,
        "plantId": head.get("plantId") or 0,
        "deliverPlantId": head.get("deliverPlantId") or 0,
        "date": head.get("date") or "",
        "path": _build_dc_path(rn),
        "inwardPath": f"/inward?dc={rn}",
        "lines": all_lines,
        "openLines": [ln for ln in all_lines if int(ln.get("openQty") or 0) > 0],
        "stages": list_op_stages(),
    }


def open_balances_for_report_nos(
    report_nos: Sequence[str],
) -> Dict[str, Dict[str, Any]]:
    """Sum open nos/kg per outward DC report (sent − consumed)."""
    rns = []
    seen: set[str] = set()
    for raw in report_nos or []:
        rn = _normalize_dc_report_no(str(raw or "").strip())
        if not rn or rn in seen:
            continue
        seen.add(rn)
        rns.append(rn)
    if not rns:
        return {}
    ph = ", ".join(["%s"] * len(rns))
    lines = fetch_all(
        f"""
        SELECT
            d.CD_ID AS cd_id,
            om.CM_REPORTNO AS report_no,
            d.CD_QTY AS qty,
            d.CD_KGQTY AS kg_qty
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        WHERE om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
          AND om.CM_REPORTNO IN ({ph})
        """,
        tuple(rns),
    ) or []
    line_ids = [_as_int(r.get("cd_id")) for r in lines]
    consumed = _consumed_by_outward_ids(line_ids)
    out: Dict[str, Dict[str, Any]] = {
        rn: {"openQty": 0, "openKg": 0.0, "inwardStatus": "full"} for rn in rns
    }
    for row in lines:
        rn = str(row.get("report_no") or "").strip()
        if rn not in out:
            continue
        cd_id = _as_int(row.get("cd_id"))
        sent_qty = int(float(row.get("qty") or 0))
        sent_kg = float(row.get("kg_qty") or 0)
        c_qty, c_kg = consumed.get(cd_id, (0, 0.0))
        open_qty = max(0, sent_qty - c_qty)
        open_kg = max(0.0, sent_kg - c_kg)
        out[rn]["openQty"] = int(out[rn]["openQty"]) + open_qty
        out[rn]["openKg"] = float(out[rn]["openKg"]) + open_kg
    for rn, bal in out.items():
        bal["openKg"] = round(float(bal["openKg"]), 3)
        bal["inwardStatus"] = "partial" if int(bal["openQty"]) > 0 else "full"
    return out


def list_receipts_for_dc(report_no: str) -> List[Dict[str, Any]]:
    """All supplier-return receipts for one outward DC (any date).

    Inward ``CM_REPORTNO`` is the typed Supplier DC Number (ERP). Match the
    outward DC via ``CD_OUTWARDID``, with a legacy fallback on inward report no.
    """
    rn = _normalize_dc_report_no(report_no)
    if rn and _is_internal_report_no(rn):
        return list_receipts_for_internal(rn)
    if not rn or not _is_dc_report_no(rn):
        raise ValueError("DC number is required")
    rows = fetch_all(
        """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty,
            q.QD_NEXTSTAGE AS next_stage,
            i.CD_ID AS cd_id,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            i.CD_LOTNO AS lot_no,
            i.CD_OutwardId AS outward_id,
            i.CD_OPSTAGE AS stage_id,
            im.CM_ID AS cm_id,
            im.CM_REPORTNO AS supplier_dc_no,
            om.CM_REPORTNO AS outward_report_no,
            DATE_FORMAT(im.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
            im.CM_SUPPLIERID AS supplier_id,
            TRIM(s.SS_Name) AS supplier_name,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            TRIM(COALESCE(os.OS_Name, '')) AS process_desc,
            TRIM(COALESCE(ns.OS_Name, '')) AS next_stage_name
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN components c ON c.CO_ID = i.CD_COMPID
        INNER JOIN supplier s ON s.SS_Id = im.CM_SUPPLIERID
        LEFT JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        LEFT JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        LEFT JOIN comp_opstages os ON os.OS_Id = i.CD_OPSTAGE
        LEFT JOIN comp_opstages ns ON ns.OS_Id = q.QD_NEXTSTAGE
        WHERE im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE = %s
          AND (
            om.CM_REPORTNO = %s
            OR (om.CM_ID IS NULL AND im.CM_REPORTNO = %s)
          )
        ORDER BY im.CM_DATE ASC, q.QD_ID ASC
        """,
        (QD_SOURCE_SUPPLIER_DC, rn, rn),
    ) or []
    bins_map = _bins_for_qd_ids([_as_int(r.get("qd_id")) for r in rows])
    out: List[Dict[str, Any]] = []
    for row in rows:
        qd_id = _as_int(row.get("qd_id"))
        outward = str(row.get("outward_report_no") or "").strip() or rn
        supplier_dc = str(row.get("supplier_dc_no") or "").strip()
        out.append(
            {
                "qdId": qd_id,
                "qaStatus": str(row.get("qa_status") or "").strip(),
                "nextStage": _as_int(row.get("next_stage")),
                "nextStageName": str(row.get("next_stage_name") or "").strip(),
                "cdId": _as_int(row.get("cd_id")),
                "cmId": _as_int(row.get("cm_id")),
                "outwardId": _as_int(row.get("outward_id")),
                "reportNo": outward,
                "supplierDcNo": supplier_dc,
                "date": str(row.get("date_disp") or "").strip(),
                "supplierName": str(row.get("supplier_name") or "").strip(),
                "partNo": str(row.get("part_no") or "").strip(),
                "partName": str(row.get("part_name") or "").strip(),
                "lotNo": str(row.get("lot_no") or "").strip(),
                "process": str(row.get("process_desc") or "").strip(),
                "qty": _as_int(row.get("qty")),
                "kgQty": float(row.get("kg_qty") or 0),
                "offeredQty": _as_int(row.get("offered_qty")),
                "binsCount": bins_map.get(qd_id, 1),
                "returnPath": build_return_path(qd_id),
                "printPath": f"{build_return_path(qd_id)}/print",
                "inwardPath": f"/inward?dc={outward}" if outward else "",
                "dcPath": _build_dc_path(outward) if outward else "",
            }
        )
    return out


def list_posted_inward_receipts(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    limit: int = 120,
) -> List[Dict[str, Any]]:
    params: List[Any] = []
    sql = """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty,
            q.QD_NEXTSTAGE AS next_stage,
            i.CD_ID AS cd_id,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            i.CD_LOTNO AS lot_no,
            i.CD_OutwardId AS outward_id,
            i.CD_OPSTAGE AS stage_id,
            im.CM_ID AS cm_id,
            im.CM_REPORTNO AS supplier_dc_no,
            om.CM_REPORTNO AS outward_report_no,
            DATE_FORMAT(im.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
            im.CM_SUPPLIERID AS supplier_id,
            TRIM(s.SS_Name) AS supplier_name,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            TRIM(COALESCE(os.OS_Name, '')) AS process_desc,
            TRIM(COALESCE(ns.OS_Name, '')) AS next_stage_name
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN components c ON c.CO_ID = i.CD_COMPID
        INNER JOIN supplier s ON s.SS_Id = im.CM_SUPPLIERID
        LEFT JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        LEFT JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        LEFT JOIN comp_opstages os ON os.OS_Id = i.CD_OPSTAGE
        LEFT JOIN comp_opstages ns ON ns.OS_Id = q.QD_NEXTSTAGE
        WHERE im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE = %s
    """
    params.append(QD_SOURCE_SUPPLIER_DC)
    if cm_date:
        day = date.fromisoformat(str(cm_date)[:10])
        start, end = _date_window(day, month_scope=month_scope)
        sql += " AND im.CM_DATE >= %s AND im.CM_DATE < %s"
        params.extend([start.isoformat(), end.isoformat()])
    sql += " ORDER BY im.CM_DATE DESC, q.QD_ID DESC LIMIT %s"
    params.append(int(limit))

    rows = fetch_all(sql, tuple(params)) or []
    report_nos = [
        str(r.get("outward_report_no") or r.get("supplier_dc_no") or "").strip()
        for r in rows
    ]
    balances = open_balances_for_report_nos(report_nos)
    out: List[Dict[str, Any]] = []
    for row in rows:
        qd_id = _as_int(row.get("qd_id"))
        supplier_dc = str(row.get("supplier_dc_no") or "").strip()
        report_no = (
            str(row.get("outward_report_no") or "").strip() or supplier_dc
        )
        bal = balances.get(report_no) or {
            "openQty": 0,
            "openKg": 0.0,
            "inwardStatus": "full",
        }
        out.append(
            {
                "qdId": qd_id,
                "qaStatus": str(row.get("qa_status") or "").strip(),
                "nextStage": _as_int(row.get("next_stage")),
                "nextStageName": str(row.get("next_stage_name") or "").strip(),
                "cdId": _as_int(row.get("cd_id")),
                "cmId": _as_int(row.get("cm_id")),
                "outwardId": _as_int(row.get("outward_id")),
                "reportNo": report_no,
                "supplierDcNo": supplier_dc,
                "date": str(row.get("date_disp") or "").strip(),
                "supplierName": str(row.get("supplier_name") or "").strip(),
                "partNo": str(row.get("part_no") or "").strip(),
                "partName": str(row.get("part_name") or "").strip(),
                "lotNo": str(row.get("lot_no") or "").strip(),
                "process": str(row.get("process_desc") or "").strip(),
                "qty": _as_int(row.get("qty")),
                "kgQty": float(row.get("kg_qty") or 0),
                "offeredQty": _as_int(row.get("offered_qty")),
                "returnPath": build_return_path(qd_id),
                "printPath": f"{build_return_path(qd_id)}/print",
                "inwardPath": f"/inward?dc={report_no}" if report_no else "",
                "dcPath": _build_dc_path(report_no) if report_no else "",
                "dcOpenQty": int(bal.get("openQty") or 0),
                "dcOpenKg": float(bal.get("openKg") or 0),
                "inwardStatus": str(bal.get("inwardStatus") or "full"),
            }
        )
    return out


def list_op_stages() -> List[Dict[str, Any]]:
    """Active operation stages for QA Next Stage (ERP osList)."""
    rows = fetch_all(
        """
        SELECT OS_ID AS id, TRIM(OS_NAME) AS name
        FROM comp_opstages
        WHERE OS_ID IS NOT NULL
          AND OS_ActiveYN = 'Y'
        ORDER BY OS_ID
        """
    ) or []
    return [
        {"id": int(r["id"]), "name": str(r.get("name") or "").strip()}
        for r in rows
        if int(r.get("id") or 0) > 0 and str(r.get("name") or "").strip()
    ]


def _parse_line_recv(raw: Dict[str, Any], *, label: str = "line") -> Dict[str, Any]:
    outward_cd_id = _as_int(raw.get("cdId"), name=f"{label} cdId")
    if outward_cd_id <= 0:
        raise ValueError(f"{label}: outward line is required")
    recv_nos = _as_int(raw.get("receiveQty"), name=f"{label} receive qty")
    recv_kg = _as_float(raw.get("receiveKg") or 0, name=f"{label} receive kg")
    sf_nos = _as_int(raw.get("sfQty") or 0, name=f"{label} SF rejection qty")
    sf_kg_v = _as_float(raw.get("sfKg") or 0, name=f"{label} SF rejection kg")
    scrap_nos = _as_int(raw.get("scrapQty") or 0, name=f"{label} scrap qty")
    scrap_kg_v = _as_float(raw.get("scrapKg") or 0, name=f"{label} scrap kg")
    if recv_nos < 0 or sf_nos < 0 or scrap_nos < 0:
        raise ValueError(f"{label}: quantities cannot be negative")
    if recv_kg < 0 or sf_kg_v < 0 or scrap_kg_v < 0:
        raise ValueError(f"{label}: kilogram quantities cannot be negative")
    if recv_nos == 0 and sf_nos == 0 and scrap_nos == 0:
        raise ValueError(f"{label}: enter receive or scrap quantity")

    # Lot inward remarks (CD_REMARKS) vs QA remarks (QD_REMARKS) — separate fields.
    remarks = str(raw.get("remarks") or "").strip()
    qa_remarks = str(raw.get("qaRemarks") or raw.get("qdRemarks") or "").strip()
    if recv_nos > 0:
        qa_nos = recv_nos
        qa_kg = recv_kg
        qa_status = str(raw.get("qaStatus") or raw.get("qdStatus") or "").strip().upper()
        next_stage = _as_int(
            raw.get("nextStage") or raw.get("qdNextStage") or 0,
            name=f"{label} next stage",
        )
        # Empty / P = receive only; on-the-spot QA is optional.
        if not qa_status or qa_status == "P":
            qa_status = "P"
            next_stage = 0
        elif qa_status not in (_QA_STATUS_ACCEPTED, _QA_STATUS_DISPOSITION):
            raise ValueError(f"{label}: select QA status (ACCEPTED or QA Disposition)")
        elif qa_status == _QA_STATUS_ACCEPTED and next_stage <= 0:
            raise ValueError(f"{label}: Next Stage is required when ACCEPTED")
        elif qa_status == _QA_STATUS_DISPOSITION:
            next_stage = 0
        if qa_status == _QA_STATUS_ACCEPTED and not qa_remarks:
            qa_remarks = "accepted"
        elif qa_status == _QA_STATUS_DISPOSITION and not qa_remarks:
            raise ValueError(f"{label}: QA remarks are required")
    else:
        qa_nos = 0
        qa_kg = 0.0
        qa_status = "P"
        next_stage = 0

    bins_raw = raw.get("binsCount")
    if bins_raw is None or bins_raw == "":
        raise ValueError(f"{label}: enter the number of bins")
    bins_count = _clamp_bins_count(bins_raw, label=f"{label} bins")

    return {
        "cdId": outward_cd_id,
        "receiveQty": recv_nos,
        "receiveKg": recv_kg,
        "sfQty": sf_nos,
        "sfKg": sf_kg_v,
        "scrapQty": scrap_nos,
        "scrapKg": scrap_kg_v,
        "qaReceivedQty": qa_nos,
        "qaReceivedKg": qa_kg,
        "qaStatus": qa_status,
        "nextStage": next_stage,
        "remarks": remarks or None,
        "qaRemarks": qa_remarks or None,
        "binsCount": bins_count,
    }


def _increase_stage_stock(
    cursor: Any, comp_id: int, plant_id: int, stage_id: int, qty: int
) -> None:
    """ERP updateComponentStock movement I — insert or increment comp_stock."""
    if qty <= 0:
        return
    cursor.execute(
        """
        SELECT CS_ID, CS_QTY
        FROM comp_stock
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        FOR UPDATE
        """,
        (comp_id, plant_id, stage_id),
    )
    row = cursor.fetchone()
    if row:
        current = int(float(row.get("CS_QTY") or 0))
        cursor.execute(
            "UPDATE comp_stock SET CS_QTY = %s WHERE CS_ID = %s",
            (current + qty, row["CS_ID"]),
        )
        return
    cursor.execute(
        """
        INSERT INTO comp_stock (CS_COMPID, CS_PLANTID, CS_SUPPLIERID, CS_STAGEID, CS_QTY)
        VALUES (%s, %s, 0, %s, %s)
        """,
        (comp_id, plant_id, stage_id, qty),
    )


def _upsert_lot_stock_after_qa(
    cursor: Any,
    *,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    received_qty: int,
    next_stage: int,
    offered_qty: int,
) -> None:
    """ERP assignComponentLotStock + suspense (offered − received)."""
    cursor.execute(
        """
        SELECT *
        FROM comp_lotstock
        WHERE CL_LOTNO = %s
        FOR UPDATE
        """,
        (lot_no,),
    )
    row = cursor.fetchone()
    suspense_add = max(0, int(offered_qty) - int(received_qty))
    if not row:
        fg = received_qty if next_stage == FG_STAGE_ID else 0
        cursor.execute(
            """
            INSERT INTO comp_lotstock (
                CL_PLANTID, CL_SUPPLIERID, CL_COMPID, CL_LOTNO,
                CL_PRODUCTION, CL_FG, CL_SCRAP, CL_ADJUSTMENT, CL_DESPATCH,
                CL_TOTAL, CL_SUSPENSE
            ) VALUES (
                %s, 0, %s, %s,
                %s, %s, 0, 0, 0,
                %s, %s
            )
            """,
            (
                plant_id,
                comp_id,
                lot_no,
                received_qty,
                fg,
                received_qty,
                suspense_add,
            ),
        )
        return

    production = int(row.get("CL_PRODUCTION") or 0)
    adjustment = int(row.get("CL_ADJUSTMENT") or 0)
    scrap = int(row.get("CL_SCRAP") or 0)
    despatch = int(row.get("CL_DESPATCH") or 0)
    fg = int(row.get("CL_FG") or 0)
    suspense = int(row.get("CL_SUSPENSE") or 0) + suspense_add
    if next_stage == FG_STAGE_ID:
        fg += received_qty
    total = (production + adjustment) - (scrap + despatch)
    if total < 0:
        total = 0
    cursor.execute(
        """
        UPDATE comp_lotstock
        SET CL_FG = %s, CL_TOTAL = %s, CL_SUSPENSE = %s
        WHERE CL_LOTNO = %s
        """,
        (fg, total, suspense, lot_no),
    )


def _safe_report_basename(name: str) -> str:
    base = os.path.basename(str(name or "").strip()) or "supplier-report"
    base = re.sub(r"[^\w.\-]+", "_", base).strip("._") or "supplier-report"
    return base[:120]


def _supplier_report_dir() -> str:
    try:
        from flask import current_app

        path = str(current_app.config.get("SUPPLIER_REPORT_DIR") or "").strip()
    except RuntimeError:
        path = ""
    if not path:
        path = os.path.join(os.getcwd(), "supplier-reports")
    os.makedirs(path, exist_ok=True)
    return path


def _save_supplier_report(
    *,
    cm_id: int,
    file_bytes: bytes,
    original_name: str,
) -> str:
    if not file_bytes:
        raise ValueError("Supplier report file is empty")
    if len(file_bytes) > _SUPPLIER_REPORT_MAX_BYTES:
        raise ValueError("Supplier report must be 1 MB or smaller")
    stored = f"CDrw_{int(cm_id)}_{_safe_report_basename(original_name)}"
    dest = os.path.join(_supplier_report_dir(), stored)
    with open(dest, "wb") as fh:
        fh.write(file_bytes)
    return stored


def _outward_line_part(cursor: Any, outward_cd_id: int) -> Tuple[int, str]:
    cursor.execute(
        """
        SELECT d.CD_COMPID AS comp_id, TRIM(c.CO_PARTNO) AS part_no
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        WHERE d.CD_ID = %s
          AND om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
        LIMIT 1
        """,
        (outward_cd_id,),
    )
    row = cursor.fetchone()
    if not row:
        raise ValueError(f"Outward line {outward_cd_id} not found")
    return _as_int(row.get("comp_id")), str(row.get("part_no") or "").strip()


def _book_one_line_locked(
    cursor: Any,
    *,
    parsed: Dict[str, Any],
    on: date,
    uid: int,
    supplier_report: Optional[str] = None,
    supplier_dc_no: Optional[str] = None,
) -> Dict[str, Any]:
    outward_cd_id = int(parsed["cdId"])
    recv_nos = int(parsed["receiveQty"])
    recv_kg = float(parsed["receiveKg"])
    sf_nos = int(parsed["sfQty"])
    sf_kg_v = float(parsed["sfKg"])
    scrap_nos = int(parsed["scrapQty"])
    scrap_kg_v = float(parsed["scrapKg"])
    qa_nos = int(parsed["qaReceivedQty"])
    qa_kg = float(parsed["qaReceivedKg"])
    qa_status = str(parsed["qaStatus"])
    next_stage = int(parsed["nextStage"])
    bins_count = _clamp_bins_count(parsed.get("binsCount"), label="bins")
    note = parsed.get("remarks")
    qa_note = parsed.get("qaRemarks")
    # ERP ``cmReportNo`` is the typed Supplier DC Number — not our outward DC/.
    supplier_dc = _normalize_supplier_dc_no(supplier_dc_no)

    cursor.execute(
        """
        SELECT
            d.CD_ID AS cd_id,
            d.CD_COMPID AS comp_id,
            d.CD_LOTNO AS lot_no,
            d.CD_OPSTAGE AS stage_id,
            d.CD_MTYPE AS m_type,
            d.CD_QTY AS qty,
            d.CD_KGQTY AS kg_qty,
            om.CM_REPORTNO AS report_no,
            om.CM_SUPPLIERID AS supplier_id,
            om.CM_PLANT AS plant_id,
            om.CM_DELIVERPLANT AS deliver_plant_id,
            om.CM_EWAYBILLSTATUS AS eway_status,
            TRIM(c.CO_PARTNO) AS part_no
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        WHERE d.CD_ID = %s
          AND om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
        FOR UPDATE
        """,
        (outward_cd_id,),
    )
    line = cursor.fetchone()
    if not line:
        raise ValueError(f"Outward line {outward_cd_id} not found")
    eway_status = str(line.get("eway_status") or "").strip().upper()
    if eway_status != "SS":
        rn = str(line.get("report_no") or "").strip()
        label = _dispatch_hold_status_label(eway_status)
        raise ValueError(f"DC {rn} is not dispatched yet (status {label}).")

    part_no = str(line.get("part_no") or "").strip() or f"line {outward_cd_id}"
    sent_qty = int(float(line.get("qty") or 0))
    sent_kg = float(line.get("kg_qty") or 0)
    used_qty, used_kg = _consumed_for_line_locked(cursor, outward_cd_id)
    open_qty = sent_qty - used_qty
    open_kg = sent_kg - used_kg

    take_nos = recv_nos + sf_nos + scrap_nos
    take_kg = recv_kg + sf_kg_v + scrap_kg_v
    if take_nos > open_qty:
        raise ValueError(
            f"{part_no}: sum of receive and scrap ({take_nos}) "
            f"exceeds open balance ({open_qty})"
        )
    if open_kg >= 0 and take_kg > open_kg + 0.0005:
        raise ValueError(
            f"{part_no}: sum of kg quantities ({take_kg}) exceeds open kg ({round(open_kg, 3)})"
        )

    outward_report_no = str(line.get("report_no") or "").strip()
    supplier_id = _as_int(line.get("supplier_id"))
    plant_id = _as_int(line.get("plant_id"))
    deliver_plant_id = _as_int(line.get("deliver_plant_id"))
    # ERP inwardSuppComponents sets cmPlant + cmDeliverPLANT to the plant filter
    # (outward deliver plant). Pending QA lists also key off CM_Plant.
    recv_plant = deliver_plant_id if deliver_plant_id > 0 else plant_id
    comp_id = _as_int(line.get("comp_id"))
    lot_no = str(line.get("lot_no") or "").strip()
    stage_id = _as_int(line.get("stage_id"))
    m_type = _as_int(line.get("m_type"))

    cursor.execute(
        """
        INSERT INTO comp_inwardmaster (
            CM_REPORTNO, CM_DATE, CM_SUPPLIERID, CM_PO, CM_PLANT,
            CM_RECEIVEPLANT, CM_MOVEMENT, CM_INSPECTIONYN,
            CM_TOTALDCVALUE, CM_TOTALDCWT, CM_EWAYBILLSTATUS,
            CM_SECURITYID, CM_CREATEDBY, CM_CREATEDDATE, CM_LASTUPDATEDBY,
            CM_DISPATCHPLANT, CM_DELIVERPLANT, CPM_CUSTDRW1
        ) VALUES (
            %s, %s, %s, NULL, %s,
            0, 'I', 'N',
            0, 0, NULL,
            0, %s, %s, %s,
            0, %s, %s
        )
        """,
        (
            supplier_dc,
            on,
            supplier_id,
            recv_plant,
            uid,
            on,
            uid,
            recv_plant,
            supplier_report,
        ),
    )
    cm_id = int(cursor.lastrowid)

    cursor.execute(
        """
        INSERT INTO comp_inwarddetails (
            CD_CMID, CD_COMPID, CD_LOTNO, CD_TARGETDT, CD_QTY, CD_KGQTY,
            CD_KGQTYVALUE, CD_FINISHTYPE, CD_OPSTAGE, CD_MTYPE,
            CD_OUTWARDID, CD_SOURCE, CD_SRC, CD_REMARKS, CD_LASTUPDATEDBY
        ) VALUES (
            %s, %s, %s, NULL, %s, %s,
            0, 0, %s, %s,
            %s, 'C', %s, %s, %s
        )
        """,
        (
            cm_id,
            comp_id,
            lot_no,
            recv_nos,
            recv_kg,
            stage_id,
            m_type,
            outward_cd_id,
            CT_SOURCE_SUPPLIER_DC,
            note,
            uid,
        ),
    )
    inward_cd_id = int(cursor.lastrowid)

    # ERP updatePendingQA: ACCEPTED → rework C; Disposition → rework Y.
    # Pending receive (updateQADetails) leaves QD_RECEIVEDQTY / QD_QTYKG at 0.
    if qa_status == _QA_STATUS_ACCEPTED:
        qa_rework = "C"
        qa_next = next_stage
        qa_recv_nos = qa_nos
        qa_recv_kg = qa_kg
    elif qa_status == _QA_STATUS_DISPOSITION:
        qa_rework = "Y"
        qa_next = 0
        qa_recv_nos = qa_nos
        qa_recv_kg = qa_kg
    else:
        qa_rework = "P"
        qa_next = 0
        qa_recv_nos = 0
        qa_recv_kg = 0.0

    cursor.execute(
        """
        INSERT INTO qa_details (
            QD_CMID, QD_CRID, QD_DATE, QD_NEXTSTAGE, QD_OFFEREDQTY, QD_PDID,
            QD_QTYKG, QD_RECEIVEDQTY, QD_REJTYPE, QD_REWORK, QD_SOURCE, QD_STATUS,
            QD_REMARKS, QD_LASTUPDATEDBY
        ) VALUES (
            %s, 0, %s, %s, %s, 0,
            %s, %s, 0, %s, %s, %s,
            %s, %s
        )
        """,
        (
            cm_id,
            on,
            qa_next,
            recv_nos,
            qa_recv_kg,
            qa_recv_nos,
            qa_rework,
            QD_SOURCE_SUPPLIER_DC,
            qa_status,
            qa_note,
            uid,
        ),
    )
    qd_id = int(cursor.lastrowid)

    # Same plant ERP uses on scrap / SF / stock after inward (cmPlant = recv plant).
    stock_plant = recv_plant
    now_ts = datetime.now()

    if qa_status == _QA_STATUS_ACCEPTED and qa_nos > 0:
        if qa_next <= 0:
            raise ValueError(f"{part_no}: Stage not found.")
        fg_flag = "Y" if qa_next == FG_STAGE_ID else "N"
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'I', %s,
                %s, %s, %s, %s,
                %s, %s, 0, %s, 0,
                %s, %s, %s
            )
            """,
            (
                stock_plant,
                comp_id,
                qa_nos,
                stage_id,
                qa_next,
                fg_flag,
                QD_SOURCE_SUPPLIER_DC,
                lot_no,
                inward_cd_id,
                qd_id,
                now_ts,
                uid,
                now_ts,
            ),
        )
        _increase_stage_stock(cursor, comp_id, stock_plant, qa_next, qa_nos)
        _upsert_lot_stock_after_qa(
            cursor,
            plant_id=stock_plant,
            comp_id=comp_id,
            lot_no=lot_no,
            received_qty=qa_nos,
            next_stage=qa_next,
            offered_qty=recv_nos,
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )
    elif qa_status == _QA_STATUS_DISPOSITION:
        # ERP updatePendingQA R path: move offered qty to pending disposition.
        cursor.execute(
            """
            INSERT INTO comp_rejectdetails (
                CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                CR_SRC, CR_STATUS
            ) VALUES (
                %s, %s, %s, %s, %s, 0,
                %s, 0, %s, %s, %s, %s, 'Q',
                %s, 'P'
            )
            """,
            (
                cm_id,
                comp_id,
                on,
                uid,
                lot_no,
                stage_id,
                stock_plant,
                qd_id,
                recv_nos,
                qa_kg,
                QD_SOURCE_SUPPLIER_DC,
            ),
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )

    if sf_nos > 0 or sf_kg_v > 0:
        cursor.execute(
            """
            INSERT INTO comp_rejectdetails (
                CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                CR_SRC, CR_STATUS
            ) VALUES (
                %s, %s, %s, %s, %s, 0,
                %s, 0, %s, 0, %s, %s, 'S',
                %s, 'P'
            )
            """,
            (
                cm_id,
                comp_id,
                on,
                uid,
                lot_no,
                stage_id,
                recv_plant,
                sf_nos,
                sf_kg_v,
                CR_SRC_SUPPLIER_SF,
            ),
        )

    if scrap_nos > 0 or scrap_kg_v > 0:
        cursor.execute(
            """
            INSERT INTO comp_scrapdetails (
                SD_COMPID, SD_DATE, SD_LastUpdatedBy, SD_LOTNO, SD_MOVEMENT, SD_MTID,
                SD_OPSTAGE, SD_PLANTID, SD_QTY, SD_QTYKG, SD_REFNO, SD_SOURCE, SD_SRC,
                SD_SUPPLIER
            ) VALUES (
                %s, %s, %s, %s, 'I', %s,
                %s, %s, %s, %s, %s, 'S', %s,
                %s
            )
            """,
            (
                comp_id,
                on,
                uid,
                lot_no,
                m_type,
                stage_id,
                recv_plant,
                scrap_nos,
                scrap_kg_v,
                cm_id,
                CT_SOURCE_SUPPLIER_DC,
                supplier_id,
            ),
        )

    _save_return_bins(cursor, qd_id, bins_count)

    return {
        "qdId": qd_id,
        "cdId": inward_cd_id,
        "cmId": cm_id,
        "outwardId": outward_cd_id,
        # App navigation key = outward DC; ERP field = supplierDcNo.
        "reportNo": outward_report_no,
        "supplierDcNo": supplier_dc,
        "partNo": part_no,
        "lotNo": lot_no,
        "receiveQty": recv_nos,
        "receiveKg": recv_kg,
        "qaReceivedQty": qa_nos,
        "qaReceivedKg": qa_kg,
        "qaStatus": qa_status,
        "nextStage": qa_next,
        "binsCount": bins_count,
        "returnPath": build_return_path(qd_id),
        "printPath": f"{build_return_path(qd_id)}/print",
        "supplierReport": supplier_report or "",
    }


def receive_dc_line(
    *,
    cd_id: int,
    receive_qty: Any,
    receive_kg: Any = 0,
    sf_qty: Any = 0,
    sf_kg: Any = 0,
    scrap_qty: Any = 0,
    scrap_kg: Any = 0,
    remarks: Any = "",
    qa_remarks: Any = "",
    qa_received_qty: Any = None,
    qa_received_kg: Any = None,
    qa_status: Any = None,
    next_stage: Any = None,
    bins_count: Any = None,
    recv_date: Any = None,
    user_id: int = 0,
    supplier_dc_no: Any = None,
    supplier_report_bytes: Optional[bytes] = None,
    supplier_report_name: str = "",
) -> Dict[str, Any]:
    """Book one partial (or full) receive against an outward detail line."""
    parsed = _parse_line_recv(
        {
            "cdId": cd_id,
            "receiveQty": receive_qty,
            "receiveKg": receive_kg,
            "sfQty": sf_qty,
            "sfKg": sf_kg,
            "scrapQty": scrap_qty,
            "scrapKg": scrap_kg,
            "remarks": remarks,
            "qaRemarks": qa_remarks,
            "qaReceivedQty": qa_received_qty,
            "qaReceivedKg": qa_received_kg,
            "qaStatus": qa_status,
            "nextStage": next_stage,
            "binsCount": bins_count,
        }
    )
    on = _as_date(recv_date, default=_today())
    if on > _today():
        raise ValueError("Receive date cannot be in the future")
    uid = int(user_id or 0)
    if _outward_line_is_internal(cd_id):
        return receive_internal_line(
            cd_id=cd_id,
            receive_qty=receive_qty,
            receive_kg=receive_kg,
            remarks=remarks,
            qa_remarks=qa_remarks,
            qa_status=qa_status,
            next_stage=next_stage,
            bins_count=bins_count,
            recv_date=recv_date,
            user_id=uid,
        )
    supplier_dc = _normalize_supplier_dc_no(supplier_dc_no)

    with get_cursor() as cursor:
        result = _book_one_line_locked(
            cursor,
            parsed=parsed,
            on=on,
            uid=uid,
            supplier_dc_no=supplier_dc,
        )
        if supplier_report_bytes:
            stored = _save_supplier_report(
                cm_id=int(result["cmId"]),
                file_bytes=supplier_report_bytes,
                original_name=supplier_report_name,
            )
            cursor.execute(
                "UPDATE comp_inwardmaster SET CPM_CUSTDRW1 = %s WHERE CM_ID = %s",
                (stored, int(result["cmId"])),
            )
            result["supplierReport"] = stored
    return result


def receive_dc_batch(
    *,
    lines: Sequence[Dict[str, Any]],
    recv_date: Any = None,
    user_id: int = 0,
    supplier_dc_no: Any = None,
    part_reports: Optional[Dict[int, Tuple[bytes, str]]] = None,
    supplier_report_bytes: Optional[bytes] = None,
    supplier_report_name: str = "",
) -> Dict[str, Any]:
    """Book several open lines on one DC; one supplier report file per component (part)."""
    if not lines:
        raise ValueError("Select at least one part to receive")

    first_cd = 0
    try:
        first_cd = int((lines[0] or {}).get("cdId") or 0)
    except (TypeError, ValueError, AttributeError):
        first_cd = 0
    if first_cd > 0 and _outward_line_is_internal(first_cd):
        return receive_internal_batch(
            lines=lines, recv_date=recv_date, user_id=user_id
        )

    reports: Dict[int, Tuple[bytes, str]] = dict(part_reports or {})
    supplier_dc = _normalize_supplier_dc_no(supplier_dc_no)

    parsed_lines = [
        _parse_line_recv(raw, label=f"Part {idx + 1}")
        for idx, raw in enumerate(lines)
    ]
    # Same outward line twice would double-book.
    seen: set[int] = set()
    for p in parsed_lines:
        cid = int(p["cdId"])
        if cid in seen:
            raise ValueError("Duplicate part line in the receive batch")
        seen.add(cid)

    on = _as_date(recv_date, default=_today())
    if on > _today():
        raise ValueError("Receive date cannot be in the future")
    uid = int(user_id or 0)

    with get_cursor() as cursor:
        if not reports and supplier_report_bytes:
            legacy_blob = (supplier_report_bytes, supplier_report_name)
            comp_ids: set[int] = set()
            for p in parsed_lines:
                comp_id, _ = _outward_line_part(cursor, int(p["cdId"]))
                if comp_id > 0:
                    comp_ids.add(comp_id)
            for comp_id in comp_ids:
                reports[comp_id] = legacy_blob

        receipts: List[Dict[str, Any]] = []
        stored_by_comp: Dict[int, str] = {}
        for p in parsed_lines:
            outward_cd_id = int(p["cdId"])
            comp_id, _part_no = _outward_line_part(cursor, outward_cd_id)
            if comp_id in stored_by_comp:
                stored = stored_by_comp[comp_id]
                receipt = _book_one_line_locked(
                    cursor,
                    parsed=p,
                    on=on,
                    uid=uid,
                    supplier_report=stored or None,
                    supplier_dc_no=supplier_dc,
                )
                receipt["supplierReport"] = stored
            else:
                payload = reports.get(comp_id)
                receipt = _book_one_line_locked(
                    cursor,
                    parsed=p,
                    on=on,
                    uid=uid,
                    supplier_report=None,
                    supplier_dc_no=supplier_dc,
                )
                if payload and payload[0]:
                    stored = _save_supplier_report(
                        cm_id=int(receipt["cmId"]),
                        file_bytes=payload[0],
                        original_name=payload[1],
                    )
                    stored_by_comp[comp_id] = stored
                    cursor.execute(
                        "UPDATE comp_inwardmaster SET CPM_CUSTDRW1 = %s WHERE CM_ID = %s",
                        (stored, int(receipt["cmId"])),
                    )
                    receipt["supplierReport"] = stored
                else:
                    stored_by_comp[comp_id] = ""
                    receipt["supplierReport"] = ""
            receipts.append(receipt)

    first_report = receipts[0].get("supplierReport") or ""
    return {
        "reportNo": receipts[0].get("reportNo") or "",
        "supplierDcNo": receipts[0].get("supplierDcNo") or supplier_dc,
        "supplierReport": first_report,
        "count": len(receipts),
        "receipts": receipts,
        "printPath": receipts[0]["printPath"],
    }


def _complete_pending_qa_locked(
    cursor: Any,
    qd_id: int,
    *,
    qa_status: Any,
    next_stage: Any = None,
    qa_remarks: Any = "",
    user_id: int = 0,
    qa_received_qty: Any = None,
    qa_received_kg: Any = None,
) -> Dict[str, Any]:
    """ERP ``updatePendingQA`` against an existing pending supplier inward QR."""
    qid = _as_int(qd_id, name="qdId")
    if qid <= 0:
        raise ValueError("Return QR id is required")

    status = str(qa_status or "").strip().upper()
    if status not in (_QA_STATUS_ACCEPTED, _QA_STATUS_DISPOSITION):
        raise ValueError("Select QA status (ACCEPTED or QA Disposition)")
    remarks = str(qa_remarks or "").strip()
    if not remarks:
        raise ValueError("QA remarks are required")
    stage = _as_int(next_stage or 0, name="next stage")
    if status == _QA_STATUS_ACCEPTED and stage <= 0:
        raise ValueError("Next Stage is required when ACCEPTED")
    if status == _QA_STATUS_DISPOSITION:
        stage = 0

    uid = int(user_id or 0)
    on = _today()
    now_ts = datetime.now()

    cursor.execute(
        """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty,
            q.QD_QTYKG AS qd_kg,
            q.QD_SOURCE AS qd_source,
            i.CD_ID AS cd_id,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            i.CD_LOTNO AS lot_no,
            i.CD_OPSTAGE AS stage_id,
            i.CD_COMPID AS comp_id,
            i.CD_OutwardId AS outward_id,
            im.CM_ID AS cm_id,
            im.CM_REPORTNO AS supplier_dc_no,
            om.CM_REPORTNO AS outward_report_no,
            im.CM_PLANT AS plant_id,
            im.CM_DELIVERPLANT AS deliver_plant_id,
            TRIM(c.CO_PARTNO) AS part_no
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN components c ON c.CO_ID = i.CD_COMPID
        LEFT JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        LEFT JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        WHERE q.QD_ID = %s
          AND im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE IN (%s, %s)
        FOR UPDATE
        """,
        (qid, QD_SOURCE_SUPPLIER_DC, QD_SOURCE_INTERNAL),
    )
    row = cursor.fetchone()
    if not row:
        raise ValueError(f"Return {qid} not found")

    current = str(row.get("qa_status") or "").strip().upper()
    if current != "P":
        raise ValueError(
            f"QR {qid} is already QA'd "
            f"({ 'ACCEPTED' if current == _QA_STATUS_ACCEPTED else 'Disposition' if current == _QA_STATUS_DISPOSITION else current or 'unknown' })"
        )

    part_no = str(row.get("part_no") or "").strip() or f"QR {qid}"
    offered = _as_int(row.get("offered_qty") or row.get("qty"))
    if offered <= 0:
        offered = _as_int(row.get("qty"))
    # Pending receive leaves QD_QTYKG=0; kg lives on the inward detail (ERP).
    kg_qty = float(row.get("kg_qty") or row.get("qd_kg") or 0)
    cm_id = _as_int(row.get("cm_id"))
    cd_id = _as_int(row.get("cd_id"))
    comp_id = _as_int(row.get("comp_id"))
    lot_no = str(row.get("lot_no") or "").strip()
    op_stage = _as_int(row.get("stage_id"))
    plant_id = _as_int(row.get("plant_id"))
    deliver_plant = _as_int(row.get("deliver_plant_id"))
    # ERP Component QA form posts plantId = CM_Plant (QA list filter).
    stock_plant = plant_id if plant_id > 0 else deliver_plant
    supplier_dc = str(row.get("supplier_dc_no") or "").strip()
    report_no = str(row.get("outward_report_no") or "").strip() or supplier_dc

    internal = _as_int(row.get("qd_source")) == QD_SOURCE_INTERNAL
    qa_recv_nos = offered
    qa_recv_kg = kg_qty
    if internal:
        # ERP internal QA form lets the inspector enter received quantity and kg.
        if qa_received_qty is not None and str(qa_received_qty).strip() != "":
            qa_recv_nos = _as_int(qa_received_qty, name="received qty")
            if qa_recv_nos < 0:
                raise ValueError(f"{part_no}: received quantity cannot be negative")
            if qa_recv_nos > offered:
                raise ValueError(
                    f"{part_no}: received quantity ({qa_recv_nos}) exceeds offered quantity ({offered})"
                )
        if qa_received_kg is not None and str(qa_received_kg).strip() != "":
            qa_recv_kg = _as_float(qa_received_kg, name="received kg")
            if qa_recv_kg < 0:
                raise ValueError(f"{part_no}: received kg cannot be negative")

    if status == _QA_STATUS_ACCEPTED:
        qa_rework = "C"
        qa_next = stage
    else:
        qa_rework = "Y"
        qa_next = 0

    # ERP internal QA (pendingQASTList.jsp) has no qdSource field, so the
    # submitted source is 0. The stored QA row keeps QD_SOURCE=18.
    posted_source = 0 if internal else (
        _as_int(row.get("qd_source")) or QD_SOURCE_SUPPLIER_DC
    )
    qa_date = now_ts if internal else on

    cursor.execute(
        """
        UPDATE qa_details
        SET QD_STATUS = %s,
            QD_REWORK = %s,
            QD_NEXTSTAGE = %s,
            QD_RECEIVEDQTY = %s,
            QD_QTYKG = %s,
            QD_REMARKS = %s,
            QD_LASTUPDATEDBY = %s,
            QD_DATE = %s
        WHERE QD_ID = %s
          AND QD_STATUS = 'P'
        """,
        (
            status,
            qa_rework,
            qa_next,
            qa_recv_nos,
            qa_recv_kg,
            remarks,
            uid,
            qa_date,
            qid,
        ),
    )
    if cursor.rowcount != 1:
        raise ValueError(f"QR {qid} could not be updated (already completed?)")

    if status == _QA_STATUS_ACCEPTED and (qa_recv_nos > 0 or internal):
        if qa_next <= 0:
            raise ValueError(f"{part_no}: Stage not found.")
        fg_flag = "Y" if qa_next == FG_STAGE_ID else "N"
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'I', %s,
                %s, %s, %s, %s,
                %s, %s, 0, %s, 0,
                %s, %s, %s
            )
            """,
            (
                stock_plant,
                comp_id,
                qa_recv_nos,
                op_stage,
                qa_next,
                fg_flag,
                posted_source,
                lot_no,
                cd_id,
                qid,
                now_ts,
                uid,
                now_ts,
            ),
        )
        _increase_stage_stock(cursor, comp_id, stock_plant, qa_next, qa_recv_nos)
        _upsert_lot_stock_after_qa(
            cursor,
            plant_id=stock_plant,
            comp_id=comp_id,
            lot_no=lot_no,
            received_qty=qa_recv_nos,
            next_stage=qa_next,
            offered_qty=offered,
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )
    elif status == _QA_STATUS_DISPOSITION:
        cursor.execute(
            """
            INSERT INTO comp_rejectdetails (
                CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                CR_SRC, CR_STATUS
            ) VALUES (
                %s, %s, %s, %s, %s, 0,
                %s, 0, %s, %s, %s, %s, 'Q',
                %s, 'P'
            )
            """,
            (
                cm_id,
                comp_id,
                now_ts if internal else on,
                uid,
                lot_no,
                op_stage,
                stock_plant,
                qid,
                offered,
                qa_recv_kg if internal else kg_qty,
                posted_source,
            ),
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )

    return {
        "qdId": qid,
        "qaStatus": status,
        "nextStage": stage if status == _QA_STATUS_ACCEPTED else 0,
        "offeredQty": offered,
        "receivedQty": qa_recv_nos,
        "reportNo": report_no,
        "supplierDcNo": supplier_dc,
        "partNo": part_no,
        "lotNo": lot_no,
        "returnPath": build_return_path(qid),
        "printPath": f"{build_return_path(qid)}/print",
        "qaRemarks": remarks,
    }


def complete_pending_qa(
    qd_id: int,
    *,
    qa_status: Any,
    next_stage: Any = None,
    qa_remarks: Any = "",
    user_id: int = 0,
    qa_received_qty: Any = None,
    qa_received_kg: Any = None,
) -> Dict[str, Any]:
    """Finish QA on an already-booked receive-only receipt (ERP updatePendingQA).

    Requires ``QD_STATUS='P'`` and supplier or internal QA source. Does not
    re-insert inward master/detail — only updates ``qa_details`` and applies
    A/R stock side effects.
    """
    with get_cursor() as cursor:
        return _complete_pending_qa_locked(
            cursor,
            qd_id,
            qa_status=qa_status,
            next_stage=next_stage,
            qa_remarks=qa_remarks,
            user_id=user_id,
            qa_received_qty=qa_received_qty,
            qa_received_kg=qa_received_kg,
        )


_RETURN_RECEIPT_SELECT = """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty,
            q.QD_RECEIVEDQTY AS received_qty,
            q.QD_NEXTSTAGE AS next_stage,
            q.QD_SOURCE AS qd_source,
            i.CD_ID AS cd_id,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            i.CD_LOTNO AS lot_no,
            i.CD_OutwardId AS outward_id,
            i.CD_OPSTAGE AS stage_id,
            i.CD_REMARKS AS remarks,
            i.CD_COMPID AS comp_id,
            im.CM_ID AS cm_id,
            im.CM_REPORTNO AS supplier_dc_no,
            om.CM_REPORTNO AS outward_report_no,
            DATE_FORMAT(im.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
            im.CM_SUPPLIERID AS supplier_id,
            im.CM_PLANT AS plant_id,
            im.CM_DELIVERPLANT AS deliver_plant_id,
            im.CM_RECEIVEPLANT AS receive_plant_id,
            TRIM(COALESCE(s.SS_Name, '')) AS supplier_name,
            TRIM(COALESCE(fp.PM_Name, '')) AS from_plant_name,
            TRIM(COALESCE(tp.PM_Name, '')) AS to_plant_name,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            TRIM(COALESCE(os.OS_Name, '')) AS process_desc,
            TRIM(COALESCE(ns.OS_Name, '')) AS next_stage_name
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN components c ON c.CO_ID = i.CD_COMPID
        LEFT JOIN supplier s ON s.SS_Id = im.CM_SUPPLIERID
        LEFT JOIN plantmaster tp ON tp.PM_Id = im.CM_PLANT
        LEFT JOIN plantmaster fp ON fp.PM_Id = im.CM_RECEIVEPLANT
        LEFT JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        LEFT JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        LEFT JOIN comp_opstages os ON os.OS_Id = i.CD_OPSTAGE
        LEFT JOIN comp_opstages ns ON ns.OS_Id = q.QD_NEXTSTAGE
"""


def _return_receipt_from_row(
    row: Dict[str, Any], *, bins_count: Optional[int] = None
) -> Dict[str, Any]:
    qid = _as_int(row.get("qd_id"))
    supplier_dc = str(row.get("supplier_dc_no") or "").strip()
    report_no = str(row.get("outward_report_no") or "").strip() or supplier_dc
    internal = _as_int(row.get("qd_source")) == QD_SOURCE_INTERNAL or _as_int(
        row.get("supplier_id")
    ) == 0
    from_name = str(row.get("from_plant_name") or "").strip()
    to_name = str(row.get("to_plant_name") or "").strip()
    supplier_name = str(row.get("supplier_name") or "").strip()
    if internal:
        supplier_name = f"{from_name} → {to_name}".strip(" →") or supplier_name
    count = int(bins_count) if bins_count is not None else None
    if count is None:
        count = _bins_for_qd_ids([qid]).get(qid, 1)
    count = max(1, min(int(count or 1), _MAX_RETURN_TAG_COPIES))
    return {
        "qdId": qid,
        "qaStatus": str(row.get("qa_status") or "").strip(),
        "offeredQty": _as_int(row.get("offered_qty")),
        "receivedQty": _as_int(row.get("received_qty")),
        "nextStage": _as_int(row.get("next_stage")),
        "nextStageName": str(row.get("next_stage_name") or "").strip(),
        "cdId": _as_int(row.get("cd_id")),
        "cmId": _as_int(row.get("cm_id")),
        "outwardId": _as_int(row.get("outward_id")),
        "compId": _as_int(row.get("comp_id")),
        "reportNo": report_no,
        "supplierDcNo": supplier_dc,
        "dcPath": _build_dc_path(report_no) if report_no else "",
        "inwardPath": f"/inward?dc={report_no}" if report_no else "",
        "date": str(row.get("date_disp") or "").strip(),
        "supplierId": _as_int(row.get("supplier_id")),
        "supplierName": supplier_name,
        "internal": internal,
        "kind": "internal" if internal else "supplier",
        "fromPlantName": from_name,
        "toPlantName": to_name,
        "plantId": _as_int(row.get("plant_id")),
        "deliverPlantId": _as_int(row.get("deliver_plant_id")),
        "partNo": str(row.get("part_no") or "").strip(),
        "partName": str(row.get("part_name") or "").strip(),
        "lotNo": str(row.get("lot_no") or "").strip(),
        "stageId": _as_int(row.get("stage_id")),
        "process": str(row.get("process_desc") or "").strip(),
        "qty": _as_int(row.get("qty")),
        "kgQty": float(row.get("kg_qty") or 0),
        "remarks": str(row.get("remarks") or "").strip(),
        "binsCount": count,
        "returnPath": build_return_path(qid),
        "printPath": f"{build_return_path(qid)}/print",
    }


def return_receipt_exists(qd_id: int) -> bool:
    """Cheap existence check for QR PNG (full receipt join not needed)."""
    qid = _as_int(qd_id, name="qdId")
    if qid <= 0:
        return False
    row = fetch_one(
        """
        SELECT q.QD_ID AS qd_id
        FROM qa_details q
        WHERE q.QD_ID = %s
          AND q.QD_CRID = 0
          AND q.QD_SOURCE IN (%s, %s)
        LIMIT 1
        """,
        (qid, QD_SOURCE_SUPPLIER_DC, QD_SOURCE_INTERNAL),
    )
    return bool(row)


def get_return_receipt(qd_id: int) -> Dict[str, Any]:
    """Load an inward receipt for view/print (supplier source 3 or internal 18)."""
    qid = _as_int(qd_id, name="qdId")
    if qid <= 0:
        raise ValueError("Return QR id is required")
    row = fetch_one(
        _RETURN_RECEIPT_SELECT
        + """
        WHERE q.QD_ID = %s
          AND im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE IN (%s, %s)
        LIMIT 1
        """,
        (qid, QD_SOURCE_SUPPLIER_DC, QD_SOURCE_INTERNAL),
    )
    if not row:
        raise ValueError(f"Return {qid} not found")
    return _return_receipt_from_row(row)


def get_return_receipts(qd_ids: list[int]) -> list[Dict[str, Any]]:
    """Load many return receipts in one query (preserves request order)."""
    ids: list[int] = []
    seen: set[int] = set()
    for raw in qd_ids or []:
        qid = _as_int(raw)
        if qid <= 0 or qid in seen:
            continue
        seen.add(qid)
        ids.append(qid)
    if not ids:
        return []
    placeholders = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        _RETURN_RECEIPT_SELECT
        + f"""
        WHERE q.QD_ID IN ({placeholders})
          AND im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE IN (%s, %s)
        """,
        (*ids, QD_SOURCE_SUPPLIER_DC, QD_SOURCE_INTERNAL),
    )
    bins_map = _bins_for_qd_ids(ids)
    by_id: Dict[int, Dict[str, Any]] = {}
    for row in rows or []:
        qid = _as_int(row.get("qd_id"))
        if qid <= 0 or qid in by_id:
            continue
        by_id[qid] = _return_receipt_from_row(
            row, bins_count=bins_map.get(qid, 1)
        )
    missing = [qid for qid in ids if qid not in by_id]
    if missing:
        raise ValueError(f"Return {missing[0]} not found")
    return [by_id[qid] for qid in ids]


def return_tag_copies(
    qd_ids: Sequence[int], *, bins: Optional[int] = None
) -> Dict[str, Any]:
    """Expand return receipts into print pages — one page per bin (like bin tags)."""
    receipts = get_return_receipts(list(qd_ids))
    pages: List[Dict[str, Any]] = []
    for receipt in receipts:
        if bins is not None:
            count = _clamp_bins_count(bins, label="Bins")
        else:
            count = _clamp_bins_count(receipt.get("binsCount") or 1, label="Bins")
        for index in range(1, count + 1):
            pages.append(
                {
                    "receipt": receipt,
                    "index": index,
                    "total": count,
                }
            )
    if not pages:
        raise ValueError("No QR ids")
    return {"receipts": receipts, "pages": pages}


# ── Internal stock transfer inward (ERP iwComponentList / updateIWCompStock) ──

_INTERNAL_LINE_SELECT = """
SELECT
    d.CD_ID AS cd_id,
    d.CD_CMID AS cm_id,
    om.CM_REPORTNO AS report_no,
    DATE_FORMAT(om.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
    om.CM_PLANT AS plant_id,
    om.CM_RECEIVEPLANT AS receive_plant_id,
    om.CM_SUPPLIERID AS supplier_id,
    TRIM(COALESCE(fr.PM_Name, '')) AS from_plant_name,
    TRIM(COALESCE(sh.PM_Name, '')) AS to_plant_name,
    d.CD_COMPID AS comp_id,
    TRIM(c.CO_PARTNO) AS part_no,
    TRIM(c.CO_PARTNAME) AS part_name,
    d.CD_LOTNO AS lot_no,
    d.CD_OPSTAGE AS stage_id,
    d.CD_MTYPE AS m_type,
    d.CD_FINISHTYPE AS finish_type,
    d.CD_QTY AS qty,
    d.CD_KGQTY AS kg_qty,
    '' AS target_disp,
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
INNER JOIN plantmaster fr ON fr.PM_Id = om.CM_PLANT
INNER JOIN plantmaster sh ON sh.PM_Id = om.CM_RECEIVEPLANT
LEFT JOIN plating ON PL_Id = c.CO_Electroplating
LEFT JOIN micron ON MI_Id = c.CO_Micron
LEFT JOIN finishtype ON FT_Id = c.CO_Finish
LEFT JOIN comp_opstages ON OS_Id = d.CD_OPSTAGE
WHERE om.CM_MOVEMENT = 'O'
  AND d.CD_SOURCE = 'C'
  AND om.CM_SUPPLIERID = 0
  AND om.CM_REPORTNO LIKE 'INT/%%'
"""

_INTERNAL_UNRECEIVED_SQL = """
NOT EXISTS (
    SELECT 1
    FROM comp_inwarddetails i
    INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
    WHERE i.CD_OUTWARDID = d.CD_ID
      AND im.CM_MOVEMENT = 'I'
      AND i.CD_SOURCE = 'C'
)
"""


def _internal_line_payload(row: Dict[str, Any], *, received: bool) -> Dict[str, Any]:
    sent_qty = int(float(row.get("qty") or 0))
    sent_kg = float(row.get("kg_qty") or 0)
    from_name = str(row.get("from_plant_name") or "").strip()
    to_name = str(row.get("to_plant_name") or "").strip()
    report_no = str(row.get("report_no") or "").strip()
    open_qty = 0 if received else sent_qty
    open_kg = 0.0 if received else sent_kg
    recv_qty = sent_qty if received else 0
    recv_kg = sent_kg if received else 0.0
    return {
        "cdId": _as_int(row.get("cd_id")),
        "cmId": _as_int(row.get("cm_id")),
        "reportNo": report_no,
        "path": _build_dc_path(report_no) if report_no else "",
        "inwardPath": f"/inward?dc={report_no}" if report_no else "",
        "date": str(row.get("date_disp") or "").strip(),
        "plantId": _as_int(row.get("plant_id")),
        "deliverPlantId": _as_int(row.get("receive_plant_id")),
        "receivePlantId": _as_int(row.get("receive_plant_id")),
        "supplierId": 0,
        "supplierName": f"{from_name} → {to_name}".strip(" →"),
        "fromPlantName": from_name,
        "toPlantName": to_name,
        "compId": _as_int(row.get("comp_id")),
        "partNo": str(row.get("part_no") or "").strip(),
        "partName": str(row.get("part_name") or "").strip(),
        "lotNo": str(row.get("lot_no") or "").strip(),
        "stageId": _as_int(row.get("stage_id")),
        "process": str(row.get("process_desc") or "").strip(),
        "materialType": _as_int(row.get("m_type")),
        "sentQty": sent_qty,
        "sentKg": sent_kg,
        "receivedQty": recv_qty,
        "receivedKg": round(recv_kg, 3),
        "openQty": open_qty,
        "openKg": round(open_kg, 3),
        "targetDate": "",
        "internal": True,
        "kind": "internal",
    }


def _received_outward_ids(line_ids: Sequence[int]) -> set[int]:
    ids = [int(i) for i in line_ids if int(i) > 0]
    if not ids:
        return set()
    ph = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"""
        SELECT DISTINCT i.CD_OUTWARDID AS outward_id
        FROM comp_inwarddetails i
        INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
        WHERE im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND i.CD_OUTWARDID IN ({ph})
        """,
        tuple(ids),
    ) or []
    return {_as_int(r.get("outward_id")) for r in rows if _as_int(r.get("outward_id")) > 0}


def list_pending_internal_lines(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    report_no: Optional[str] = None,
    plant_id: Optional[int] = None,
    limit: int = 2000,
) -> List[Dict[str, Any]]:
    """Internal outward lines with no inward receipt yet (ERP pending stock).

    ERP lists every unreceived line for the receiving unit, from all months,
    so the day and month filters do not hide older pending lines.
    """
    from .outward_dc import resolve_internal_outward_no

    rn = resolve_internal_outward_no(report_no) if report_no else ""
    params: List[Any] = []
    sql = _INTERNAL_LINE_SELECT + " AND " + _INTERNAL_UNRECEIVED_SQL
    if rn:
        sql += " AND om.CM_REPORTNO = %s"
        params.append(rn)
    pid = _as_int(plant_id or 0)
    if pid > 0:
        sql += " AND om.CM_RECEIVEPLANT = %s"
        params.append(pid)
    sql += " ORDER BY om.CM_DATE DESC, om.CM_ID DESC, d.CD_ID ASC LIMIT %s"
    params.append(max(int(limit), 2000 if month_scope or not cm_date else int(limit)))
    rows = fetch_all(sql, tuple(params)) or []
    return [_internal_line_payload(row, received=False) for row in rows]


def get_internal_open_lines(report_no: str) -> Dict[str, Any]:
    from .outward_dc import resolve_internal_outward_no

    rn = _normalize_dc_report_no(report_no)
    if not rn or not _is_internal_report_no(rn):
        raise ValueError("Transfer number is required")
    rn = resolve_internal_outward_no(rn)
    all_rows = fetch_all(
        _INTERNAL_LINE_SELECT + " AND om.CM_REPORTNO = %s ORDER BY d.CD_ID ASC",
        (rn,),
    ) or []
    if not all_rows:
        raise ValueError(f"Transfer {rn} not found")
    received = _received_outward_ids([_as_int(r.get("cd_id")) for r in all_rows])
    all_lines = [
        _internal_line_payload(r, received=_as_int(r.get("cd_id")) in received)
        for r in all_rows
    ]
    head = all_lines[0]
    return {
        "reportNo": rn,
        "supplierName": head.get("supplierName") or "",
        "supplierId": 0,
        "plantId": head.get("plantId") or 0,
        "deliverPlantId": head.get("deliverPlantId") or 0,
        "receivePlantId": head.get("receivePlantId") or 0,
        "fromPlantName": head.get("fromPlantName") or "",
        "toPlantName": head.get("toPlantName") or "",
        "returnPlantName": head.get("toPlantName") or "",
        "date": head.get("date") or "",
        "path": _build_dc_path(rn),
        "inwardPath": f"/inward?dc={rn}",
        "internal": True,
        "kind": "internal",
        "lines": all_lines,
        "openLines": [ln for ln in all_lines if int(ln.get("openQty") or 0) > 0],
        "stages": list_op_stages(),
    }


def _internal_receipt_row(row: Dict[str, Any], bins_map: Dict[int, int]) -> Dict[str, Any]:
    qd_id = _as_int(row.get("qd_id"))
    outward = str(row.get("outward_report_no") or "").strip()
    inward_no = str(row.get("supplier_dc_no") or "").strip()
    from_name = str(row.get("from_plant_name") or "").strip()
    to_name = str(row.get("to_plant_name") or "").strip()
    report_no = outward or inward_no
    return {
        "qdId": qd_id,
        "qaStatus": str(row.get("qa_status") or "").strip(),
        "nextStage": _as_int(row.get("next_stage")),
        "nextStageName": str(row.get("next_stage_name") or "").strip(),
        "cdId": _as_int(row.get("cd_id")),
        "cmId": _as_int(row.get("cm_id")),
        "outwardId": _as_int(row.get("outward_id")),
        "reportNo": report_no,
        "supplierDcNo": inward_no,
        "inwardReportNo": inward_no,
        "date": str(row.get("date_disp") or "").strip(),
        "supplierName": f"{from_name} → {to_name}".strip(" →"),
        "fromPlantName": from_name,
        "toPlantName": to_name,
        "partNo": str(row.get("part_no") or "").strip(),
        "partName": str(row.get("part_name") or "").strip(),
        "lotNo": str(row.get("lot_no") or "").strip(),
        "process": str(row.get("process_desc") or "").strip(),
        "qty": _as_int(row.get("qty")),
        "kgQty": float(row.get("kg_qty") or 0),
        "offeredQty": _as_int(row.get("offered_qty")),
        "binsCount": bins_map.get(qd_id, 1),
        "returnPath": build_return_path(qd_id),
        "printPath": f"{build_return_path(qd_id)}/print",
        "inwardPath": f"/inward?dc={report_no}" if report_no else "",
        "dcPath": _build_dc_path(report_no) if report_no else "",
        "internal": True,
        "kind": "internal",
    }


_INTERNAL_RECEIPT_SELECT = """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_STATUS AS qa_status,
            q.QD_OFFEREDQTY AS offered_qty,
            q.QD_NEXTSTAGE AS next_stage,
            i.CD_ID AS cd_id,
            i.CD_QTY AS qty,
            i.CD_KGQTY AS kg_qty,
            i.CD_LOTNO AS lot_no,
            i.CD_OutwardId AS outward_id,
            i.CD_OPSTAGE AS stage_id,
            im.CM_ID AS cm_id,
            im.CM_REPORTNO AS supplier_dc_no,
            om.CM_REPORTNO AS outward_report_no,
            DATE_FORMAT(im.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
            im.CM_SUPPLIERID AS supplier_id,
            TRIM(COALESCE(fp.PM_Name, '')) AS from_plant_name,
            TRIM(COALESCE(tp.PM_Name, '')) AS to_plant_name,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            TRIM(COALESCE(os.OS_Name, '')) AS process_desc,
            TRIM(COALESCE(ns.OS_Name, '')) AS next_stage_name
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN components c ON c.CO_ID = i.CD_COMPID
        LEFT JOIN plantmaster tp ON tp.PM_Id = im.CM_PLANT
        LEFT JOIN plantmaster fp ON fp.PM_Id = im.CM_RECEIVEPLANT
        LEFT JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        LEFT JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        LEFT JOIN comp_opstages os ON os.OS_Id = i.CD_OPSTAGE
        LEFT JOIN comp_opstages ns ON ns.OS_Id = q.QD_NEXTSTAGE
        WHERE im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
          AND q.QD_CRID = 0
          AND q.QD_SOURCE = %s
"""


def list_receipts_for_internal(report_no: str) -> List[Dict[str, Any]]:
    from .outward_dc import resolve_internal_outward_no

    rn = _normalize_dc_report_no(report_no)
    if not rn or not _is_internal_report_no(rn):
        raise ValueError("Transfer number is required")
    rn = resolve_internal_outward_no(rn)
    rows = fetch_all(
        _INTERNAL_RECEIPT_SELECT
        + """
          AND (
            om.CM_REPORTNO = %s
            OR im.CM_REPORTNO = %s
          )
        ORDER BY im.CM_DATE ASC, q.QD_ID ASC
        """,
        (QD_SOURCE_INTERNAL, rn, rn),
    ) or []
    bins_map = _bins_for_qd_ids([_as_int(r.get("qd_id")) for r in rows])
    return [_internal_receipt_row(row, bins_map) for row in rows]


def _internal_inward_status(report_nos: Sequence[str]) -> Dict[str, Dict[str, Any]]:
    rns = []
    seen: set[str] = set()
    for raw in report_nos or []:
        rn = _normalize_dc_report_no(str(raw or "").strip())
        if rn and rn not in seen:
            seen.add(rn)
            rns.append(rn)
    if not rns:
        return {}
    ph = ", ".join(["%s"] * len(rns))
    lines = fetch_all(
        f"""
        SELECT d.CD_ID AS cd_id, om.CM_REPORTNO AS report_no, d.CD_QTY AS qty, d.CD_KGQTY AS kg_qty
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        WHERE om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
          AND om.CM_REPORTNO IN ({ph})
        """,
        tuple(rns),
    ) or []
    received = _received_outward_ids([_as_int(r.get("cd_id")) for r in lines])
    out: Dict[str, Dict[str, Any]] = {
        rn: {"openQty": 0, "openKg": 0.0, "inwardStatus": "full", "openLines": 0, "lineCount": 0}
        for rn in rns
    }
    for row in lines:
        rn = str(row.get("report_no") or "").strip()
        if rn not in out:
            continue
        out[rn]["lineCount"] = int(out[rn]["lineCount"]) + 1
        if _as_int(row.get("cd_id")) not in received:
            out[rn]["openLines"] = int(out[rn]["openLines"]) + 1
            out[rn]["openQty"] = int(out[rn]["openQty"]) + int(float(row.get("qty") or 0))
            out[rn]["openKg"] = float(out[rn]["openKg"]) + float(row.get("kg_qty") or 0)
    for bal in out.values():
        bal["openKg"] = round(float(bal["openKg"]), 3)
        bal["inwardStatus"] = "partial" if int(bal["openLines"]) > 0 else "full"
    return out


def list_posted_internal_receipts(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    limit: int = 120,
) -> List[Dict[str, Any]]:
    params: List[Any] = [QD_SOURCE_INTERNAL]
    sql = _INTERNAL_RECEIPT_SELECT
    if cm_date:
        day = date.fromisoformat(str(cm_date)[:10])
        start, end = _date_window(day, month_scope=month_scope)
        sql += " AND im.CM_DATE >= %s AND im.CM_DATE < %s"
        params.extend([start.isoformat(), end.isoformat()])
    # Return every receipt in the selected range. A row limit cut off the
    # older transfers of the month once they were grouped into cards.
    sql += " ORDER BY im.CM_DATE DESC, q.QD_ID DESC"
    rows = fetch_all(sql, tuple(params)) or []
    bins_map = _bins_for_qd_ids([_as_int(r.get("qd_id")) for r in rows])
    report_nos = [
        str(r.get("outward_report_no") or r.get("supplier_dc_no") or "").strip()
        for r in rows
    ]
    balances = _internal_inward_status(report_nos)
    out: List[Dict[str, Any]] = []
    for row in rows:
        payload = _internal_receipt_row(row, bins_map)
        bal = balances.get(payload["reportNo"]) or {
            "openQty": 0,
            "openKg": 0.0,
            "inwardStatus": "full",
        }
        payload["dcOpenQty"] = int(bal.get("openQty") or 0)
        payload["dcOpenKg"] = float(bal.get("openKg") or 0)
        payload["inwardStatus"] = str(bal.get("inwardStatus") or "full")
        out.append(payload)
    return out


def _outward_line_is_internal(cd_id: Any) -> bool:
    oid = _as_int(cd_id or 0)
    if oid <= 0:
        return False
    row = fetch_one(
        """
        SELECT om.CM_SUPPLIERID AS supplier_id, om.CM_REPORTNO AS report_no
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        WHERE d.CD_ID = %s AND om.CM_MOVEMENT = 'O' AND d.CD_SOURCE = 'C'
        LIMIT 1
        """,
        (oid,),
    )
    if not row:
        return False
    return _as_int(row.get("supplier_id")) == 0 or _is_internal_report_no(
        row.get("report_no")
    )


def _parse_internal_recv(raw: Dict[str, Any], *, label: str = "line") -> Dict[str, Any]:
    parsed = _parse_line_recv(raw, label=label)
    if int(parsed["receiveQty"]) <= 0:
        raise ValueError(f"{label}: receive quantity is required")
    if int(parsed["sfQty"]) or int(parsed["scrapQty"]) or float(parsed["sfKg"]) or float(
        parsed["scrapKg"]
    ):
        raise ValueError(f"{label}: scrap is not used on internal transfers")
    return parsed


def _book_internal_line_locked(
    cursor: Any,
    *,
    parsed: Dict[str, Any],
    on: date,
    uid: int,
) -> Dict[str, Any]:
    from .outward_dc import _allocate_report_no

    outward_cd_id = int(parsed["cdId"])
    recv_nos = int(parsed["receiveQty"])
    recv_kg = float(parsed["receiveKg"])
    qa_nos = int(parsed["qaReceivedQty"])
    qa_kg = float(parsed["qaReceivedKg"])
    qa_status = str(parsed["qaStatus"])
    next_stage = int(parsed["nextStage"])
    bins_count = _clamp_bins_count(parsed.get("binsCount"), label="bins")
    note = parsed.get("remarks") or ""
    qa_note = parsed.get("qaRemarks")
    # ERP CompInwardMaster @PrePersist stores today's date on internal inward.
    on = _today()
    now_ts = datetime.now()

    cursor.execute(
        """
        SELECT
            d.CD_ID AS cd_id,
            d.CD_COMPID AS comp_id,
            d.CD_LOTNO AS lot_no,
            d.CD_OPSTAGE AS stage_id,
            d.CD_MTYPE AS m_type,
            d.CD_FINISHTYPE AS finish_type,
            d.CD_QTY AS qty,
            d.CD_KGQTY AS kg_qty,
            om.CM_REPORTNO AS report_no,
            om.CM_SUPPLIERID AS supplier_id,
            om.CM_PLANT AS plant_id,
            om.CM_RECEIVEPLANT AS receive_plant_id,
            TRIM(c.CO_PARTNO) AS part_no
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        WHERE d.CD_ID = %s
          AND om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
        FOR UPDATE
        """,
        (outward_cd_id,),
    )
    line = cursor.fetchone()
    if not line:
        raise ValueError(f"Outward line {outward_cd_id} not found")
    if _as_int(line.get("supplier_id")) != 0 or not _is_internal_report_no(
        line.get("report_no")
    ):
        raise ValueError("That line is not an internal stock transfer")

    part_no = str(line.get("part_no") or "").strip() or f"line {outward_cd_id}"
    sent_qty = int(float(line.get("qty") or 0))
    sent_kg = float(line.get("kg_qty") or 0)
    if recv_nos > sent_qty:
        raise ValueError(
            f"{part_no}: receive quantity ({recv_nos}) exceeds sent quantity ({sent_qty})"
        )
    if sent_kg >= 0 and recv_kg > sent_kg + 0.0005:
        raise ValueError(
            f"{part_no}: receive kg ({recv_kg}) exceeds sent kg ({round(sent_kg, 3)})"
        )

    cursor.execute(
        """
        SELECT i.CD_ID AS cd_id
        FROM comp_inwarddetails i
        INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
        WHERE i.CD_OUTWARDID = %s
          AND im.CM_MOVEMENT = 'I'
          AND i.CD_SOURCE = 'C'
        LIMIT 1
        FOR UPDATE
        """,
        (outward_cd_id,),
    )
    if cursor.fetchone():
        raise ValueError(f"{part_no}: this transfer line is already received")

    send_plant = _as_int(line.get("plant_id"))
    recv_plant = _as_int(line.get("receive_plant_id"))
    if recv_plant <= 0:
        raise ValueError(f"{part_no}: receiving unit is missing")
    report_no = _allocate_report_no(cursor, recv_plant, on, "INT")
    outward_report_no = str(line.get("report_no") or "").strip()
    comp_id = _as_int(line.get("comp_id"))
    lot_no = str(line.get("lot_no") or "").strip()
    stage_id = _as_int(line.get("stage_id"))
    m_type = _as_int(line.get("m_type"))
    finish_type = _as_int(line.get("finish_type"))

    cursor.execute(
        """
        INSERT INTO comp_inwardmaster (
            CM_REPORTNO, CM_DATE, CM_SUPPLIERID, CM_PO, CM_PLANT,
            CM_RECEIVEPLANT, CM_MOVEMENT, CM_INSPECTIONYN,
            CM_TOTALDCVALUE, CM_TOTALDCWT, CM_EWAYBILLSTATUS,
            CM_SECURITYID, CM_CREATEDBY, CM_CREATEDDATE, CM_LASTUPDATEDBY,
            CM_DISPATCHPLANT, CM_DELIVERPLANT
        ) VALUES (
            %s, %s, 0, NULL, %s,
            %s, 'I', 'N',
            0, 0, NULL,
            0, %s, %s, %s,
            0, 0
        )
        """,
        (report_no, on, recv_plant, send_plant, uid, on, uid),
    )
    cm_id = int(cursor.lastrowid)

    cursor.execute(
        """
        INSERT INTO comp_inwarddetails (
            CD_CMID, CD_COMPID, CD_LOTNO, CD_TARGETDT, CD_QTY, CD_KGQTY,
            CD_KGQTYVALUE, CD_FINISHTYPE, CD_OPSTAGE, CD_MTYPE,
            CD_OUTWARDID, CD_SOURCE, CD_SRC, CD_REMARKS, CD_LASTUPDATEDBY
        ) VALUES (
            %s, %s, %s, NULL, %s, %s,
            0, %s, %s, %s,
            %s, 'C', %s, %s, %s
        )
        """,
        (
            cm_id,
            comp_id,
            lot_no,
            recv_nos,
            recv_kg,
            finish_type,
            stage_id,
            m_type,
            outward_cd_id,
            CT_SOURCE_INTERNAL,
            note,
            uid,
        ),
    )
    inward_cd_id = int(cursor.lastrowid)

    if qa_status == _QA_STATUS_ACCEPTED:
        qa_rework = "C"
        qa_next = next_stage
        qa_recv_nos = qa_nos
        qa_recv_kg = qa_kg
    elif qa_status == _QA_STATUS_DISPOSITION:
        qa_rework = "Y"
        qa_next = 0
        qa_recv_nos = qa_nos
        qa_recv_kg = qa_kg
    else:
        qa_rework = "P"
        qa_next = 0
        qa_recv_nos = 0
        qa_recv_kg = 0.0

    cursor.execute(
        """
        INSERT INTO qa_details (
            QD_CMID, QD_CRID, QD_DATE, QD_NEXTSTAGE, QD_OFFEREDQTY, QD_PDID,
            QD_QTYKG, QD_RECEIVEDQTY, QD_REJTYPE, QD_REWORK, QD_SOURCE, QD_STATUS,
            QD_REMARKS, QD_LASTUPDATEDBY
        ) VALUES (
            %s, 0, %s, %s, %s, 0,
            %s, %s, 0, %s, %s, %s,
            %s, %s
        )
        """,
        (
            cm_id,
            now_ts,
            qa_next,
            recv_nos,
            qa_recv_kg,
            qa_recv_nos,
            qa_rework,
            QD_SOURCE_INTERNAL,
            qa_status,
            qa_note,
            uid,
        ),
    )
    qd_id = int(cursor.lastrowid)

    if qa_status == _QA_STATUS_ACCEPTED and qa_nos > 0:
        if qa_next <= 0:
            raise ValueError(f"{part_no}: Stage not found.")
        fg_flag = "Y" if qa_next == FG_STAGE_ID else "N"
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'I', %s,
                %s, %s, %s, %s,
                %s, %s, 0, %s, 0,
                %s, %s, %s
            )
            """,
            (
                recv_plant,
                comp_id,
                qa_nos,
                stage_id,
                qa_next,
                fg_flag,
                0,
                lot_no,
                inward_cd_id,
                qd_id,
                now_ts,
                uid,
                now_ts,
            ),
        )
        _increase_stage_stock(cursor, comp_id, recv_plant, qa_next, qa_nos)
        _upsert_lot_stock_after_qa(
            cursor,
            plant_id=recv_plant,
            comp_id=comp_id,
            lot_no=lot_no,
            received_qty=qa_nos,
            next_stage=qa_next,
            offered_qty=recv_nos,
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )
    elif qa_status == _QA_STATUS_DISPOSITION:
        cursor.execute(
            """
            INSERT INTO comp_rejectdetails (
                CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                CR_SRC, CR_STATUS
            ) VALUES (
                %s, %s, %s, %s, %s, 0,
                %s, 0, %s, %s, %s, %s, 'Q',
                %s, 'P'
            )
            """,
            (
                cm_id,
                comp_id,
                now_ts,
                uid,
                lot_no,
                stage_id,
                recv_plant,
                qd_id,
                recv_nos,
                qa_kg,
                0,
            ),
        )
        cursor.execute(
            "UPDATE comp_inwardmaster SET CM_INSPECTIONYN = 'Y' WHERE CM_ID = %s",
            (cm_id,),
        )

    _save_return_bins(cursor, qd_id, bins_count)
    return {
        "qdId": qd_id,
        "cdId": inward_cd_id,
        "cmId": cm_id,
        "outwardId": outward_cd_id,
        "reportNo": outward_report_no,
        "supplierDcNo": report_no,
        "inwardReportNo": report_no,
        "partNo": part_no,
        "lotNo": lot_no,
        "receiveQty": recv_nos,
        "receiveKg": recv_kg,
        "qaReceivedQty": qa_nos,
        "qaReceivedKg": qa_kg,
        "qaStatus": qa_status,
        "nextStage": qa_next,
        "binsCount": bins_count,
        "returnPath": build_return_path(qd_id),
        "printPath": f"{build_return_path(qd_id)}/print",
        "internal": True,
        "kind": "internal",
    }


def receive_internal_line(
    *,
    cd_id: int,
    receive_qty: Any,
    receive_kg: Any = 0,
    remarks: Any = "",
    qa_remarks: Any = "",
    qa_status: Any = None,
    next_stage: Any = None,
    bins_count: Any = None,
    recv_date: Any = None,
    user_id: int = 0,
) -> Dict[str, Any]:
    parsed = _parse_internal_recv(
        {
            "cdId": cd_id,
            "receiveQty": receive_qty,
            "receiveKg": receive_kg,
            "sfQty": 0,
            "sfKg": 0,
            "scrapQty": 0,
            "scrapKg": 0,
            "remarks": remarks,
            "qaRemarks": qa_remarks,
            "qaStatus": qa_status,
            "nextStage": next_stage,
            "binsCount": bins_count,
        }
    )
    on = _as_date(recv_date, default=_today())
    if on > _today():
        raise ValueError("Receive date cannot be in the future")
    with get_cursor() as cursor:
        return _book_internal_line_locked(
            cursor, parsed=parsed, on=on, uid=int(user_id or 0)
        )


def receive_internal_batch(
    *,
    lines: Sequence[Dict[str, Any]],
    recv_date: Any = None,
    user_id: int = 0,
) -> Dict[str, Any]:
    if not lines:
        raise ValueError("Select at least one part to receive")
    parsed_lines = [
        _parse_internal_recv(raw, label=f"Part {idx + 1}")
        for idx, raw in enumerate(lines)
    ]
    seen: set[int] = set()
    for p in parsed_lines:
        cid = int(p["cdId"])
        if cid in seen:
            raise ValueError("Duplicate part line in the receive batch")
        seen.add(cid)
    on = _as_date(recv_date, default=_today())
    if on > _today():
        raise ValueError("Receive date cannot be in the future")
    uid = int(user_id or 0)
    with get_cursor() as cursor:
        receipts = [
            _book_internal_line_locked(cursor, parsed=p, on=on, uid=uid)
            for p in parsed_lines
        ]
    return {
        "reportNo": receipts[0].get("reportNo") or "",
        "supplierDcNo": receipts[0].get("inwardReportNo") or "",
        "inwardReportNo": receipts[0].get("inwardReportNo") or "",
        "count": len(receipts),
        "receipts": receipts,
        "printPath": receipts[0]["printPath"],
        "internal": True,
        "kind": "internal",
    }
