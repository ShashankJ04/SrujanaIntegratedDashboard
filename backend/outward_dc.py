"""Shop-floor Component Outward DC — mirrors ERP updateOutwardComponentDetails.

Writes the same MySQL tables as the legacy form (comp_inwardmaster / details,
comp_transaction, comp_stock, rm_inventorynumber RN_TYPE='DC'). No ERP Java.
"""

from __future__ import annotations

import json
import re
import threading
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .bin_cards import fiscal_year_label, get_bin_card_by_token
from .db import execute, execute_insert, fetch_all, fetch_one, get_cursor
from .dpr_qr_util import get_app_port_for_qr, get_machine_ip_for_qr

FG_STAGE_ID = 6
CT_SOURCE_SUPPLIER_DC = 3
CT_SOURCE_INTERNAL = 18
_LN_RE = re.compile(r"^LN/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_DC_RE = re.compile(r"^DC/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_INT_RE = re.compile(r"^INT/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_BIN_PATH_RE = re.compile(r"/bin/([^/?#]+)", re.IGNORECASE)


def normalize_dc_report_no(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    # Path forms: /dc/DC/2/26-27/1 or encoded segment
    m = re.search(r"/dc/(.+)$", text, re.IGNORECASE)
    if m:
        text = m.group(1).strip().rstrip("/")
    try:
        from urllib.parse import unquote

        text = unquote(text)
    except Exception:
        pass
    text = text.strip()
    if _DC_RE.match(text):
        # Preserve ERP casing: DC/...
        parts = text.split("/")
        return f"DC/{parts[1]}/{parts[2]}/{parts[3]}"
    if _INT_RE.match(text):
        parts = text.split("/")
        return f"INT/{parts[1]}/{parts[2]}/{parts[3]}"
    return text


def is_dc_report_no(raw: Any) -> bool:
    return bool(_DC_RE.match(normalize_dc_report_no(raw)))


def is_internal_report_no(raw: Any) -> bool:
    return bool(_INT_RE.match(normalize_dc_report_no(raw)))


def is_transfer_report_no(raw: Any) -> bool:
    """Supplier DC or internal stock-transfer number."""
    return is_dc_report_no(raw) or is_internal_report_no(raw)


def resolve_internal_outward_no(raw: Any) -> str:
    """Map an internal inward receipt number to the outward transfer it received.

    Internal receipts get their own INT number at the receiving unit. That
    number has movement 'I', and its detail points at the outward line through
    CD_OUTWARDID. Outward INT numbers and other numbers are returned unchanged.
    """
    rn = normalize_dc_report_no(raw)
    if not rn or not is_internal_report_no(rn):
        return rn

    outward = fetch_one(
        """
        SELECT CM_REPORTNO AS report_no
        FROM comp_inwardmaster
        WHERE CM_REPORTNO = %s AND CM_MOVEMENT = 'O' AND CM_SUPPLIERID = 0
        LIMIT 1
        """,
        (rn,),
    )
    if outward:
        return rn
    linked = fetch_one(
        """
        SELECT om.CM_REPORTNO AS report_no
        FROM comp_inwardmaster im
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        INNER JOIN comp_inwarddetails od ON od.CD_ID = i.CD_OUTWARDID
        INNER JOIN comp_inwardmaster om
          ON om.CM_ID = od.CD_CMID AND om.CM_MOVEMENT = 'O'
        WHERE im.CM_REPORTNO = %s
          AND im.CM_MOVEMENT = 'I'
          AND im.CM_SUPPLIERID = 0
          AND om.CM_SUPPLIERID = 0
          AND om.CM_REPORTNO LIKE 'INT/%%'
        ORDER BY od.CD_ID
        LIMIT 1
        """,
        (rn,),
    )
    if linked and linked.get("report_no"):
        return normalize_dc_report_no(linked["report_no"])
    return rn


def build_dc_scan_url(config: Any, report_no: str) -> str:
    """Absolute LAN URL encoded in the DC report QR (same style as machine/bin)."""
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    rn = normalize_dc_report_no(report_no)
    # Keep slashes in the path so Flask <path:report_no> captures the full DC no.
    return f"http://{host}:{port}/dc/{rn}"


def build_dc_path(report_no: str) -> str:
    rn = normalize_dc_report_no(report_no)
    return f"/dc/{rn}"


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


def _money(value: float) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _round_dc_value(value: float) -> int:
    """ERP ``Math.round(kg * grade)`` for CD_KGQTYVALUE / CM_TOTALDCVALUE lines."""
    return int(Decimal(str(value)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def list_outward_options(*, include_fg: bool = False) -> Dict[str, Any]:
    """Suppliers, plants, stages for the compose form.

    Supplier DC matches ERP `compOutwardForm.htm` (FG stage 6 hidden).
    Internal stock transfer matches `compStockOutwardForm.htm` and includes FG.
    """
    suppliers = fetch_all(
        """
        SELECT SS_Id AS id, TRIM(SS_Name) AS name
        FROM supplier
        WHERE SS_Id IS NOT NULL AND SS_Id > 0
          AND ss_ActiveYN = 'Y'
          AND TRIM(COALESCE(SS_Name, '')) <> ''
        ORDER BY SS_Name
        """
    )
    plants = fetch_all(
        """
        SELECT PM_Id AS id, TRIM(PM_Name) AS name
        FROM plantmaster
        WHERE PM_Id IS NOT NULL AND PM_Id > 0
          AND PM_ActiveYN = 'Y'
        ORDER BY PM_Id
        """
    )
    if not plants:
        plants = [{"id": 1, "name": "Unit 1"}, {"id": 2, "name": "Unit 2"}]
    if include_fg:
        stages = fetch_all(
            """
            SELECT OS_ID AS id, TRIM(OS_NAME) AS name
            FROM comp_opstages
            WHERE OS_ID IS NOT NULL
              AND OS_ActiveYN = 'Y'
            ORDER BY OS_ID
            """
        )
    else:
        stages = fetch_all(
            """
            SELECT OS_ID AS id, TRIM(OS_NAME) AS name
            FROM comp_opstages
            WHERE OS_ID IS NOT NULL AND OS_ID <> %s
              AND OS_ActiveYN = 'Y'
            ORDER BY OS_ID
            """,
            (FG_STAGE_ID,),
        )
    return {
        "suppliers": [
            {"id": int(r["id"]), "name": str(r.get("name") or "").strip()}
            for r in suppliers
            if int(r.get("id") or 0) > 0
        ],
        "plants": [
            {
                "id": int(r["id"]),
                "name": str(r.get("name") or "").strip() or f"Unit {int(r['id'])}",
            }
            for r in plants
            if int(r.get("id") or 0) > 0
        ],
        "stages": [
            {"id": int(r["id"]), "name": str(r.get("name") or "").strip()}
            for r in stages
            if int(r.get("id") or 0) > 0 and str(r.get("name") or "").strip()
        ],
        "today": _today().isoformat(),
    }


def _grade_value(comp_id: int) -> float:
    row = fetch_one(
        """
        SELECT COALESCE(gr.gr_rate, 0) AS rate
        FROM components c
        LEFT JOIN components_tool ct
          ON c.CO_ID = ct.CT_COMPID AND ct.CT_ACTIVEYN = 'Y'
        LEFT JOIN materialmaster mm ON ct.CT_RMID = mm.mm_id
        LEFT JOIN (
            SELECT gr_gmid, gr_rate
            FROM graderate
            WHERE CURRENT_DATE BETWEEN gr_wefdate
              AND COALESCE(gr_wetdate, CURRENT_DATE + INTERVAL 1 DAY)
        ) gr ON gr.gr_gmid = mm.MM_gmId
        WHERE c.CO_ID = %s
        LIMIT 1
        """,
        (comp_id,),
    )
    return float(row.get("rate") or 0) if row else 0.0


def _material_type(comp_id: int) -> int:
    row = fetch_one(
        """
        SELECT COALESCE(MM_mtId, CO_MaterialTypeId, 0) AS mtype
        FROM components c
        LEFT JOIN components_tool ct
          ON c.CO_ID = ct.CT_COMPID AND ct.CT_ACTIVEYN = 'Y'
        LEFT JOIN materialmaster mm ON ct.CT_RMID = mm.mm_id
        WHERE c.CO_ID = %s
        LIMIT 1
        """,
        (comp_id,),
    )
    return int(row.get("mtype") or 0) if row else 0


def _lot_stage_offsets(stage_id: int) -> Tuple[int, int, int, int]:
    sid = int(stage_id)
    return (sid, sid + 100, sid + 200, sid + 300)


# ERP InventoryDaoImpl.getComponentLotStock subtracts quantity held by scheduled
# customer dispatch in status 2 (pre-Dispatch), 3 (PDIR Drafted),
# 4 (PDIR Submitted) and 5 (PDIR Approval). Statuses 6 and 7 are already
# recorded as outward movements in comp_transaction.
_RESERVED_DISPATCH_SQL = """
SELECT COALESCE(SUM(dl.DL_QTY), 0) AS qty
FROM scheduled_dispatchedlot dl
LEFT JOIN scheduled_customerdispatch sd ON dl.DL_SDID = sd.SD_ID
WHERE dl.DL_LOTNO = %s
  AND dl.DL_ACTIVEYN = 'Y'
  AND sd.SD_Status IN (2, 3, 4, 5)
"""


def _reserved_dispatch_qty(lot_no: str) -> float:
    row = fetch_one(_RESERVED_DISPATCH_SQL, (lot_no,))
    return float(row.get("qty") or 0) if row else 0.0


def lot_available_qty(comp_id: int, plant_id: int, stage_id: int, lot_no: str) -> int:
    """Mirror InventoryDaoImpl.getComponentLotStock (unlocked / read-only)."""
    stages = _lot_stage_offsets(stage_id)
    row = fetch_one(
        """
        SELECT COALESCE(SUM(
            CASE
                WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
            END
        ), 0) AS qty
        FROM comp_transaction
        WHERE CT_LOT_DC = %s
          AND CT_COMPID = %s
          AND CT_PLANTID = %s
          AND CT_NEXTSTAGE IN (%s, %s, %s, %s)
        """,
        (lot_no, comp_id, plant_id, *stages),
    )
    balance = float(row.get("qty") or 0) if row else 0.0
    if not row:
        return 0
    return max(0, int(balance - _reserved_dispatch_qty(lot_no)))


def _lot_available_qty_locked(
    cursor: Any, comp_id: int, plant_id: int, stage_id: int, lot_no: str
) -> int:
    """Final lot stock under row locks — serializes concurrent DC posts for this lot."""
    stages = _lot_stage_offsets(stage_id)
    # Lock every matching movement row so a second poster waits, then re-reads.
    cursor.execute(
        """
        SELECT
            CT_ID,
            CASE
                WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
                ELSE 0
            END AS net_qty
        FROM comp_transaction
        WHERE CT_LOT_DC = %s
          AND CT_COMPID = %s
          AND CT_PLANTID = %s
          AND CT_NEXTSTAGE IN (%s, %s, %s, %s)
        ORDER BY CT_ID
        FOR UPDATE
        """,
        (lot_no, comp_id, plant_id, *stages),
    )
    rows = cursor.fetchall() or []
    total = 0.0
    for row in rows:
        total += float(row.get("net_qty") or 0)

    # Read the scheduled-dispatch hold inside the same transaction and lock
    # those reservation rows, so the final check uses the ERP availability.
    cursor.execute(
        """
        SELECT dl.DL_QTY AS qty
        FROM scheduled_dispatchedlot dl
        LEFT JOIN scheduled_customerdispatch sd ON dl.DL_SDID = sd.SD_ID
        WHERE dl.DL_LOTNO = %s
          AND dl.DL_ACTIVEYN = 'Y'
          AND sd.SD_Status IN (2, 3, 4, 5)
        FOR UPDATE
        """,
        (lot_no,),
    )
    reserved = sum(float(row.get("qty") or 0) for row in (cursor.fetchall() or []))
    return max(0, int(total - reserved))


def _stages_with_qty_for_lot(
    comp_id: int,
    plant_id: int,
    lot_no: str,
    *,
    allow_fg: bool = False,
    subtract_reservations: bool = False,
) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            CASE
                WHEN CT_NEXTSTAGE >= 300 THEN CT_NEXTSTAGE - 300
                WHEN CT_NEXTSTAGE >= 200 THEN CT_NEXTSTAGE - 200
                WHEN CT_NEXTSTAGE >= 100 THEN CT_NEXTSTAGE - 100
                ELSE CT_NEXTSTAGE
            END AS stage_id,
            COALESCE(SUM(
                CASE
                    WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                    WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction
        WHERE CT_LOT_DC = %s
          AND CT_COMPID = %s
          AND CT_PLANTID = %s
        GROUP BY stage_id
        HAVING qty > 0
        ORDER BY stage_id
        """,
        (lot_no, comp_id, plant_id),
    )
    stage_names = {
        int(s["id"]): str(s.get("name") or "")
        for s in list_outward_options(include_fg=allow_fg)["stages"]
    }
    reserved = _reserved_dispatch_qty(lot_no) if subtract_reservations else 0.0
    out: List[Dict[str, Any]] = []
    for row in rows:
        sid = int(row.get("stage_id") or 0)
        qty = int(float(row.get("qty") or 0) - reserved)
        if sid <= 0 or qty <= 0:
            continue
        if sid == FG_STAGE_ID and not allow_fg:
            continue
        out.append(
            {
                "id": sid,
                "name": stage_names.get(sid) or f"Stage {sid}",
                "availableQty": qty,
            }
        )
    return out


def stages_with_qty_for_lot(
    comp_id: int, plant_id: int, lot_no: str
) -> List[Dict[str, Any]]:
    """Public wrapper for lot trail / stock snapshots by LN."""
    return _stages_with_qty_for_lot(comp_id, plant_id, lot_no)


def _component_for_lot(lot_no: str, plant_id: Optional[int] = None) -> Dict[str, Any]:
    params: List[Any] = [lot_no]
    plant_sql = ""
    if plant_id:
        plant_sql = " AND CT_PLANTID = %s"
        params.append(plant_id)
    row = fetch_one(
        f"""
        SELECT
            CT_COMPID AS comp_id,
            CT_PLANTID AS plant_id,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name
        FROM comp_transaction t
        INNER JOIN components c ON c.CO_ID = t.CT_COMPID
        WHERE t.CT_LOT_DC = %s
          {plant_sql}
        ORDER BY t.CT_DATE DESC, t.CT_ID DESC
        LIMIT 1
        """,
        tuple(params),
    )
    if not row:
        # Posted bin card / production_details fallback
        pd = fetch_one(
            """
            SELECT
                m.MCM_PLANTID AS plant_id,
                TRIM(b.lot_no) AS lot_no,
                TRIM(b.part_no) AS part_no,
                TRIM(COALESCE(c.CO_PARTNAME, '')) AS part_name,
                COALESCE(b.comp_id, c.CO_ID) AS comp_id
            FROM dpr_bin_cards b
            LEFT JOIN machinemaster m ON m.MCM_Id = b.machine_id
            LEFT JOIN components c
              ON TRIM(c.CO_PARTNO) = TRIM(b.part_no) AND c.CO_ACTIVEYN = 'Y'
            WHERE TRIM(b.lot_no) = %s AND b.status = 'posted'
            ORDER BY b.id DESC
            LIMIT 1
            """,
            (lot_no,),
        )
        if not pd or not pd.get("comp_id"):
            pd = fetch_one(
                """
                SELECT
                    pd.PD_PLANTID AS plant_id,
                    TRIM(pd.PD_LotNo) AS lot_no,
                    TRIM(c.CO_PARTNO) AS part_no,
                    TRIM(c.CO_PARTNAME) AS part_name,
                    c.CO_ID AS comp_id
                FROM production_details pd
                INNER JOIN scheduled_production sp ON sp.PS_ID = pd.PD_PSID
                INNER JOIN components c
                  ON c.CO_ID = sp.PS_ParentCompId AND c.CO_ACTIVEYN = 'Y'
                WHERE TRIM(pd.PD_LotNo) = %s
                ORDER BY pd.PD_ID DESC
                LIMIT 1
                """,
                (lot_no,),
            )
        if not pd or not pd.get("comp_id"):
            raise ValueError(f"Lot {lot_no} not found")
        row = pd
    return {
        "compId": int(row["comp_id"]),
        "plantId": int(row["plant_id"]),
        "partNo": str(row.get("part_no") or "").strip(),
        "partName": str(row.get("part_name") or "").strip(),
        "lotNo": lot_no,
    }


def _extract_lot_from_scan(raw: str) -> Tuple[str, Optional[int]]:
    """Return (lot_no, preferred_plant_id)."""
    text = str(raw or "").strip()
    if not text:
        raise ValueError("Scan or enter a lot number")

    bin_m = _BIN_PATH_RE.search(text)
    token = ""
    if bin_m:
        from urllib.parse import unquote

        token = unquote(bin_m.group(1)).strip()
    elif not text.startswith("http") and "/" not in text and len(text) >= 16:
        token = text

    if token:
        card = get_bin_card_by_token(token)
        if not card:
            raise ValueError("Unknown bin tag")
        lot = str(card.get("lotNo") or "").strip()
        if not lot:
            raise ValueError("That bin is not posted yet — no lot number")
        plant = None
        try:
            plant = int(card.get("plantId") or 0) or None
        except (TypeError, ValueError):
            plant = None
        return lot, plant

    # Bare LN or path containing LN/...
    ln_m = re.search(r"(LN/\d+/\d{2}-\d{2}/\d+)", text, re.IGNORECASE)
    if ln_m:
        parts = ln_m.group(1).split("/")
        lot = f"LN/{parts[1]}/{parts[2]}/{parts[3]}"
        return lot, int(parts[1])

    if _LN_RE.match(text):
        parts = text.split("/")
        return f"LN/{parts[1]}/{parts[2]}/{parts[3]}", int(parts[1])

    raise ValueError("Scan a lot QR, posted bin tag, or type an LN/… lot number")


def resolve_lot(
    scan_or_ln: str,
    *,
    stage_id: Optional[int] = None,
    plant_id: Optional[Any] = None,
    allow_fg: bool = False,
) -> Dict[str, Any]:
    """Resolve lot identity + available qty.

    When ``plant_id`` is provided (draft issue plant), stock is always read at
    that plant — same as ERP ``compOutwardForm`` which uses session ``info.plant``.
    The plant digit inside ``LN/{plant}/…`` is only a fallback for identity when
    no draft plant is selected.
    """
    lot_no, preferred_plant = _extract_lot_from_scan(scan_or_ln)
    requested_plant: Optional[int] = None
    if plant_id is not None and str(plant_id).strip() != "":
        requested_plant = _as_plant_id(plant_id)

    lookup_plant = requested_plant or preferred_plant
    try:
        info = _component_for_lot(lot_no, lookup_plant)
    except ValueError:
        if lookup_plant is None:
            raise
        # Lot may live at the draft plant under a different LN plant digit.
        info = _component_for_lot(lot_no, None)

    stock_plant = requested_plant or int(info["plantId"])
    stages = _stages_with_qty_for_lot(
        info["compId"],
        stock_plant,
        lot_no,
        allow_fg=allow_fg,
        subtract_reservations=True,
    )
    if not requested_plant and not stages:
        # No issuing unit has been chosen yet (scan from the list). The unit
        # digit in the lot number is where the lot was created, and the stock
        # can since have moved to another unit. Use the unit that holds it.
        plants = fetch_all(
            """
            SELECT CT_PLANTID AS plant_id, MAX(CT_ID) AS last_id
            FROM comp_transaction
            WHERE CT_LOT_DC = %s AND CT_COMPID = %s AND CT_PLANTID <> %s
            GROUP BY CT_PLANTID
            ORDER BY last_id DESC
            """,
            (lot_no, info["compId"], stock_plant),
        )
        for candidate in plants:
            candidate_plant = int(candidate.get("plant_id") or 0)
            if candidate_plant <= 0:
                continue
            candidate_stages = _stages_with_qty_for_lot(
                info["compId"],
                candidate_plant,
                lot_no,
                allow_fg=allow_fg,
                subtract_reservations=True,
            )
            if candidate_stages:
                stock_plant = candidate_plant
                stages = candidate_stages
                break
    if requested_plant and not stages:
        raise ValueError(f"No available stock for {lot_no}")
    if not requested_plant and not stages:
        raise ValueError(f"No available stock for {lot_no}")

    grade = _grade_value(info["compId"])
    mtype = _material_type(info["compId"])
    selected = None
    available = 0
    if stage_id:
        sid = int(stage_id)
        for s in stages:
            if s["id"] == sid:
                selected = s
                available = int(s["availableQty"])
                break
        if selected is None:
            available = lot_available_qty(
                info["compId"], stock_plant, sid, lot_no
            )
    elif len(stages) == 1:
        selected = stages[0]
        available = int(selected["availableQty"])

    return {
        **info,
        "plantId": stock_plant,
        "materialType": mtype,
        "currGradeValue": grade,
        "stages": stages,
        "stageId": selected["id"] if selected else (int(stage_id) if stage_id else None),
        "stageName": selected["name"] if selected else None,
        "availableQty": available,
        "suggestedKg": 0.0,
    }


_STAGE_NORM_SQL = """
CASE
    WHEN CT_NEXTSTAGE >= 300 THEN CT_NEXTSTAGE - 300
    WHEN CT_NEXTSTAGE >= 200 THEN CT_NEXTSTAGE - 200
    WHEN CT_NEXTSTAGE >= 100 THEN CT_NEXTSTAGE - 100
    ELSE CT_NEXTSTAGE
END
"""

_TXN_NET_SQL = """
CASE
    WHEN CT_MOVEMENT = 'I' THEN CT_QTY
    WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
    ELSE 0
END
"""


def _as_plant_id(plant_id: Any) -> int:
    try:
        pid = int(plant_id or 0)
    except (TypeError, ValueError):
        pid = 0
    if pid <= 0:
        raise ValueError("plantId is required")
    return pid


def list_stock_stages(plant_id: Any, *, allow_fg: bool = False) -> List[Dict[str, Any]]:
    """Stages with positive plant stock (ERP ``comp_stock`` / getAllStageStockList)."""
    pid = _as_plant_id(plant_id)
    fg_sql = "" if allow_fg else "AND CS_StageId <> %s"
    params: Tuple[Any, ...] = (pid,) if allow_fg else (pid, FG_STAGE_ID)
    rows = fetch_all(
        f"""
        SELECT
            CS_StageId AS stage_id,
            COALESCE(SUM(CS_QTY), 0) AS qty
        FROM comp_stock
        WHERE CS_PlantId = %s
          AND CS_StageId IS NOT NULL
          {fg_sql}
          AND CS_QTY > 0
        GROUP BY CS_StageId
        ORDER BY CS_StageId
        """,
        params,
    )
    stage_names = {
        int(s["id"]): str(s.get("name") or "")
        for s in list_outward_options(include_fg=allow_fg)["stages"]
    }
    out: List[Dict[str, Any]] = []
    for row in rows:
        sid = int(row.get("stage_id") or 0)
        qty = int(float(row.get("qty") or 0))
        if sid <= 0 or qty <= 0:
            continue
        if sid == FG_STAGE_ID and not allow_fg:
            continue
        if sid not in stage_names:
            continue
        out.append(
            {
                "id": sid,
                "name": stage_names.get(sid) or f"Stage {sid}",
                "availableQty": qty,
            }
        )
    return out


def list_stock_parts(
    plant_id: Any,
    stage_id: Any,
    *,
    q: str = "",
    limit: int = 80,
    allow_fg: bool = False,
) -> List[Dict[str, Any]]:
    """Parts with positive ``comp_stock`` at plant+stage (ERP getAllStageStockList)."""
    pid = _as_plant_id(plant_id)
    try:
        sid = int(stage_id or 0)
    except (TypeError, ValueError):
        sid = 0
    if sid <= 0:
        raise ValueError("stageId is required")
    if sid == FG_STAGE_ID and not allow_fg:
        raise ValueError("Finished-goods stage cannot be sent on this DC")

    needle = str(q or "").strip()
    lim = max(1, min(int(limit or 80), 200))
    params: List[Any] = [pid, sid]
    filter_sql = ""
    if needle:
        filter_sql = """
          AND (
            TRIM(c.CO_PARTNO) LIKE %s
            OR TRIM(c.CO_PARTNAME) LIKE %s
          )
        """
        like = f"%{needle}%"
        params.extend([like, like])
    params.append(lim)

    rows = fetch_all(
        f"""
        SELECT
            CS_CompId AS comp_id,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            COALESCE(SUM(CS_QTY), 0) AS qty
        FROM comp_stock
        INNER JOIN components c ON c.CO_ID = CS_CompId AND c.CO_ACTIVEYN = 'Y'
        WHERE CS_PlantId = %s
          AND CS_StageId = %s
          AND CS_QTY > 0
          {filter_sql}
        GROUP BY CS_CompId, c.CO_PARTNO, c.CO_PARTNAME
        HAVING qty > 0
        ORDER BY c.CO_PARTNO
        LIMIT %s
        """,
        tuple(params),
    )
    return [
        {
            "compId": int(row["comp_id"]),
            "partNo": str(row.get("part_no") or "").strip(),
            "partName": str(row.get("part_name") or "").strip(),
            "availableQty": int(float(row.get("qty") or 0)),
        }
        for row in rows
        if int(float(row.get("qty") or 0)) > 0
    ]


def list_stock_lots(
    plant_id: Any,
    stage_id: Any,
    comp_id: Any,
    *,
    limit: int = 100,
    allow_fg: bool = False,
) -> List[Dict[str, Any]]:
    """Lots with positive stock for plant+stage+part (ERP getComponentLotList)."""
    pid = _as_plant_id(plant_id)
    try:
        sid = int(stage_id or 0)
        cid = int(comp_id or 0)
    except (TypeError, ValueError):
        sid = 0
        cid = 0
    if sid <= 0:
        raise ValueError("stageId is required")
    if sid == FG_STAGE_ID and not allow_fg:
        raise ValueError("Finished-goods stage cannot be sent on this DC")
    if cid <= 0:
        raise ValueError("compId is required")

    lim = max(1, min(int(limit or 100), 300))
    # Mirror InventoryDaoImpl.getComponentLotList: plant + CT_SUPPID=0 + stage
    # offsets, minus open customer-dispatch / return holds.
    rows = fetch_all(
        """
        SELECT
            TRIM(CT_Lot_DC) AS lot_no,
            COALESCE(
                (
                    SUM(
                        CASE
                            WHEN CT_Movement = 'I' THEN CT_QTY
                            WHEN CT_Movement = 'O' THEN -CT_QTY
                        END
                    )
                    - (COALESCE(MAX(t.qty), 0) + COALESCE(MAX(r.rqty), 0))
                ),
                0
            ) AS qty
        FROM comp_transaction
        LEFT JOIN (
            SELECT
                SUM(DL_QTY) AS qty,
                DL_LotNo AS lot_no,
                CO_ParentId
            FROM scheduled_dispatchedLot
            INNER JOIN scheduled_customerdispatch ON SD_ID = DL_SDID
            INNER JOIN scheduled_customer ON SD_CSID = CS_Id
            INNER JOIN schedule_details ON SC_Id = CS_SCID
            INNER JOIN components ON CO_Id = SC_COmpId
            WHERE SD_Status IN (2, 3, 4, 5)
            GROUP BY DL_LotNo, CO_ParentId
        ) t ON t.lot_no = CT_Lot_DC AND t.CO_ParentId = CT_CompId
        LEFT JOIN (
            SELECT
                SUM(RL_Qty) AS rqty,
                RL_LotNo AS rlot_no,
                CO_ParentId
            FROM return_dispatchedlot
            INNER JOIN return_customerdispatch ON RL_RCId = RC_ID
            INNER JOIN comp_dispatchreturn ON RC_DRID = DR_ID
            INNER JOIN components ON CO_Id = DR_COmpId
            WHERE RC_Status IN (2, 3, 4, 5)
            GROUP BY RL_LotNo, CO_ParentId
        ) r ON r.rlot_no = CT_Lot_DC AND r.CO_ParentId = CT_CompId
        WHERE CT_PlantId = %s
          AND CT_CompId = %s
          AND CT_SUPPID = 0
          AND CT_NextStage IN (%s, %s, %s, %s)
          AND CT_Lot_DC IS NOT NULL
          AND TRIM(CT_Lot_DC) <> ''
        GROUP BY CT_Lot_DC
        HAVING qty > 0
        ORDER BY CT_Lot_DC DESC
        LIMIT %s
        """,
        (pid, cid, sid, sid + 100, sid + 200, sid + 300, lim),
    )
    return [
        {
            "lotNo": str(row.get("lot_no") or "").strip(),
            "availableQty": int(float(row.get("qty") or 0)),
        }
        for row in rows
        if str(row.get("lot_no") or "").strip()
        and int(float(row.get("qty") or 0)) > 0
    ]


def _allocate_report_no(cursor: Any, plant_id: int, on: date, rn_type: str) -> str:
    fiscal = fiscal_year_label(on)
    kind = str(rn_type or "DC").strip().upper() or "DC"
    cursor.execute(
        """
        SELECT RN_ID, RN_NUMBER
        FROM rm_inventorynumber
        WHERE RN_YEAR = %s AND RN_PLANT = %s AND RN_TYPE = %s
        FOR UPDATE
        """,
        (fiscal, plant_id, kind),
    )
    inv = cursor.fetchone()
    if inv:
        rn_number = int(inv["RN_NUMBER"]) + 1
        cursor.execute(
            "UPDATE rm_inventorynumber SET RN_NUMBER = %s WHERE RN_ID = %s",
            (rn_number, inv["RN_ID"]),
        )
    else:
        rn_number = 1
        cursor.execute(
            """
            INSERT INTO rm_inventorynumber (RN_NUMBER, RN_PLANT, RN_TYPE, RN_YEAR)
            VALUES (%s, %s, %s, %s)
            """,
            (rn_number, plant_id, kind, fiscal),
        )
    return f"{kind}/{plant_id}/{fiscal}/{rn_number}"


def _allocate_dc_report_no(cursor: Any, plant_id: int, on: date) -> str:
    return _allocate_report_no(cursor, plant_id, on, "DC")


def _reduce_stage_stock(
    cursor: Any, comp_id: int, plant_id: int, stage_id: int, qty: int
) -> None:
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
    if not row:
        raise ValueError("Stock not available.")
    current = int(float(row.get("CS_QTY") or 0))
    if current < qty:
        raise ValueError("Stock not available.")
    cursor.execute(
        "UPDATE comp_stock SET CS_QTY = %s WHERE CS_ID = %s",
        (current - qty, row["CS_ID"]),
    )


def _prepare_outward_lines(
    lines: Sequence[Dict[str, Any]],
    *,
    plant_id: int,
    internal: bool = False,
) -> Tuple[List[Dict[str, Any]], float, float]:
    """Validate + normalize lines (soft lot check). Final stock check is under locks."""
    cleaned: List[Dict[str, Any]] = []
    total_wt = 0.0
    total_val = 0.0
    seen_lines: set[Tuple[int, int, str]] = set()
    for raw in lines or []:
        stage_id = _as_int(raw.get("stageId") or raw.get("cdOpStage") or 0, name="operation")
        if stage_id == 0:
            continue
        if stage_id == FG_STAGE_ID and not internal:
            raise ValueError("Finished-goods stage cannot be sent on this DC")
        comp_id = _as_int(raw.get("compId") or raw.get("cdCompId") or 0, name="part")
        lot_no = str(raw.get("lotNo") or raw.get("cdLotNo") or "").strip()
        qty = _as_int(raw.get("qty") or raw.get("cdQty") or 0, name="qty")
        if raw.get("kgQty") in (None, "") and raw.get("cdKgQty") in (None, ""):
            raise ValueError(f"Kg qty is required for lot {lot_no or 'line'}")
        kg = _as_float(
            raw.get("kgQty") if raw.get("kgQty") is not None else raw.get("cdKgQty"),
            name="kg",
        )
        if not lot_no:
            raise ValueError("Lot number is required on every line")
        if comp_id <= 0:
            raise ValueError(f"Part is required for lot {lot_no}")
        if qty <= 0:
            raise ValueError(f"Qty must be at least 1 for lot {lot_no}")
        if kg < 0:
            raise ValueError(f"Kg cannot be negative for lot {lot_no}")
        dup_key = (stage_id, comp_id, lot_no)
        if dup_key in seen_lines:
            raise ValueError("This Lot Number Already entered.")
        seen_lines.add(dup_key)
        # Soft early reject (unlocked). Hard check happens inside the write txn.
        avail = lot_available_qty(comp_id, plant_id, stage_id, lot_no)
        if qty > avail:
            raise ValueError(f"Lot Stock Not Available for {lot_no}.")
        grade = _as_float(
            raw.get("currGradeValue")
            if raw.get("currGradeValue") is not None
            else _grade_value(comp_id),
            name="grade value",
        )
        value = raw.get("kgQtyValue")
        if value in (None, ""):
            value = _round_dc_value(kg * grade)
        else:
            value = _round_dc_value(_as_float(value, name="value"))
        target = None
        if not internal:
            target = _as_date(raw.get("targetDate") or raw.get("targetDt"), default=_today())
            if target < _today():
                raise ValueError(f"Target date cannot be in the past for lot {lot_no}")
        remarks = str(raw.get("remarks") or raw.get("cdRemarks") or "").strip()
        mtype = _as_int(
            raw.get("materialType") or raw.get("cdMType") or _material_type(comp_id),
            name="material type",
        )
        cleaned.append(
            {
                "compId": comp_id,
                "lotNo": lot_no,
                "stageId": stage_id,
                "qty": qty,
                "kgQty": kg,
                "kgQtyValue": value,
                "targetDate": target,
                "remarks": remarks,
                "materialType": mtype,
            }
        )
        total_wt += kg
        total_val += value

    if not cleaned:
        raise ValueError("Add at least one line with an operation")

    # Stable lock order across concurrent posters (avoids deadlocks).
    cleaned.sort(key=lambda ln: (int(ln["compId"]), str(ln["lotNo"]), int(ln["stageId"])))
    return cleaned, total_wt, total_val


def _create_outward_dc_on_cursor(
    cursor: Any,
    *,
    plant_id: int,
    supplier_id: int,
    deliver_plant_id: int,
    cleaned: Sequence[Dict[str, Any]],
    total_wt: float,
    total_val: float,
    on: date,
    user_id: int = 0,
    internal: bool = False,
    receive_plant_id: int = 0,
) -> Dict[str, Any]:
    """Insert DC + txn + stock under the caller's transaction.

    Final validation before insert (held until COMMIT):
    1. ``FOR UPDATE`` on lot ``comp_transaction`` rows + recompute avail
    2. insert master / details / outward movement
    3. ``FOR UPDATE`` on stage ``comp_stock`` and reduce
    """
    now = datetime.now().replace(microsecond=0)
    uid = int(user_id or 0)

    # Final server validation before any insert: lock + re-read every lot.
    for line in cleaned:
        avail = _lot_available_qty_locked(
            cursor,
            int(line["compId"]),
            plant_id,
            int(line["stageId"]),
            str(line["lotNo"]),
        )
        if int(line["qty"]) > avail:
            raise ValueError(f"Lot Stock Not Available for {line['lotNo']}.")

    src = CT_SOURCE_INTERNAL if internal else CT_SOURCE_SUPPLIER_DC
    report_no = _allocate_report_no(cursor, plant_id, on, "INT" if internal else "DC")
    if internal:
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
                %s, 'O', 'N',
                %s, %s, NULL,
                0, %s, %s, %s,
                0, 0
            )
            """,
            (
                report_no,
                on,
                plant_id,
                receive_plant_id,
                _money(total_val),
                _money(total_wt),
                uid,
                on,
                uid,
            ),
        )
    else:
        cursor.execute(
            """
            INSERT INTO comp_inwardmaster (
                CM_REPORTNO, CM_DATE, CM_SUPPLIERID, CM_PO, CM_PLANT,
                CM_RECEIVEPLANT, CM_MOVEMENT, CM_INSPECTIONYN,
                CM_TOTALDCVALUE, CM_TOTALDCWT, CM_EWAYBILLSTATUS,
                CM_SECURITYID, CM_CREATEDBY, CM_CREATEDDATE, CM_LASTUPDATEDBY,
                CM_DISPATCHPLANT, CM_DELIVERPLANT
            ) VALUES (
                %s, %s, %s, NULL, %s,
                0, 'O', 'N',
                %s, %s, 'AP',
                0, %s, %s, %s,
                0, %s
            )
            """,
            (
                report_no,
                on,
                supplier_id,
                plant_id,
                _money(total_val),
                _money(total_wt),
                uid,
                on,
                uid,
                deliver_plant_id,
            ),
        )
    cm_id = int(cursor.lastrowid)

    for line in cleaned:
        cursor.execute(
            """
            INSERT INTO comp_inwarddetails (
                CD_CMID, CD_COMPID, CD_LOTNO, CD_TARGETDT, CD_QTY, CD_KGQTY,
                CD_KGQTYVALUE, CD_FINISHTYPE, CD_OPSTAGE, CD_MTYPE,
                CD_OUTWARDID, CD_SOURCE, CD_SRC, CD_REMARKS, CD_LASTUPDATEDBY
            ) VALUES (
                %s, %s, %s, %s, %s, %s,
                %s, 0, %s, %s,
                0, 'C', %s, %s, %s
            )
            """,
            (
                cm_id,
                line["compId"],
                line["lotNo"],
                line["targetDate"],
                line["qty"],
                line["kgQty"],
                line["kgQtyValue"],
                line["stageId"],
                line["materialType"],
                src,
                line["remarks"] or None,
                uid,
            ),
        )
        cd_id = int(cursor.lastrowid)
        # Internal transfer keeps the same stage; supplier DC parks stock at 100+stage.
        next_stage = int(line["stageId"]) if internal else 100 + int(line["stageId"])
        fg_flag = "Y" if int(line["stageId"]) == FG_STAGE_ID else "N"
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'O', %s,
                %s, %s, %s, %s,
                %s, %s, 0, 0, 0,
                %s, %s, %s
            )
            """,
            (
                plant_id,
                line["compId"],
                line["qty"],
                line["stageId"],
                next_stage,
                fg_flag if internal else "N",
                src,
                line["lotNo"],
                cd_id,
                now,
                uid,
                now,
            ),
        )
        _reduce_stage_stock(
            cursor, line["compId"], plant_id, line["stageId"], line["qty"]
        )

    return {
        "reportNo": report_no,
        "cmId": cm_id,
        "path": build_dc_path(report_no),
        "printPath": f"{build_dc_path(report_no)}/print",
    }


def create_outward_dc(
    *,
    plant_id: int,
    supplier_id: int,
    deliver_plant_id: int,
    lines: Sequence[Dict[str, Any]],
    user_id: int = 0,
    cm_date: Any = None,
) -> Dict[str, Any]:
    """Persist one supplier outward DC. Returns reportNo + cmId."""
    plant_id = _as_int(plant_id, name="plant")
    supplier_id = _as_int(supplier_id, name="supplier")
    deliver_plant_id = _as_int(deliver_plant_id, name="receiving plant")
    if plant_id <= 0:
        raise ValueError("Issue plant is required")
    if supplier_id <= 0:
        raise ValueError("Supplier is required")
    if deliver_plant_id <= 0:
        raise ValueError("Receiving plant is required")

    on = _as_date(cm_date, default=_today())
    if on > _today():
        raise ValueError("DC date cannot be in the future")

    cleaned, total_wt, total_val = _prepare_outward_lines(lines, plant_id=plant_id)

    with get_cursor() as cursor:
        return _create_outward_dc_on_cursor(
            cursor,
            plant_id=plant_id,
            supplier_id=supplier_id,
            deliver_plant_id=deliver_plant_id,
            cleaned=cleaned,
            total_wt=total_wt,
            total_val=total_val,
            on=on,
            user_id=user_id,
        )


def create_internal_outward(
    *,
    plant_id: int,
    receive_plant_id: int,
    lines: Sequence[Dict[str, Any]],
    user_id: int = 0,
    cm_date: Any = None,
) -> Dict[str, Any]:
    """Persist one internal stock transfer (ERP updateOutwardComponentDetails, supplier 0)."""
    plant_id = _as_int(plant_id, name="plant")
    receive_plant_id = _as_int(receive_plant_id, name="to unit")
    if plant_id <= 0:
        raise ValueError("Issue plant is required")
    if receive_plant_id <= 0:
        raise ValueError("To unit is required")
    if receive_plant_id == plant_id:
        raise ValueError("To unit must be a different unit")

    on = _as_date(cm_date, default=_today())
    if on > _today():
        raise ValueError("Transfer date cannot be in the future")

    cleaned, total_wt, total_val = _prepare_outward_lines(
        lines, plant_id=plant_id, internal=True
    )

    with get_cursor() as cursor:
        return _create_outward_dc_on_cursor(
            cursor,
            plant_id=plant_id,
            supplier_id=0,
            deliver_plant_id=0,
            cleaned=cleaned,
            total_wt=total_wt,
            total_val=total_val,
            on=on,
            user_id=user_id,
            internal=True,
            receive_plant_id=receive_plant_id,
        )


def _amount_in_words(amount: float) -> str:
    """Indian-rupee words matching ERP NumberToWords (truncate int + 'and')."""
    ones = [
        "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
        "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
        "Seventeen", "Eighteen", "Nineteen",
    ]
    tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]

    def under_hundred(n: int) -> str:
        if n == 0:
            return ""
        if n < 20:
            return ones[n]
        return (tens[n // 10] + (" " + ones[n % 10] if n % 10 else "")).strip()

    def under_thousand(n: int) -> str:
        if n == 0:
            return ""
        if n < 100:
            return under_hundred(n)
        head = ones[n // 100] + " Hundred"
        rem = n % 100
        if not rem:
            return head
        return f"{head} and {under_hundred(rem)}"

    # ERP NumberToWords uses intValue() — truncate, do not round.
    n = int(float(amount or 0))
    if n <= 0:
        return "Rupees Zero Only"
    parts: List[str] = []
    crore = n // 10000000
    n %= 10000000
    lakh = n // 100000
    n %= 100000
    thousand = n // 1000
    n %= 1000
    if crore:
        parts.append(under_thousand(crore) + " Crore")
    if lakh:
        parts.append(under_thousand(lakh) + " Lakh")
    if thousand:
        parts.append(under_thousand(thousand) + " Thousand")
    if n:
        parts.append(under_thousand(n))
    return "Rupees " + " ".join(parts) + " Only"


def get_dc_report(report_no: str) -> Dict[str, Any]:
    rn = normalize_dc_report_no(report_no)
    if not rn:
        raise ValueError("DC number is required")
    if is_internal_report_no(rn):
        rn = resolve_internal_outward_no(rn)
    internal = is_internal_report_no(rn)
    dest_join = "CM_RECEIVEPLANT" if internal else "CM_DELIVERPLANT"
    supplier_join = "LEFT JOIN supplier s ON s.SS_Id = CM_SUPPLIERID" if internal else "INNER JOIN supplier s ON s.SS_Id = CM_SUPPLIERID"
    header = fetch_one(
        f"""
        SELECT
            CM_ID AS cm_id,
            CM_REPORTNO AS report_no,
            DATE_FORMAT(CM_DATE, '%%d-%%m-%%Y') AS rdate,
            CM_DATE AS cm_date,
            CM_PLANT AS plant_id,
            CM_SUPPLIERID AS supplier_id,
            CM_DELIVERPLANT AS deliver_plant_id,
            CM_RECEIVEPLANT AS receive_plant_id,
            CM_TOTALDCVALUE AS total_value,
            CM_TOTALDCWT AS total_wt,
            IF(CM_EWAYBILLNO IS NULL OR CM_EWAYBILLNO = '', 'NA', CM_EWAYBILLNO) AS eway_no,
            IF(
                CM_EWAYBILLNO IS NULL OR CM_EWAYBILLNO = '',
                'NA',
                DATE_FORMAT(CM_EWAYBILLDT, '%%d-%%m-%%Y')
            ) AS eway_date,
            CM_EWAYBILLSTATUS AS eway_status,
            TRIM(fr.PM_Name) AS from_plant_name,
            TRIM(fr.PM_Address) AS from_plant_address,
            TRIM(sh.PM_Name) AS return_plant_name,
            TRIM(sh.PM_Address) AS return_plant_address,
            TRIM(s.SS_Name) AS supplier_name,
            TRIM(CONCAT(COALESCE(s.SS_Address, ''), '\\n GSTIN : ', COALESCE(s.SS_GSTIN, ''))) AS supplier_address
        FROM comp_inwardmaster
        {supplier_join}
        INNER JOIN plantmaster fr ON fr.PM_Id = CM_PLANT
        INNER JOIN plantmaster sh ON sh.PM_Id = {dest_join}
        WHERE CM_REPORTNO = %s AND CM_MOVEMENT = 'O'
        LIMIT 1
        """,
        (rn,),
    )
    if not header:
        raise ValueError(f"DC {rn} not found")
    if internal and int(header.get("supplier_id") or 0) != 0:
        raise ValueError(f"DC {rn} not found")

    lines = fetch_all(
        """
        SELECT
            d.CD_ID AS cd_id,
            d.CD_COMPID AS comp_id,
            d.CD_MTYPE AS m_type,
            TRIM(c.CO_PARTNO) AS part_no,
            TRIM(c.CO_PARTNAME) AS part_name,
            d.CD_LOTNO AS lot_no,
            d.CD_QTY AS qty,
            d.CD_KGQTY AS kg_qty,
            d.CD_KGQTYVALUE AS value,
            d.CD_REMARKS AS remarks,
            d.CD_OPSTAGE AS stage_id,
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
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        LEFT JOIN plating ON PL_Id = c.CO_Electroplating
        LEFT JOIN micron ON MI_Id = c.CO_Micron
        LEFT JOIN finishtype ON FT_Id = c.CO_Finish
        LEFT JOIN comp_opstages ON OS_Id = d.CD_OPSTAGE
        WHERE d.CD_CMID = %s
        ORDER BY d.CD_ID
        """,
        (int(header["cm_id"]),),
    )

    from .dc_consumed import consumed_by_outward_ids

    line_ids = [int(row.get("cd_id") or 0) for row in lines]
    consumed = consumed_by_outward_ids(line_ids)

    line_rows: List[Dict[str, Any]] = []
    for i, row in enumerate(lines, start=1):
        cd_id = int(row.get("cd_id") or 0)
        sent_qty = int(float(row.get("qty") or 0))
        sent_kg = float(row.get("kg_qty") or 0)
        c_qty, c_kg = consumed.get(cd_id, (0, 0.0))
        line_rows.append(
            {
                "sl": i,
                "cdId": cd_id,
                "compId": int(row.get("comp_id") or 0),
                "materialType": int(row.get("m_type") or 0),
                "partNo": str(row.get("part_no") or "").strip(),
                "partName": str(row.get("part_name") or "").strip(),
                "lotNo": str(row.get("lot_no") or "").strip(),
                "process": str(row.get("process_desc") or "").strip(),
                "qty": sent_qty,
                "kgQty": sent_kg,
                "value": float(row.get("value") or 0),
                "remarks": str(row.get("remarks") or "").strip(),
                "stageId": int(row.get("stage_id") or 0),
                "receivedQty": c_qty,
                "receivedKg": round(c_kg, 3),
                "openQty": max(0, sent_qty - c_qty),
                "openKg": round(max(0.0, sent_kg - c_kg), 3),
            }
        )

    total_value = float(header.get("total_value") or 0)
    total_wt = float(header.get("total_wt") or 0)
    if internal:
        received_qty = sum(int(ln.get("receivedQty") or 0) for ln in line_rows)
        open_qty = sum(int(ln.get("openQty") or 0) for ln in line_rows)
        stage = _internal_receipt_stage(received_qty, open_qty)
        deliver_plant_id = int(header.get("receive_plant_id") or 0)
    else:
        stage = _posted_dispatch_stage(header.get("eway_status"))
        deliver_plant_id = int(header.get("deliver_plant_id") or 0)
    from_name = str(header.get("from_plant_name") or "").strip()
    to_name = str(header.get("return_plant_name") or "").strip()
    supplier_name = str(header.get("supplier_name") or "").strip()
    if internal:
        supplier_name = f"{from_name} → {to_name}".strip(" →")
    return {
        "reportNo": str(header.get("report_no") or rn),
        "cmId": int(header["cm_id"]),
        "date": str(header.get("rdate") or ""),
        "plantId": int(header.get("plant_id") or 0),
        "supplierId": int(header.get("supplier_id") or 0),
        "deliverPlantId": deliver_plant_id,
        "receivePlantId": int(header.get("receive_plant_id") or 0),
        "internal": internal,
        "kind": "internal" if internal else "supplier",
        "eWayBillNo": str(header.get("eway_no") or "NA"),
        "eWayDate": str(header.get("eway_date") or "NA"),
        "fromPlantName": from_name,
        "fromPlantAddress": str(header.get("from_plant_address") or "").strip(),
        "returnPlantName": to_name,
        "returnPlantAddress": str(header.get("return_plant_address") or "").strip(),
        "supplierName": supplier_name,
        "supplierAddress": "" if internal else str(header.get("supplier_address") or "").strip(),
        "totalValue": total_value,
        "totalWt": total_wt,
        "amountInWords": _amount_in_words(total_value),
        "lines": line_rows,
        "path": build_dc_path(rn),
        "printPath": f"{build_dc_path(rn)}/print",
        **stage,
    }


# ── Drafts (Dashboard-only; ERP write only on create_from_draft) ─────

_DRAFTS_READY = False
_DRAFTS_LOCK = threading.Lock()


def ensure_outward_dc_drafts_table() -> None:
    """Idempotent CREATE TABLE for outward_dc_drafts."""
    global _DRAFTS_READY
    if _DRAFTS_READY:
        return
    with _DRAFTS_LOCK:
        if _DRAFTS_READY:
            return
        execute(
            """
            CREATE TABLE IF NOT EXISTS outward_dc_drafts (
                id INT NOT NULL AUTO_INCREMENT,
                user_id INT NOT NULL DEFAULT 0,
                dc_date DATE NOT NULL,
                plant_id INT NOT NULL,
                supplier_id INT NOT NULL,
                deliver_plant_id INT NOT NULL,
                lines_json MEDIUMTEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                KEY idx_out_draft_date (dc_date, id),
                KEY idx_out_draft_user (user_id, dc_date)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            """
        )
        _DRAFTS_READY = True


def _date_window(day: date, *, month_scope: bool) -> Tuple[date, date]:
    if not month_scope:
        return day, day
    start = day.replace(day=1)
    if day.month == 12:
        end = date(day.year + 1, 1, 1)
    else:
        end = date(day.year, day.month + 1, 1)
    return start, end


def _parse_lines_json(raw: Any) -> List[Dict[str, Any]]:
    if raw is None or raw == "":
        return []
    if isinstance(raw, list):
        return [dict(x) for x in raw if isinstance(x, dict)]
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    try:
        data = json.loads(str(raw))
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []
    return [dict(x) for x in data if isinstance(x, dict)]


def _name_map(table: str, id_col: str, name_col: str, ids: Sequence[int]) -> Dict[int, str]:
    clean = sorted({int(i) for i in ids if int(i or 0) > 0})
    if not clean:
        return {}
    placeholders = ", ".join(["%s"] * len(clean))
    rows = fetch_all(
        f"SELECT {id_col} AS id, TRIM({name_col}) AS name FROM {table} WHERE {id_col} IN ({placeholders})",
        tuple(clean),
    )
    out: Dict[int, str] = {}
    for r in rows:
        out[int(r["id"])] = str(r.get("name") or "").strip()
    return out


def _draft_totals(lines: Sequence[Dict[str, Any]]) -> Tuple[float, float]:
    wt = 0.0
    val = 0.0
    for line in lines:
        wt += float(line.get("kgQty") or 0)
        val += float(line.get("kgQtyValue") or line.get("value") or 0)
    return _money(wt), _money(val)


def _draft_row(row: Dict[str, Any], *, plants: Dict[int, str], suppliers: Dict[int, str]) -> Dict[str, Any]:
    lines = _parse_lines_json(row.get("lines_json"))
    wt, val = _draft_totals(lines)
    plant_id = int(row.get("plant_id") or 0)
    supplier_id = int(row.get("supplier_id") or 0)
    deliver_id = int(row.get("deliver_plant_id") or 0)
    internal = supplier_id == 0
    dc_date = row.get("dc_date")
    if hasattr(dc_date, "isoformat"):
        date_iso = dc_date.isoformat()
        date_disp = dc_date.strftime("%d-%m-%Y")
    else:
        date_iso = str(dc_date or "")[:10]
        date_disp = date_iso
        try:
            date_disp = datetime.strptime(date_iso, "%Y-%m-%d").strftime("%d-%m-%Y")
        except ValueError:
            pass
    return {
        "id": int(row["id"]),
        "userId": int(row.get("user_id") or 0),
        "date": date_iso,
        "dateDisplay": date_disp,
        "plantId": plant_id,
        "supplierId": supplier_id,
        "deliverPlantId": deliver_id,
        "plantName": plants.get(plant_id) or f"Unit {plant_id}",
        "supplierName": (
            f"{plants.get(plant_id) or f'Unit {plant_id}'} → {plants.get(deliver_id) or f'Unit {deliver_id}'}"
            if internal
            else (suppliers.get(supplier_id) or f"Supplier {supplier_id}")
        ),
        "deliverPlantName": plants.get(deliver_id) or f"Unit {deliver_id}",
        "internal": internal,
        "kind": "internal" if internal else "supplier",
        "lineCount": len(lines),
        "totalWt": wt,
        "totalValue": val,
        "lines": lines,
        "updatedAt": str(row.get("updated_at") or ""),
        "createdAt": str(row.get("created_at") or ""),
    }


def _enrich_drafts(rows: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    plant_ids = [int(r.get("plant_id") or 0) for r in rows] + [
        int(r.get("deliver_plant_id") or 0) for r in rows
    ]
    supplier_ids = [int(r.get("supplier_id") or 0) for r in rows]
    plants = _name_map("plantmaster", "PM_Id", "PM_Name", plant_ids)
    suppliers = _name_map("supplier", "SS_Id", "SS_Name", supplier_ids)
    return [_draft_row(r, plants=plants, suppliers=suppliers) for r in rows]


def _draft_kind_sql(kind: Optional[str]) -> str:
    key = str(kind or "supplier").strip().lower()
    if key == "internal":
        return " AND supplier_id = 0"
    if key == "all":
        return ""
    return " AND supplier_id <> 0"


def list_outward_drafts(
    dc_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    kind: str = "supplier",
) -> List[Dict[str, Any]]:
    ensure_outward_dc_drafts_table()
    kind_sql = _draft_kind_sql(kind)
    if dc_date:
        day = date.fromisoformat(str(dc_date)[:10])
        if month_scope:
            start, end = _date_window(day, month_scope=True)
            rows = fetch_all(
                f"""
                SELECT * FROM outward_dc_drafts
                WHERE dc_date >= %s AND dc_date < %s
                {kind_sql}
                ORDER BY dc_date DESC, id DESC
                """,
                (start.isoformat(), end.isoformat()),
            )
        else:
            rows = fetch_all(
                f"""
                SELECT * FROM outward_dc_drafts
                WHERE dc_date = %s
                {kind_sql}
                ORDER BY id DESC
                """,
                (day.isoformat(),),
            )
    else:
        rows = fetch_all(
            f"""
            SELECT * FROM outward_dc_drafts
            WHERE 1=1
            {kind_sql}
            ORDER BY dc_date DESC, id DESC
            LIMIT 100
            """
        )
    return _enrich_drafts(rows)


def get_outward_draft(draft_id: int) -> Dict[str, Any]:
    ensure_outward_dc_drafts_table()
    row = fetch_one("SELECT * FROM outward_dc_drafts WHERE id = %s", (int(draft_id),))
    if not row:
        raise ValueError("Draft not found")
    return _enrich_drafts([row])[0]


def create_outward_draft(
    *,
    plant_id: Any,
    supplier_id: Any,
    deliver_plant_id: Any,
    user_id: int = 0,
    dc_date: Any = None,
    lines: Optional[Sequence[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    ensure_outward_dc_drafts_table()
    pid = _as_int(plant_id, name="plantId")
    sid = _as_int(supplier_id or 0, name="supplierId")
    did = _as_int(deliver_plant_id, name="deliverPlantId")
    if pid <= 0 or did <= 0:
        raise ValueError("Issue plant and receiving unit are required")
    if sid <= 0:
        if did == pid:
            raise ValueError("To unit must be a different unit")
    elif sid <= 0 or did <= 0:
        raise ValueError("Plant, supplier, and receiving plant are required")
    on = _as_date(dc_date)
    if on > _today():
        raise ValueError("DC date cannot be in the future")
    payload = json.dumps(list(lines or []), ensure_ascii=False, default=str)
    new_id = execute_insert(
        """
        INSERT INTO outward_dc_drafts
            (user_id, dc_date, plant_id, supplier_id, deliver_plant_id, lines_json)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (int(user_id or 0), on, pid, sid, did, payload),
    )
    return get_outward_draft(new_id)


def update_outward_draft(
    draft_id: int,
    *,
    plant_id: Any = None,
    supplier_id: Any = None,
    deliver_plant_id: Any = None,
    dc_date: Any = None,
    lines: Any = None,
) -> Dict[str, Any]:
    ensure_outward_dc_drafts_table()
    current = get_outward_draft(draft_id)
    pid = _as_int(plant_id if plant_id is not None else current["plantId"], name="plantId")
    sid = _as_int(
        supplier_id if supplier_id is not None else current["supplierId"],
        name="supplierId",
    )
    did = _as_int(
        deliver_plant_id if deliver_plant_id is not None else current["deliverPlantId"],
        name="deliverPlantId",
    )
    if int(current.get("supplierId") or 0) == 0:
        sid = 0
        if pid <= 0 or did <= 0 or did == pid:
            raise ValueError("Issue plant and a different to unit are required")
    elif sid <= 0 or pid <= 0 or did <= 0:
        raise ValueError("Plant, supplier, and receiving plant are required")
    on = _as_date(dc_date if dc_date is not None else current["date"])
    if lines is None:
        line_list = current["lines"]
    else:
        line_list = _parse_lines_json(lines) if not isinstance(lines, list) else [
            dict(x) for x in lines if isinstance(x, dict)
        ]
    execute(
        """
        UPDATE outward_dc_drafts
        SET dc_date = %s, plant_id = %s, supplier_id = %s, deliver_plant_id = %s,
            lines_json = %s
        WHERE id = %s
        """,
        (
            on,
            pid,
            sid,
            did,
            json.dumps(line_list, ensure_ascii=False, default=str),
            int(draft_id),
        ),
    )
    return get_outward_draft(draft_id)


def delete_outward_draft(draft_id: int) -> None:
    ensure_outward_dc_drafts_table()
    affected = execute("DELETE FROM outward_dc_drafts WHERE id = %s", (int(draft_id),))
    if not affected:
        raise ValueError("Draft not found")


def create_dc_from_draft(draft_id: int, *, user_id: int = 0) -> Dict[str, Any]:
    """Post a draft atomically.

    Locks the draft row ``FOR UPDATE`` in the same transaction as the DC write so
    a double-click / second user cannot create two DCs from one draft. The second
    waiter either finds the draft gone ("already posted") or waits until the
    first commit finishes.
    """
    ensure_outward_dc_drafts_table()
    did = int(draft_id)
    with get_cursor() as cursor:
        cursor.execute(
            "SELECT * FROM outward_dc_drafts WHERE id = %s FOR UPDATE",
            (did,),
        )
        row = cursor.fetchone()
        if not row:
            raise ValueError("Draft already posted or not found")

        plant_id = _as_int(row.get("plant_id"), name="plantId")
        supplier_id = _as_int(row.get("supplier_id") or 0, name="supplierId")
        deliver_plant_id = _as_int(row.get("deliver_plant_id"), name="deliverPlantId")
        internal = supplier_id == 0
        # Posted DC date is always the transaction day, not the draft's saved header date.
        on = _today()
        lines = _parse_lines_json(row.get("lines_json"))
        if not lines:
            raise ValueError("Add at least one line before creating the DC")
        if internal and (deliver_plant_id <= 0 or deliver_plant_id == plant_id):
            raise ValueError("To unit must be a different unit")

        cleaned, total_wt, total_val = _prepare_outward_lines(
            lines, plant_id=plant_id, internal=internal
        )
        result = _create_outward_dc_on_cursor(
            cursor,
            plant_id=plant_id,
            supplier_id=supplier_id,
            deliver_plant_id=0 if internal else deliver_plant_id,
            cleaned=cleaned,
            total_wt=total_wt,
            total_val=total_val,
            on=on,
            user_id=user_id,
            internal=internal,
            receive_plant_id=deliver_plant_id if internal else 0,
        )
        cursor.execute("DELETE FROM outward_dc_drafts WHERE id = %s", (did,))
        result["draftId"] = did
        return result


def _internal_receipt_stage(received_qty: int, open_qty: int) -> Dict[str, str]:
    """Internal transfers skip E-Way/gate; receipt qty decides Ready / Partial / Inwarded."""
    if received_qty > 0 and open_qty > 0:
        return {
            "dispatchStage": "partial",
            "dispatchStageLabel": "Partial inward",
            "ewayBillStatus": "",
        }
    if received_qty > 0:
        return {
            "dispatchStage": "received",
            "dispatchStageLabel": "Inwarded",
            "ewayBillStatus": "",
        }
    return {
        "dispatchStage": "ready",
        "dispatchStageLabel": "Ready to receive",
        "ewayBillStatus": "",
    }


def _posted_dispatch_stage(status: Any) -> Dict[str, str]:
    """Map CM_EWAYBILLSTATUS → shop-floor stage for posted DC cards.

    ERP codes (comp_inwardmaster.CM_EWAYBILLSTATUS):
      AP — Accounts / E-Way Bill pending
      SP — Security Pending (gate dispatch queue)
      SS — Security Submit (dispatched)
    """
    code = str(status or "").strip().upper()
    if code == "SS":
        return {
            "dispatchStage": "dispatched",
            "dispatchStageLabel": "At supplier",
            "ewayBillStatus": code,
        }
    if code == "SP":
        return {
            "dispatchStage": "security",
            "dispatchStageLabel": "Security Dispatch",
            "ewayBillStatus": code,
        }
    # Default / AP / blank — newly posted DCs start as AP
    return {
        "dispatchStage": "eway",
        "dispatchStageLabel": "Pending E-WayBill",
        "ewayBillStatus": code or "AP",
    }


def list_posted_internal_transfers(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    limit: int = 80,
) -> List[Dict[str, Any]]:
    """Posted internal stock transfers (CM_SUPPLIERID = 0, INT/…)."""
    params: List[Any] = []
    sql = """
        SELECT
            CM_ID AS cm_id,
            CM_REPORTNO AS report_no,
            CM_DATE AS cm_date,
            DATE_FORMAT(CM_DATE, '%%d-%%m-%%Y') AS date_disp,
            CM_PLANT AS plant_id,
            CM_SUPPLIERID AS supplier_id,
            CM_RECEIVEPLANT AS deliver_plant_id,
            CM_TOTALDCVALUE AS total_value,
            CM_TOTALDCWT AS total_wt,
            CM_EWAYBILLSTATUS AS eway_status,
            TRIM(fr.PM_Name) AS plant_name,
            TRIM(sh.PM_Name) AS deliver_plant_name
        FROM comp_inwardmaster
        INNER JOIN plantmaster fr ON fr.PM_Id = CM_PLANT
        INNER JOIN plantmaster sh ON sh.PM_Id = CM_RECEIVEPLANT
        WHERE CM_MOVEMENT = 'O'
          AND CM_SUPPLIERID = 0
          AND CM_REPORTNO LIKE 'INT/%%'
    """
    if cm_date:
        day = date.fromisoformat(str(cm_date)[:10])
        if month_scope:
            start, end = _date_window(day, month_scope=True)
            sql += " AND CM_DATE >= %s AND CM_DATE < %s"
            params.extend([start.isoformat(), end.isoformat()])
        else:
            sql += " AND CM_DATE = %s"
            params.append(day.isoformat())
        sql += " ORDER BY CM_DATE DESC, CM_ID DESC"
    else:
        sql += " ORDER BY CM_DATE DESC, CM_ID DESC LIMIT %s"
        params.append(int(limit))
    rows = fetch_all(sql, tuple(params)) or []
    receipt_by_cm: Dict[int, Tuple[int, int]] = {}
    cm_ids = [int(r.get("cm_id") or 0) for r in rows if int(r.get("cm_id") or 0) > 0]
    if cm_ids:
        from .dc_consumed import consumed_by_outward_ids

        ph = ", ".join(["%s"] * len(cm_ids))
        details = fetch_all(
            f"""
            SELECT CD_ID AS cd_id, CD_CMID AS cm_id, CD_QTY AS qty
            FROM comp_inwarddetails
            WHERE CD_CMID IN ({ph})
            """,
            tuple(cm_ids),
        ) or []
        consumed = consumed_by_outward_ids(
            [int(d.get("cd_id") or 0) for d in details]
        )
        for d in details:
            cm_id = int(d.get("cm_id") or 0)
            sent = int(float(d.get("qty") or 0))
            recv = consumed.get(int(d.get("cd_id") or 0), (0, 0.0))[0]
            prev_recv, prev_open = receipt_by_cm.get(cm_id, (0, 0))
            receipt_by_cm[cm_id] = (
                prev_recv + recv,
                prev_open + max(0, sent - recv),
            )
    out: List[Dict[str, Any]] = []
    for r in rows:
        rn = str(r.get("report_no") or "").strip()
        cm_d = r.get("cm_date")
        date_iso = cm_d.isoformat() if hasattr(cm_d, "isoformat") else str(cm_d or "")[:10]
        plant_name = str(r.get("plant_name") or "").strip()
        to_name = str(r.get("deliver_plant_name") or "").strip()
        cm_id = int(r.get("cm_id") or 0)
        received_qty, open_qty = receipt_by_cm.get(cm_id, (0, 0))
        stage = _internal_receipt_stage(received_qty, open_qty)
        out.append(
            {
                "reportNo": rn,
                "cmId": cm_id,
                "date": date_iso,
                "dateDisplay": str(r.get("date_disp") or ""),
                "plantId": int(r.get("plant_id") or 0),
                "supplierId": 0,
                "deliverPlantId": int(r.get("deliver_plant_id") or 0),
                "plantName": plant_name,
                "deliverPlantName": to_name,
                "supplierName": f"{plant_name} → {to_name}".strip(" →"),
                "totalValue": float(r.get("total_value") or 0),
                "totalWt": float(r.get("total_wt") or 0),
                "path": build_dc_path(rn),
                "printPath": f"{build_dc_path(rn)}/print",
                "internal": True,
                "kind": "internal",
                "receivedQty": received_qty,
                "openQty": open_qty,
                **stage,
            }
        )
    return out


def list_posted_outward_dcs(
    cm_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    limit: int = 80,
    kind: str = "supplier",
) -> List[Dict[str, Any]]:
    if str(kind or "").strip().lower() == "internal":
        return list_posted_internal_transfers(
            cm_date, month_scope=month_scope, limit=limit
        )
    if cm_date:
        day = date.fromisoformat(str(cm_date)[:10])
        if month_scope:
            start, end = _date_window(day, month_scope=True)
            rows = fetch_all(
                """
                SELECT
                    CM_ID AS cm_id,
                    CM_REPORTNO AS report_no,
                    CM_DATE AS cm_date,
                    DATE_FORMAT(CM_DATE, '%%d-%%m-%%Y') AS date_disp,
                    CM_PLANT AS plant_id,
                    CM_SUPPLIERID AS supplier_id,
                    CM_DELIVERPLANT AS deliver_plant_id,
                    CM_TOTALDCVALUE AS total_value,
                    CM_TOTALDCWT AS total_wt,
                    CM_EWAYBILLSTATUS AS eway_status,
                    TRIM(fr.PM_Name) AS plant_name,
                    TRIM(sh.PM_Name) AS deliver_plant_name,
                    TRIM(s.SS_Name) AS supplier_name
                FROM comp_inwardmaster
                INNER JOIN supplier s ON s.SS_Id = CM_SUPPLIERID
                INNER JOIN plantmaster fr ON fr.PM_Id = CM_PLANT
                INNER JOIN plantmaster sh ON sh.PM_Id = CM_DELIVERPLANT
                WHERE CM_MOVEMENT = 'O'
                  AND CM_DATE >= %s AND CM_DATE < %s
                ORDER BY CM_DATE DESC, CM_ID DESC
                """,
                (start.isoformat(), end.isoformat()),
            )
        else:
            rows = fetch_all(
                """
                SELECT
                    CM_ID AS cm_id,
                    CM_REPORTNO AS report_no,
                    CM_DATE AS cm_date,
                    DATE_FORMAT(CM_DATE, '%%d-%%m-%%Y') AS date_disp,
                    CM_PLANT AS plant_id,
                    CM_SUPPLIERID AS supplier_id,
                    CM_DELIVERPLANT AS deliver_plant_id,
                    CM_TOTALDCVALUE AS total_value,
                    CM_TOTALDCWT AS total_wt,
                    CM_EWAYBILLSTATUS AS eway_status,
                    TRIM(fr.PM_Name) AS plant_name,
                    TRIM(sh.PM_Name) AS deliver_plant_name,
                    TRIM(s.SS_Name) AS supplier_name
                FROM comp_inwardmaster
                INNER JOIN supplier s ON s.SS_Id = CM_SUPPLIERID
                INNER JOIN plantmaster fr ON fr.PM_Id = CM_PLANT
                INNER JOIN plantmaster sh ON sh.PM_Id = CM_DELIVERPLANT
                WHERE CM_MOVEMENT = 'O' AND CM_DATE = %s
                ORDER BY CM_ID DESC
                """,
                (day.isoformat(),),
            )
    else:
        rows = fetch_all(
            """
            SELECT
                CM_ID AS cm_id,
                CM_REPORTNO AS report_no,
                CM_DATE AS cm_date,
                DATE_FORMAT(CM_DATE, '%%d-%%m-%%Y') AS date_disp,
                CM_PLANT AS plant_id,
                CM_SUPPLIERID AS supplier_id,
                CM_DELIVERPLANT AS deliver_plant_id,
                CM_TOTALDCVALUE AS total_value,
                CM_TOTALDCWT AS total_wt,
                CM_EWAYBILLSTATUS AS eway_status,
                TRIM(fr.PM_Name) AS plant_name,
                TRIM(sh.PM_Name) AS deliver_plant_name,
                TRIM(s.SS_Name) AS supplier_name
            FROM comp_inwardmaster
            INNER JOIN supplier s ON s.SS_Id = CM_SUPPLIERID
            INNER JOIN plantmaster fr ON fr.PM_Id = CM_PLANT
            INNER JOIN plantmaster sh ON sh.PM_Id = CM_DELIVERPLANT
            WHERE CM_MOVEMENT = 'O'
            ORDER BY CM_DATE DESC, CM_ID DESC
            LIMIT %s
            """,
            (int(limit),),
        )

    out: List[Dict[str, Any]] = []
    for r in rows:
        rn = str(r.get("report_no") or "").strip()
        cm_d = r.get("cm_date")
        date_iso = cm_d.isoformat() if hasattr(cm_d, "isoformat") else str(cm_d or "")[:10]
        stage = _posted_dispatch_stage(r.get("eway_status"))
        out.append(
            {
                "reportNo": rn,
                "cmId": int(r.get("cm_id") or 0),
                "date": date_iso,
                "dateDisplay": str(r.get("date_disp") or ""),
                "plantId": int(r.get("plant_id") or 0),
                "supplierId": int(r.get("supplier_id") or 0),
                "deliverPlantId": int(r.get("deliver_plant_id") or 0),
                "plantName": str(r.get("plant_name") or "").strip(),
                "deliverPlantName": str(r.get("deliver_plant_name") or "").strip(),
                "supplierName": str(r.get("supplier_name") or "").strip(),
                "totalValue": float(r.get("total_value") or 0),
                "totalWt": float(r.get("total_wt") or 0),
                "path": build_dc_path(rn),
                "printPath": f"{build_dc_path(rn)}/print",
                **stage,
            }
        )
    return out
