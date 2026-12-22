"""Shop-floor bin cards and the weighing post into ERP production entry.

Stage 1 stores a pending card (operator, part, machine). Stage 2 posts that
card with the same writes as ERP ``insertProductionEntry``.
"""

from __future__ import annotations

import secrets
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Sequence

from pymysql.err import IntegrityError

from .db import execute, execute_insert, fetch_all, fetch_one, get_cursor
from .models import (
    current_shift_context,
    format_ot_clock_12h,
    get_dpr_operator_options,
    get_dpr_part_options,
    normalize_dpr_ot_flag,
    normalize_dpr_ot_time,
    normalize_shift_code,
    shift_label,
    _dpr_format_ot_time,
)

# DPR shift codes → production_details.PD_SHIFT
_PD_SHIFT_BY_CODE = {"1": 1, "2": 2, "3": 3, "G": 4}

# production_category.PC_ECSID → production_details.PD_ECSID
PROD_ECS_REGULAR = 8
PROD_ECS_NPD = 6


def fiscal_year_label(on: date) -> str:
    """Indian fiscal year label, April–March, e.g. 2026-09-25 → ``26-27``."""
    start = on.year if on.month >= 4 else on.year - 1
    end = start + 1
    return f"{str(start)[-2:]}-{str(end)[-2:]}"


def available_pieces(issued_pieces: Optional[float], used_pieces: Optional[float]) -> float:
    """Pieces still available: issued minus already produced, never negative.

    Matches ERP ``ProductionServiceImpl.getAvaliableQty`` which casts with ``(int)``.
    """
    issued = float(issued_pieces or 0)
    used = float(used_pieces or 0)
    remaining = issued - used
    if remaining <= 0:
        return 0.0
    return float(int(remaining))


def pd_shift_from_code(shift_code: Any) -> int:
    """Map DPR shift code (1/2/3/G) to production_details.PD_SHIFT (1–4)."""
    code = normalize_shift_code(shift_code)
    return int(_PD_SHIFT_BY_CODE.get(code, 0))


def default_prod_ecs_id(part_no: Any = None) -> int:
    """Regular (8) by default; NPD (6) when part no starts with NPD-."""
    part = str(part_no or "").strip().upper()
    if part.startswith("NPD-"):
        return PROD_ECS_NPD
    return PROD_ECS_REGULAR


def normalize_prod_ecs_id(value: Any, *, part_no: Any = None) -> int:
    """Accept 6/8, Regular/NPD, or blank → default from part number."""
    if value in (None, ""):
        return default_prod_ecs_id(part_no)
    if isinstance(value, str):
        key = value.strip().lower()
        if key in ("regular", "reg"):
            return PROD_ECS_REGULAR
        if key == "npd":
            return PROD_ECS_NPD
        try:
            value = int(key)
        except ValueError:
            return default_prod_ecs_id(part_no)
    try:
        ecs = int(value)
    except (TypeError, ValueError):
        return default_prod_ecs_id(part_no)
    if ecs in (PROD_ECS_REGULAR, PROD_ECS_NPD):
        return ecs
    return default_prod_ecs_id(part_no)


def prod_category_label(ecs_id: Any) -> str:
    return "NPD" if int(ecs_id or 0) == PROD_ECS_NPD else "Regular"


def prod_tolerance_pct() -> float:
    """Production qty over-allowance % from erp_properties.prod_tolerance."""
    row = fetch_one(
        "SELECT EP_VALUE FROM erp_properties WHERE EP_NAME = %s LIMIT 1",
        ("prod_tolerance",),
    )
    if not row:
        return 0.0
    try:
        pct = float(str(row.get("EP_VALUE") or "0").strip())
    except (TypeError, ValueError):
        return 0.0
    return max(0.0, pct)


def prod_tolerance_fraction() -> float:
    """Same as prod_tolerance_pct, as a fraction (1% → 0.01)."""
    return prod_tolerance_pct() / 100.0


def max_producible_qty(available: float, *, leeway: Optional[float] = None) -> float:
    """Highest qty allowed for an RM batch remaining, including leeway."""
    if leeway is None:
        leeway = prod_tolerance_fraction()
    rem = max(0.0, float(available or 0))
    return rem * (1.0 + max(0.0, float(leeway)))


def _iso_date(value: Any) -> str:
    if hasattr(value, "isoformat"):
        return value.isoformat()[:10]
    return str(value or "")[:10]


def _iso_dt(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat(sep=" ", timespec="seconds")
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value or "").strip()


def _num(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    return float(value)


def _card_row(row: Dict[str, Any]) -> Dict[str, Any]:
    ot_flag = normalize_dpr_ot_flag(row.get("ot_flag"))
    ot_from = _dpr_format_ot_time(row.get("ot_from"))
    ot_to = _dpr_format_ot_time(row.get("ot_to"))
    # Tag / floor UI: if this bin sits on an OT DPR line but the card itself
    # never stored a window, inherit the review times for display.
    review_ot = normalize_dpr_ot_flag(row.get("review_ot_flag"))
    if (not ot_from or not ot_to) and review_ot == "Y":
        ot_flag = "Y"
        ot_from = ot_from or _dpr_format_ot_time(row.get("review_ot_from"))
        ot_to = ot_to or _dpr_format_ot_time(row.get("review_ot_to"))
    ot_window = ""
    if ot_flag == "Y" and ot_from and ot_to:
        ot_window = f"{format_ot_clock_12h(ot_from)} – {format_ot_clock_12h(ot_to)}"
    qa_via = str(row.get("qa_via_weigh") or "N").strip().upper()
    return {
        "id": int(row["id"]),
        "productionDate": _iso_date(row.get("production_date")),
        "machineId": str(row.get("machine_id") or ""),
        "machineLabel": str(row.get("machine_name") or row.get("machine_id") or ""),
        "plantId": int(row["plant_id"]) if row.get("plant_id") else None,
        "unitLabel": (
            f"Unit {int(row['plant_id'])}" if row.get("plant_id") else ""
        ),
        "operatorId": int(row["op_id"]) if row.get("op_id") is not None else None,
        "operatorLabel": str(row.get("operator_name") or ""),
        "partNo": str(row.get("part_no") or ""),
        "shiftCode": normalize_shift_code(row.get("shift_code")),
        "shiftLabel": shift_label(normalize_shift_code(row.get("shift_code"))),
        "otFlag": ot_flag,
        "otFrom": ot_from,
        "otTo": ot_to,
        "otWindowLabel": ot_window,
        "ecsId": normalize_prod_ecs_id(row.get("ecs_id"), part_no=row.get("part_no")),
        "category": prod_category_label(
            normalize_prod_ecs_id(row.get("ecs_id"), part_no=row.get("part_no"))
        ),
        "partName": str(row.get("part_name") or ""),
        "compId": int(row.get("comp_id") or 0),
        "binsCount": int(row["bins_count"]) if row.get("bins_count") is not None else None,
        "machineQty": _num(row.get("machine_qty")),
        "qrToken": str(row.get("qr_token") or "") or None,
        "heatNo": str(row.get("heat_no") or "") or None,
        "rdId": int(row["rd_id"]) if row.get("rd_id") is not None else None,
        "reviewId": int(row["review_id"]) if row.get("review_id") is not None else None,
        "toolNo": str(row.get("tool_no") or "") or None,
        "status": str(row.get("status") or ""),
        "producedQty": _num(row.get("produced_qty")),
        "weightKg": _num(row.get("weight_kg")),
        "sfRejectNos": _num(row.get("sf_reject_nos")),
        "sfRejectKg": _num(row.get("sf_reject_kg")),
        "wastageNos": _num(row.get("wastage_nos")),
        "wastageKg": _num(row.get("wastage_kg")),
        "scrapKg": _num(row.get("scrap_qty")),
        "lotNo": str(row.get("lot_no") or "") or None,
        "pdId": int(row["pd_id"]) if row.get("pd_id") else None,
        # A/R = Accept/Disposition completed on weigh post; else not via our app.
        "qaViaWeigh": qa_via if qa_via in ("A", "R") else None,
        "createdAt": _iso_dt(row.get("created_at")),
        "reasons": [],
    }


def _draft_reasons_for_cards(card_ids: Sequence[int]) -> Dict[int, List[Dict[str, Any]]]:
    ids = [int(i) for i in card_ids if i]
    if not ids:
        return {}
    placeholders = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"""
        SELECT
            r.card_id,
            r.rejection_type_id AS rejection_type_id,
            r.quantity AS quantity,
            COALESCE(t.Rej_type, '') AS label
        FROM dpr_bin_card_reasons r
        LEFT JOIN rejectedtype t ON t.Rej_Id = r.rejection_type_id
        WHERE r.card_id IN ({placeholders})
        ORDER BY r.id
        """,
        tuple(ids),
    )
    out: Dict[int, List[Dict[str, Any]]] = {}
    for row in rows:
        cid = int(row["card_id"])
        out.setdefault(cid, []).append(
            {
                "rejectionTypeId": int(row["rejection_type_id"]),
                "quantity": _num(row.get("quantity")),
                "label": str(row.get("label") or ""),
            }
        )
    return out


def _attach_draft_reasons(cards: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    # Keep reasons on pending and posted cards so every bin line can show SF badges.
    card_ids = [int(c["id"]) for c in cards if c.get("id") is not None]
    by_card = _draft_reasons_for_cards(card_ids)
    for card in cards:
        if card.get("id") is not None:
            card["reasons"] = by_card.get(int(card["id"]), [])
        else:
            card.setdefault("reasons", [])
    return cards


def _replace_draft_reasons(card_id: int, reasons: Sequence[Dict[str, Any]]) -> None:
    execute("DELETE FROM dpr_bin_card_reasons WHERE card_id = %s", (int(card_id),))
    for reason in reasons:
        execute(
            """
            INSERT INTO dpr_bin_card_reasons (card_id, rejection_type_id, quantity)
            VALUES (%s, %s, %s)
            """,
            (int(card_id), int(reason["rejectionTypeId"]), float(reason["quantity"])),
        )


def _parse_reasons_payload(reasons_raw: Any) -> List[Dict[str, Any]]:
    if reasons_raw in (None, ""):
        reasons_raw = []
    if not isinstance(reasons_raw, list):
        raise ValueError("Rejection reasons are invalid")
    reasons: List[Dict[str, Any]] = []
    for item in reasons_raw:
        if not isinstance(item, dict):
            raise ValueError("Rejection reasons are invalid")
        try:
            rej_type = int(item.get("rejectionTypeId") or 0)
            rej_qty = float(item.get("quantity") or 0)
        except (TypeError, ValueError):
            raise ValueError("Rejection reasons are invalid")
        if rej_qty <= 0 or rej_type <= 0:
            continue
        qty_nos = _whole_number(rej_qty, "rejection quantity")
        if any(r["rejectionTypeId"] == rej_type for r in reasons):
            raise ValueError("Each rejection type can be used once")
        reasons.append({"rejectionTypeId": rej_type, "quantity": qty_nos})
    return reasons


def _parse_losses_payload(
    payload: Dict[str, Any],
    *,
    default_zero: bool = False,
) -> Dict[str, Any]:
    """Validate loss fields + reasons. With default_zero, missing keys become 0."""

    def field(key: str, label: str) -> float:
        if default_zero and payload.get(key) in (None, ""):
            return 0.0
        return _require_nonneg(payload, key, label)

    # Match ERP production entry: SF reject kg + setup wastage kg stay 0 (readonly there).
    waste_nos = _whole_number(field("wastageNos", "setup wastage (nos)"), "setup wastage (nos)")
    scrap = field("scrapQty", "scrap (kg)")
    reasons = _parse_reasons_payload(payload.get("reasons"))
    sf_nos = int(sum(r["quantity"] for r in reasons))
    return {
        "sfRejectNos": sf_nos,
        "sfRejectKg": 0.0,
        "wastageNos": waste_nos,
        "wastageKg": 0.0,
        "scrapQty": scrap,
        "reasons": reasons,
    }


_CARD_SELECT = """
    SELECT
        b.id, b.qr_token, b.production_date, b.machine_id, b.op_id, b.part_no, b.shift_code,
        b.ot_flag, b.ot_from, b.ot_to, b.ecs_id, b.comp_id,
        b.bins_count, b.machine_qty, b.status, b.produced_qty, b.weight_kg, b.heat_no, b.rd_id,
        b.review_id,
        b.sf_reject_nos, b.sf_reject_kg, b.wastage_nos, b.wastage_kg, b.scrap_qty,
        b.lot_no, b.qa_via_weigh, b.pd_id, b.created_by, b.created_at,
        COALESCE(o.OP_NAME, '') AS operator_name,
        COALESCE(pn.part_name, '') AS part_name,
        COALESCE(m.MCM_Name, '') AS machine_name,
        m.MCM_PLANTID AS plant_id,
        COALESCE(ct.CT_TOOLNO, '') AS tool_no,
        r.ot_flag AS review_ot_flag,
        r.ot_from AS review_ot_from,
        r.ot_to AS review_ot_to
    FROM dpr_bin_cards b
    LEFT JOIN operators o ON o.OP_ID = b.op_id
    LEFT JOIN machinemaster m ON m.MCM_Id = b.machine_id
    LEFT JOIN components_tool ct ON ct.CT_ID = b.tool_id
    LEFT JOIN dpr_daily_review r ON r.id = b.review_id
    LEFT JOIN (
        SELECT TRIM(co_partNo) AS part_no, MIN(CO_PARTNAME) AS part_name
        FROM components
        WHERE co_activeyn = 'Y'
        GROUP BY TRIM(co_partNo)
    ) pn ON pn.part_no = b.part_no
"""


def list_machine_bin_cards(
    machine_id: str,
    production_date: str,
    shift_code: Optional[str] = None,
) -> List[Dict[str, Any]]:
    sql = _CARD_SELECT + """
        WHERE b.machine_id = %s AND b.production_date = %s
    """
    params: List[Any] = [str(machine_id).strip(), production_date]
    if shift_code:
        sql += " AND b.shift_code = %s"
        params.append(normalize_shift_code(shift_code, required=True))
    sql += " ORDER BY b.id DESC"
    rows = fetch_all(sql, tuple(params))
    return _attach_draft_reasons([_card_row(r) for r in rows])


def list_pending_bin_cards(
    production_date: Optional[str] = None,
    *,
    month_scope: bool = False,
) -> List[Dict[str, Any]]:
    if production_date and month_scope:
        day = date.fromisoformat(production_date)
        month_start = day.replace(day=1)
        if day.month == 12:
            month_end = date(day.year + 1, 1, 1)
        else:
            month_end = date(day.year, day.month + 1, 1)
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'pending'
              AND b.production_date >= %s AND b.production_date < %s
            ORDER BY b.production_date DESC, b.id DESC
            """,
            (month_start.isoformat(), month_end.isoformat()),
        )
    elif production_date:
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'pending' AND b.production_date = %s
            ORDER BY b.production_date DESC, b.id DESC
            """,
            (production_date,),
        )
    else:
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'pending'
            ORDER BY b.production_date DESC, b.id DESC
            """
        )
    return _attach_draft_reasons([_card_row(r) for r in rows])


def list_posted_bin_cards(
    production_date: Optional[str] = None,
    *,
    month_scope: bool = False,
    limit: int = 40,
) -> List[Dict[str, Any]]:
    if production_date and month_scope:
        day = date.fromisoformat(production_date)
        month_start = day.replace(day=1)
        if day.month == 12:
            month_end = date(day.year + 1, 1, 1)
        else:
            month_end = date(day.year, day.month + 1, 1)
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'posted'
              AND b.production_date >= %s AND b.production_date < %s
            ORDER BY b.production_date DESC, b.id DESC
            """,
            (month_start.isoformat(), month_end.isoformat()),
        )
    elif production_date:
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'posted' AND b.production_date = %s
            ORDER BY b.id DESC
            """,
            (production_date,),
        )
    else:
        rows = fetch_all(
            _CARD_SELECT
            + """
            WHERE b.status = 'posted'
            ORDER BY b.posted_at DESC, b.id DESC
            LIMIT %s
            """,
            (int(limit),),
        )
    return _attach_draft_reasons([_card_row(r) for r in rows])


def get_bin_card_by_token(qr_token: str) -> Optional[Dict[str, Any]]:
    tok = str(qr_token or "").strip()
    if not tok:
        return None
    row = fetch_one(_CARD_SELECT + " WHERE b.qr_token = %s", (tok,))
    if not row:
        return None
    return _card_row(row)


def bin_qr_href(qr_token: str) -> Optional[str]:
    """Open target for a bin tag QR: weighing card while pending, lot page once posted."""
    from urllib.parse import quote

    card = get_bin_card_by_token(qr_token)
    if not card:
        return None
    tok = quote(str(card.get("qrToken") or qr_token).strip(), safe="")
    status = str(card.get("status") or "").strip().lower()
    if status == "posted":
        lot_no = str(card.get("lotNo") or "").strip()
        if lot_no:
            return f"/lot/{lot_no}"
    if status == "pending":
        return f"/weighing?card={tok}"
    return None


def _component_id_for_part(part_no: str) -> int:
    row = fetch_one(
        """
        SELECT CO_ID AS comp_id
        FROM components
        WHERE co_activeyn = 'Y' AND TRIM(co_partNo) = %s
        ORDER BY (CO_ID = CO_ParentId) DESC, CO_ID
        LIMIT 1
        """,
        (part_no,),
    )
    if not row or row.get("comp_id") is None:
        return 0
    return int(row["comp_id"])


# Shared ERP remaining-qty body (Production Entry batch list / post re-check).
_ERP_BATCH_REMAINING_SQL = """
        SELECT rs.RD_Id rdId,
               rs.RD_HEATNO rdHeatNo,
               rs.batch rdBatchNo,
               rs.RD_RMID rdRmId,
               MM_RawMtPartNo rawMaterial,
               round(rs.Qty * t.conVal, 0) - coalesce(pd.PD_PRODQTY, 0) totRemQty,
               coalesce(
                   round(rs.Qty - round(coalesce(pd.PD_PRODQTY / t.conVal, 0), 4), 4),
                   0
               ) totRemKg
        FROM (
            SELECT o.RD_ID RD_Id, o.RD_RMID, o.RD_COMPID, o.RD_SMID RD_SMID,
                   o.RD_BATCHNO batch, o.RD_HEATNO, om.RI_ISSUEPLANT,
                   ROUND(
                       o.RD_QTY
                       - COALESCE(SUM(i.RD_QTY), 0)
                       - COALESCE(SUM(PL_CORRECTEDQKG), 0),
                       4
                   ) Qty
            FROM rm_inwarddetails o
            JOIN rm_inwardmaster om
              ON om.RI_ID = o.RD_RIID
             AND om.RI_MOVEMENT = 'O'
             AND om.RI_MOVEMENTTYPE = 3
            LEFT JOIN rm_inwarddetails i ON i.RD_OUTWARDID = o.RD_ID
            LEFT JOIN rm_inwardmaster im
              ON im.RI_ID = i.RD_RIID
             AND im.RI_MOVEMENT = 'I'
             AND im.RI_MOVEMENTTYPE = 3
            LEFT JOIN rm_prodloss ON o.RD_ID = PL_RDID
            GROUP BY o.RD_ID, o.RD_RMID, o.RD_COMPID, o.RD_SMID, o.RD_BATCHNO,
                     om.RI_ISSUEPLANT, o.RD_QTY
        ) rs
        INNER JOIN materialmaster ON MM_ID = rs.RD_RMID
        INNER JOIN schedule_master ON SM_ID = rs.RD_SMID
        INNER JOIN (
            SELECT CT_COMPID, mm_id,
                   max(
                       ((1 / ((MT_Density * MM_Thickness) * MM_StripWidth))
                        * ((1000 * CT_NO_OF_CAVITY) / CT_Pitch))
                   ) AS conVal
            FROM components_tool
            INNER JOIN materialmaster ON CT_RMID = MM_Id
            INNER JOIN materialtypemaster ON MM_MTID = MT_Id
            WHERE CT_ActiveYN = 'Y'
              AND CT_PPC = 'Y'
              AND CT_PITCH > 0
              AND CT_NO_OF_CAVITY > 0
            GROUP BY CT_COMPID, mm_id
        ) t ON t.CT_COMPID = rs.RD_COmpId AND t.mm_id = rs.RD_RMID
        LEFT JOIN (
            SELECT PD_RDID, SUM(PD_PRODQTY) PD_PRODQTY
            FROM production_details
            GROUP BY PD_RDID
        ) pd ON pd.PD_RDID = rs.RD_ID
        WHERE rs.RI_ISSUEPLANT = %s
          AND SM_MONTH = %s
          AND SM_YEAR = %s
          AND rs.RD_COmpId = %s
"""


def _erp_batch_row_from_sql(row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    heat = str(row.get("rdHeatNo") or "").strip()
    if not heat:
        return None
    pieces = float(row.get("totRemQty") or 0)
    return {
        "rdId": int(row["rdId"]),
        "heatNo": heat,
        "batchNo": str(row.get("rdBatchNo") or "").strip(),
        "rmId": int(row["rdRmId"]) if row.get("rdRmId") is not None else None,
        "rmCode": str(row.get("rawMaterial") or ""),
        "pieces": pieces,
        "kg": float(row.get("totRemKg") or 0),
    }


def _erp_production_entry_batches(
    plant_id: int, on: date, comp_id: int
) -> List[Dict[str, Any]]:
    """Same source as ERP Production Entry batch dropdown.

    ``RawMaterialDaoImpl.getRMProductionIssuedList`` in ``rm-sql.xml``:
    ``totRemQty = round(Qty * conVal, 0) - produced``;
    ``totRemKg = round(Qty - round(produced / conVal, 4), 4)``;
    keep rows with ``totRemKg > 0``.
    """
    rows = fetch_all(
        _ERP_BATCH_REMAINING_SQL
        + """
        HAVING totRemKg > 0
        ORDER BY rs.RD_Id
        """,
        (int(plant_id), int(on.month), int(on.year), int(comp_id)),
    )
    out: List[Dict[str, Any]] = []
    for row in rows:
        parsed = _erp_batch_row_from_sql(row)
        if not parsed or float(parsed.get("pieces") or 0) <= 0:
            continue
        out.append(parsed)
    return out


def _erp_batch_remaining_locked(
    cursor: Any,
    plant_id: int,
    on: date,
    comp_id: int,
    rd_id: int,
) -> Optional[Dict[str, Any]]:
    """Remaining for one RD_ID on the caller's cursor (after FOR UPDATE on that row)."""
    cursor.execute(
        _ERP_BATCH_REMAINING_SQL
        + """
          AND rs.RD_Id = %s
        """,
        (int(plant_id), int(on.month), int(on.year), int(comp_id), int(rd_id)),
    )
    row = cursor.fetchone()
    if not row:
        return None
    return _erp_batch_row_from_sql(row)


def list_rm_batches_for_bin(
    machine_id: str, part_no: str, production_date: str
) -> Dict[str, Any]:
    """RM batches for Add to bin — same list as ERP Production Entry."""
    mid = str(machine_id or "").strip()
    part = str(part_no or "").strip()
    if not mid or not part:
        raise ValueError("Machine and part are required")
    try:
        on = date.fromisoformat(str(production_date or "").strip())
    except (TypeError, ValueError):
        raise ValueError("Invalid production date")
    plant = _machine_plant(mid)
    plant_id = int(plant["plant_id"])
    tools = _ppc_tools(part)
    # Prefer schedule component when present; else master component for the part.
    try:
        schedules = _schedule_rows(part, plant_id, on)
        tool_hint = tools[0]["id"] if len(tools) == 1 else None
        schedule = _pick_schedule(schedules, tool_hint, on)
        comp_id = int(schedule["comp_id"])
    except ValueError:
        comp_id = _component_id_for_part(part)
    heats = _erp_production_entry_batches(plant_id, on, comp_id)
    return {"heats": heats, "tools": tools}


def _lookup_review_id(
    production_date: str,
    machine_id: str,
    part_no: str,
    shift_code: str,
    ot_flag: str,
    review_id: Any = None,
) -> int:
    """Resolve dpr_daily_review.id for a bin card (hint or soft key)."""
    ot = normalize_dpr_ot_flag(ot_flag)
    mid = str(machine_id or "").strip()
    part = str(part_no or "").strip()
    shift = normalize_shift_code(shift_code, required=True)
    hint: Optional[int] = None
    if review_id not in (None, ""):
        try:
            hint = int(review_id)
        except (TypeError, ValueError):
            raise ValueError("Invalid DPR row")
        if hint <= 0:
            hint = None
    if hint:
        row = fetch_one(
            """
            SELECT id, review_date, machine_id, part_no, shift_code, ot_flag
            FROM dpr_daily_review
            WHERE id = %s
            LIMIT 1
            """,
            (hint,),
        )
        if not row:
            raise ValueError("DPR row not found")
        if (
            _iso_date(row.get("review_date")) != str(production_date)
            or str(row.get("machine_id") or "").strip() != mid
            or str(row.get("part_no") or "").strip() != part
            or normalize_shift_code(row.get("shift_code")) != shift
            or normalize_dpr_ot_flag(row.get("ot_flag")) != ot
        ):
            raise ValueError("DPR row does not match this bin card")
        return int(row["id"])
    row = fetch_one(
        """
        SELECT id FROM dpr_daily_review
        WHERE review_date = %s AND machine_id = %s AND part_no = %s
          AND shift_code = %s AND ot_flag = %s
        LIMIT 1
        """,
        (production_date, mid, part, shift, ot),
    )
    if not row or row.get("id") is None:
        raise ValueError("Save this part on the DPR before adding to bin")
    return int(row["id"])


def _posted_total_qty_sql() -> str:
    """Gross posted qty: weighed + SF rejection + setup wastage."""
    return (
        "COALESCE(SUM("
        "COALESCE(produced_qty, 0) + COALESCE(sf_reject_nos, 0) + COALESCE(wastage_nos, 0)"
        "), 0)"
    )


def _posted_vs_planned(review_id: int) -> tuple[float, float]:
    """Posted gross sum (weighed+SF+wastage) and planned qty for a DPR line."""
    rid = int(review_id)
    row = fetch_one(
        f"""
        SELECT COALESCE(r.planned_qty, 0) AS planned,
               COALESCE((
                   SELECT {_posted_total_qty_sql()}
                   FROM dpr_bin_cards b
                   WHERE b.status = 'posted' AND b.review_id = %s
               ), 0) AS posted
        FROM dpr_daily_review r
        WHERE r.id = %s
        """,
        (rid, rid),
    )
    if not row:
        raise ValueError("Save this part on the DPR before adding to bin")
    return float(row["posted"] or 0), float(row["planned"] or 0)


def _normalize_client_qr_token(raw: Any) -> Optional[str]:
    """Optional client-supplied qr_token for create idempotency (max 64)."""
    if raw in (None, ""):
        return None
    tok = str(raw).strip()
    if not tok:
        return None
    if len(tok) > 64:
        raise ValueError("Invalid tag token")
    return tok


def _card_matches_create_intent(
    row: Dict[str, Any],
    *,
    machine_id: str,
    production_date: str,
    part_no: str,
    shift_code: str,
    ot_flag: str,
    rd_id: int,
    created_by: int,
) -> bool:
    return (
        str(row.get("machine_id") or "").strip() == machine_id
        and _iso_date(row.get("production_date")) == str(production_date)
        and str(row.get("part_no") or "").strip() == part_no
        and normalize_shift_code(row.get("shift_code")) == shift_code
        and normalize_dpr_ot_flag(row.get("ot_flag")) == ot_flag
        and int(row["rd_id"] or 0) == int(rd_id)
        and int(row.get("created_by") or 0) == int(created_by)
    )


def _pick_issued_coil(
    heats: List[Dict[str, Any]],
    rd_id: Optional[int],
    heat_no: str,
) -> Dict[str, Any]:
    """One inward line. An id never falls through to another coil with the same heat."""
    if rd_id:
        heat = next((h for h in heats if int(h["rdId"]) == int(rd_id)), None)
        if not heat:
            raise ValueError("RM batch is not issued for this part")
        return heat
    matches = [h for h in heats if h["heatNo"] == heat_no]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError("Select an RM batch")
    raise ValueError("RM batch is not issued for this part")


def create_bin_card(
    machine_id: str,
    production_date: str,
    operator_id: int,
    part_no: str,
    machine_qty: Any,
    created_by: int,
    shift_code: Any = None,
    losses: Optional[Dict[str, Any]] = None,
    heat_no: Any = None,
    rd_id: Any = None,
    ot_flag: Any = None,
    ot_from: Any = None,
    ot_to: Any = None,
    ecs_id: Any = None,
    review_id: Any = None,
    qr_token: Any = None,
    allow_previous_day: bool = False,
) -> Dict[str, Any]:
    mid = str(machine_id or "").strip()
    part = str(part_no or "").strip()
    if not mid or not part:
        raise ValueError("Machine and part are required")
    shift = normalize_shift_code(shift_code, required=True)
    ecs = normalize_prod_ecs_id(ecs_id, part_no=part)
    try:
        date.fromisoformat(production_date)
    except (TypeError, ValueError):
        raise ValueError("Invalid production date")
    live_date = current_shift_context()["reviewDate"]
    allowed_dates = {date.today().isoformat(), live_date}
    if allow_previous_day:
        # DPR+: one extra day, the production day before the earliest current date.
        earliest = min(allowed_dates)
        allowed_dates.add((date.fromisoformat(earliest) - timedelta(days=1)).isoformat())
    if production_date not in allowed_dates:
        raise ValueError("Bin cards can only be started for the current shift date")
    qty = None
    if machine_qty not in (None, ""):
        try:
            qty = float(machine_qty)
        except (TypeError, ValueError):
            raise ValueError("Produced qty is not a number")
        if qty < 0:
            raise ValueError("Produced qty cannot be negative")
        if qty == 0:
            qty = None
    heat = str(heat_no or "").strip()
    try:
        rd = int(rd_id) if rd_id not in (None, "") else 0
    except (TypeError, ValueError):
        raise ValueError("Select an RM batch")
    if not heat and rd <= 0:
        raise ValueError("Select an RM batch")
    ot = normalize_dpr_ot_flag(ot_flag)
    ot_from_val: Optional[str] = None
    ot_to_val: Optional[str] = None
    if ot == "Y":
        ot_from_val = normalize_dpr_ot_time(ot_from)
        ot_to_val = normalize_dpr_ot_time(ot_to)
    # If this bin is tied to an OT DPR line, inherit that window when the
    # payload did not send one (keeps the printed tag in sync with Machine DPR).
    hint_review = None
    if review_id not in (None, ""):
        try:
            hint_id = int(review_id)
        except (TypeError, ValueError):
            hint_id = 0
        if hint_id > 0:
            hint_review = fetch_one(
                """
                SELECT id, ot_flag, ot_from, ot_to
                FROM dpr_daily_review
                WHERE id = %s
                LIMIT 1
                """,
                (hint_id,),
            )
    if hint_review and normalize_dpr_ot_flag(hint_review.get("ot_flag")) == "Y":
        ot = "Y"
        if not ot_from_val:
            ot_from_val = normalize_dpr_ot_time(
                _dpr_format_ot_time(hint_review.get("ot_from"))
            )
        if not ot_to_val:
            ot_to_val = normalize_dpr_ot_time(
                _dpr_format_ot_time(hint_review.get("ot_to"))
            )
    if ot == "Y":
        if not ot_from_val or not ot_to_val:
            raise ValueError("Enter overtime From and To")
        if ot_from_val >= ot_to_val:
            raise ValueError("OT From must be earlier than OT To")
    draft = _parse_losses_payload(losses or {}, default_zero=True)
    client_tok = _normalize_client_qr_token(qr_token)
    qr = client_tok or secrets.token_urlsafe(16)

    operators = {int(o["id"]) for o in get_dpr_operator_options()}
    if int(operator_id) not in operators:
        raise ValueError("Select an active operator")
    parts = {str(p.get("part_no") or "").strip().lower() for p in get_dpr_part_options()}
    if part.lower() not in parts:
        raise ValueError("Select a part from the list")

    batches = list_rm_batches_for_bin(mid, part, production_date)
    heat_row = _pick_issued_coil(batches["heats"], rd if rd > 0 else None, heat)
    if heat_row.get("rmId") is None:
        raise ValueError("RM batch has no material")
    heat = str(heat_row["heatNo"])
    rd = int(heat_row["rdId"])
    review = _lookup_review_id(
        production_date, mid, part, shift, ot, review_id=review_id
    )
    posted_sum, planned = _posted_vs_planned(review)
    if posted_sum >= planned:
        raise ValueError("Planned qty already reached for this DPR line")

    known_types = {int(t["id"]) for t in _rejection_types()}
    for reason in draft["reasons"]:
        if reason["rejectionTypeId"] not in known_types:
            raise ValueError("Rejection type is not valid")

    comp_id = _component_id_for_part(part)
    creator = int(created_by)
    insert_params = (
        qr,
        production_date,
        mid,
        int(operator_id),
        part,
        shift,
        ot,
        ot_from_val,
        ot_to_val,
        ecs,
        comp_id,
        qty,
        creator,
        heat,
        rd,
        review,
        draft["sfRejectNos"],
        draft["sfRejectKg"],
        draft["wastageNos"],
        draft["wastageKg"],
        draft["scrapQty"],
    )
    insert_sql = """
        INSERT INTO dpr_bin_cards
            (qr_token, production_date, machine_id, op_id, part_no, shift_code,
             ot_flag, ot_from, ot_to, ecs_id, comp_id,
             machine_qty, status, created_by, heat_no, rd_id, review_id,
             sf_reject_nos, sf_reject_kg, wastage_nos, wastage_kg, scrap_qty)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'pending', %s, %s, %s, %s,
                %s, %s, %s, %s, %s)
        """
    try:
        new_id = execute_insert(insert_sql, insert_params)
    except IntegrityError as exc:
        err_no = getattr(exc, "args", [None])[0] if getattr(exc, "args", None) else None
        if err_no != 1062 or not client_tok:
            raise
        existing = fetch_one(_CARD_SELECT + " WHERE b.qr_token = %s", (client_tok,))
        if not existing or not _card_matches_create_intent(
            existing,
            machine_id=mid,
            production_date=production_date,
            part_no=part,
            shift_code=shift,
            ot_flag=ot,
            rd_id=rd,
            created_by=creator,
        ):
            raise ValueError("Tag token is already in use") from exc
        return _attach_draft_reasons([_card_row(existing)])[0]

    _replace_draft_reasons(int(new_id), draft["reasons"])
    row = fetch_one(_CARD_SELECT + " WHERE b.id = %s", (new_id,))
    if not row:
        raise RuntimeError("Bin card was not saved")
    card = _card_row(row)
    return _attach_draft_reasons([card])[0]


def _machine_plant(machine_id: str) -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT MCM_Id AS id, MCM_Name AS name, MCM_PLANTID AS plant_id
        FROM machinemaster
        WHERE MCM_Id = %s
        """,
        (machine_id,),
    )
    if not row or row.get("plant_id") is None:
        raise ValueError("Machine plant is not set")
    return row


def _schedule_rows(part_no: str, plant_id: int, on: date) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            PS_ID AS ps_id,
            PS_ParentCompId AS comp_id,
            PS_SMID AS sm_id,
            PS_TOOLID AS tool_id,
            PS_MCID AS mc_id,
            PS_DATE AS ps_date
        FROM scheduled_production
        INNER JOIN schedule_master ON SM_Id = PS_SMID
        INNER JOIN components ON CO_Id = PS_ParentCompId
        WHERE SM_Status = 'S'
          AND SM_Month = %s
          AND SM_Year = %s
          AND PS_Status = 11
          AND PS_PlantId = %s
          AND TRIM(CO_PartNo) = %s
        """,
        (on.month, on.year, plant_id, part_no),
    )
    return list(rows)


def _pick_schedule(
    rows: Sequence[Dict[str, Any]], tool_id: Optional[int], on: date
) -> Dict[str, Any]:
    if not rows:
        raise ValueError("This part is not on the released schedule")
    pool = list(rows)
    if tool_id is not None:
        matched = [r for r in pool if int(r.get("tool_id") or 0) == int(tool_id)]
        if matched:
            pool = matched

    def sort_key(row: Dict[str, Any]) -> tuple:
        raw = row.get("ps_date")
        if isinstance(raw, datetime):
            raw = raw.date()
        if isinstance(raw, date):
            return (abs((raw - on).days), -int(row["ps_id"]))
        return (9999, -int(row["ps_id"]))

    pool.sort(key=sort_key)
    return pool[0]


def _ppc_tools(part_no: str) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            ct.CT_ID AS tool_id,
            ct.CT_TOOLNO AS tool_no,
            ct.CT_RMID AS rm_id,
            mm.MM_RawMtPartNo AS rm_code
        FROM components_tool ct
        INNER JOIN components c ON ct.CT_COMPID = c.CO_ID
        INNER JOIN materialmaster mm ON ct.CT_RMID = mm.MM_Id
        WHERE ct.CT_ActiveYN = 'Y'
          AND ct.CT_PPC = 'Y'
          AND ct.CT_PITCH > 0
          AND ct.CT_NO_OF_CAVITY > 0
          AND c.co_activeyn = 'Y'
          AND TRIM(c.co_partNo) = %s
        ORDER BY ct.CT_ID DESC
        """,
        (part_no,),
    )
    out: List[Dict[str, Any]] = []
    seen: set = set()
    for row in rows:
        tid = int(row["tool_id"])
        if tid in seen:
            continue
        seen.add(tid)
        out.append(
            {
                "id": tid,
                "toolNo": str(row.get("tool_no") or ""),
                "rmId": int(row["rm_id"]) if row.get("rm_id") is not None else None,
                "rmCode": str(row.get("rm_code") or ""),
            }
        )
    return out


def _heats(sm_id: int, comp_id: int, plant_id: int) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            RD_HeatNo AS heat_no,
            MAX(RD_BatchNo) AS batch_no,
            MAX(RD_RMID) AS rm_id,
            MAX(MM_RawMtPartNo) AS rm_code
        FROM rm_inwarddetails
        INNER JOIN rm_inwardmaster ON RI_ID = RD_RIID
        LEFT JOIN materialmaster ON MM_ID = RD_RMID
        WHERE RD_SMID = %s
          AND RD_CompId = %s
          AND RI_IssuePlant = %s
          AND RI_Movement = 'O'
          AND RI_MovementType = 3
        GROUP BY RD_HeatNo
        ORDER BY RD_HeatNo
        """,
        (sm_id, comp_id, plant_id),
    )
    out: List[Dict[str, Any]] = []
    for row in rows:
        heat = str(row.get("heat_no") or "").strip()
        if not heat:
            continue
        out.append(
            {
                "heatNo": heat,
                "batchNo": str(row.get("batch_no") or "").strip(),
                "rmId": int(row["rm_id"]) if row.get("rm_id") is not None else None,
                "rmCode": str(row.get("rm_code") or ""),
            }
        )
    return out


def _rejection_types() -> List[Dict[str, Any]]:
    rows = fetch_all(
        "SELECT Rej_Id AS id, Rej_type AS label FROM rejectedtype ORDER BY Rej_type"
    )
    return [
        {"id": int(r["id"]), "label": str(r.get("label") or "")}
        for r in rows
        if r.get("id") is not None
    ]


def get_rejection_types() -> List[Dict[str, Any]]:
    return _rejection_types()


def _remaining_pieces(
    sm_id: int,
    comp_id: int,
    ps_id: int,
    tool_id: int,
    rm_id: int,
    heat_no: str,
    rd_id: Optional[int] = None,
) -> float:
    """ERP ``ProductionDaoImpl.getAvilableQty`` − used on that RD line.

    Issued: ``ROUND(SUM(RT) * conVal)`` for movement type 3.
    Used: ``SUM(PD_PRODQTY)`` for the same ``PD_RDID`` (all schedule lines),
    which matches the Production Entry dropdown remaining.
    """
    rd_filter = ""
    params: List[Any] = [sm_id, comp_id, tool_id, rm_id, heat_no]
    if rd_id:
        rd_filter = " AND rd_id = %s"
        params.append(int(rd_id))
    issued_row = fetch_one(
        f"""
        SELECT ROUND(COALESCE(SUM(
            CASE WHEN RT_Movement = 'O' THEN RT_Qty
                 WHEN RT_Movement = 'I' THEN -RT_QTY END
        ), 0) * (
            (1 / ((MT_Density * MM_Thickness) * MM_StripWidth))
            * ((1000 * CT_NO_OF_CAVITY) / CT_Pitch)
        )) AS aval_qty
        FROM rm_transaction
        INNER JOIN rm_inwarddetails ON RD_ID = RT_RDID
        INNER JOIN materialmaster ON RT_RMID = MM_Id
        INNER JOIN components_tool ON MM_Id = CT_RMID
        INNER JOIN materialtypemaster ON MM_MTID = MT_Id
        WHERE RD_SMID = %s
          AND RD_CompId = %s
          AND CT_Id = %s
          AND MM_Id = %s
          AND RT_MovementType = 3
          AND RD_HeatNo = %s
          {rd_filter}
        GROUP BY RT_RMID
        """,
        tuple(params),
    )
    issued = None if not issued_row or issued_row.get("aval_qty") is None else float(issued_row["aval_qty"])
    if rd_id:
        used_row = fetch_one(
            """
            SELECT coalesce(SUM(PD_PRODQTY), 0) AS used_qty
            FROM production_details
            WHERE PD_RMID = %s AND PD_HEATNO = %s AND PD_RDID = %s
            """,
            (rm_id, heat_no, int(rd_id)),
        )
    else:
        used_row = fetch_one(
            """
            SELECT SUM(pd.PD_PRODQTY) AS used_qty
            FROM production_details pd
            INNER JOIN scheduled_production ps ON ps.PS_ID = pd.PD_PSID
            WHERE ps.PS_SMID = %s
              AND ps.PS_ParentCompId = %s
              AND pd.PD_RMID = %s
              AND pd.PD_HEATNO = %s
            """,
            (sm_id, comp_id, rm_id, heat_no),
        )
    used = float((used_row or {}).get("used_qty") or 0)
    return available_pieces(issued, used)


def get_bin_card_form(card_id: int) -> Dict[str, Any]:
    row = fetch_one(_CARD_SELECT + " WHERE b.id = %s", (int(card_id),))
    if not row:
        raise ValueError("Bin card not found")
    card = _card_row(row)
    if card["status"] != "pending":
        raise ValueError("This card is already posted")
    on = date.fromisoformat(card["productionDate"])
    plant = _machine_plant(card["machineId"])
    plant_id = int(plant["plant_id"])
    schedules = _schedule_rows(card["partNo"], plant_id, on)
    tools = _ppc_tools(card["partNo"])
    schedule = None
    heats: List[Dict[str, Any]] = []
    schedule_error = ""
    try:
        tool_hint = tools[0]["id"] if len(tools) == 1 else None
        schedule = _pick_schedule(schedules, tool_hint, on)
        heats = _erp_production_entry_batches(
            plant_id, on, int(schedule["comp_id"])
        )
    except ValueError as exc:
        schedule_error = str(exc)
        try:
            heats = _erp_production_entry_batches(
                plant_id, on, _component_id_for_part(card["partNo"])
            )
        except Exception:
            heats = []
    availability: List[Dict[str, Any]] = []
    if schedule:
        for tool in tools:
            for heat in heats:
                if heat.get("rmId") is None:
                    continue
                if tool.get("rmId") is not None and int(tool["rmId"]) != int(heat["rmId"]):
                    continue
                availability.append(
                    {
                        "toolId": tool["id"],
                        "heatNo": heat["heatNo"],
                        "rdId": heat.get("rdId"),
                        "pieces": heat.get("pieces"),
                        "kg": heat.get("kg"),
                    }
                )
    card = _attach_draft_reasons([card])[0]
    from .production_qa import list_production_qa_stages

    return {
        "card": card,
        "tools": tools,
        "heats": heats,
        "availability": availability,
        "rejectionTypes": _rejection_types(),
        "reasons": card.get("reasons") or [],
        "stages": list_production_qa_stages(blanking=True),
        "scheduleError": schedule_error,
        "prodTolerancePct": prod_tolerance_pct(),
    }


def _whole_number(value: float, label: str) -> int:
    if abs(value - round(value)) > 1e-6:
        raise ValueError(f"{label} must be a whole number")
    return int(round(value))


def _require_nonneg(payload: Dict[str, Any], key: str, label: str) -> float:
    raw = payload.get(key)
    if raw in (None, ""):
        raise ValueError(f"Enter {label}")
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{label} must be a number")
    if value < 0:
        raise ValueError(f"{label} cannot be negative")
    return value


def _sync_dpr_produced(
    cursor: Any,
    production_date: str,
    machine_id: str,
    part_no: str,
    operator_id: int,
    tool_no: Optional[str],
    updated_by: str,
    shift_code: str,
    ot_flag: str = "N",
    review_id: Optional[int] = None,
) -> None:
    ot = normalize_dpr_ot_flag(ot_flag)
    rid = int(review_id) if review_id else None
    total_sql = _posted_total_qty_sql()
    if rid:
        cursor.execute(
            f"""
            SELECT {total_sql} AS qty
            FROM dpr_bin_cards
            WHERE status = 'posted' AND review_id = %s
            """,
            (rid,),
        )
        produced = float((cursor.fetchone() or {}).get("qty") or 0)
        cursor.execute(
            """
            SELECT id FROM dpr_daily_review
            WHERE id = %s
            LIMIT 1
            FOR UPDATE
            """,
            (rid,),
        )
        existing = cursor.fetchone()
        if existing:
            cursor.execute(
                """
                UPDATE dpr_daily_review
                SET production_entry_qty = %s, updated_by = %s
                WHERE id = %s
                """,
                (produced, updated_by, rid),
            )
            return
        # Stale review_id — fall through to soft-key match.

    cursor.execute(
        f"""
        SELECT {total_sql} AS qty
        FROM dpr_bin_cards
        WHERE status = 'posted'
          AND production_date = %s
          AND machine_id = %s
          AND part_no = %s
          AND shift_code = %s
          AND ot_flag = %s
        """,
        (production_date, machine_id, part_no, shift_code, ot),
    )
    summed = cursor.fetchone() or {}
    produced = float(summed.get("qty") or 0)
    cursor.execute(
        """
        SELECT id FROM dpr_daily_review
        WHERE review_date = %s AND machine_id = %s AND part_no = %s AND shift_code = %s
          AND ot_flag = %s
        LIMIT 1
        FOR UPDATE
        """,
        (production_date, machine_id, part_no, shift_code, ot),
    )
    existing = cursor.fetchone()
    if existing:
        cursor.execute(
            """
            UPDATE dpr_daily_review
            SET production_entry_qty = %s, updated_by = %s
            WHERE id = %s
            """,
            (produced, updated_by, existing["id"]),
        )
        return
    if ot == "Y":
        # OT lines are created on the DPR sheet; don't invent a blank OT row here.
        return
    cursor.execute(
        """
        INSERT INTO dpr_daily_review
            (review_date, machine_id, op_id, part_no, shift_code, tool_no, planned_qty,
             produced_qty, production_entry_qty, remarks, created_by, updated_by, ot_flag)
        VALUES (%s, %s, %s, %s, %s, %s, 0, NULL, %s, '', %s, %s, 'N')
        """,
        (
            production_date,
            machine_id,
            operator_id,
            part_no,
            shift_code,
            tool_no,
            produced,
            updated_by,
            updated_by,
        ),
    )


def post_bin_card(
    card_id: int,
    payload: Dict[str, Any],
    user_id: int,
    updated_by: str,
) -> Dict[str, Any]:
    """Write the ERP production entry and mark the card posted, in one transaction."""
    bins = payload.get("binsCount")
    try:
        bins_count = int(bins)
    except (TypeError, ValueError):
        raise ValueError("Enter the number of bins")
    if bins_count < 1:
        raise ValueError("Bins must be at least 1")

    produced = _whole_number(_require_nonneg(payload, "producedQty", "qty (nos)"), "qty (nos)")
    if produced <= 0:
        raise ValueError("Qty must be greater than 0")
    weight = _require_nonneg(payload, "weightKg", "weight (kg)")
    from .production_qa import parse_weigh_qa_payload

    weigh_qa = parse_weigh_qa_payload(
        payload, offered_qty=produced, default_kg=weight
    )
    losses = _parse_losses_payload(payload, default_zero=False)
    sf_kg = losses["sfRejectKg"]
    waste_nos = losses["wastageNos"]
    waste_kg = losses["wastageKg"]
    scrap = losses["scrapQty"]
    reasons = losses["reasons"]
    # SF reject / setup wastage are separate from weighed (good) qty.
    sf_nos = int(losses["sfRejectNos"])
    erp_prod_qty = produced + sf_nos + waste_nos

    heat_no = str(payload.get("heatNo") or "").strip()
    if not heat_no:
        raise ValueError("Select an RM batch")
    try:
        tool_id = int(payload.get("toolId"))
    except (TypeError, ValueError):
        raise ValueError("Select a tool")

    posted_replay: Optional[tuple[str, int]] = None
    lot_number = ""
    pd_id = 0

    with get_cursor() as cursor:
        cursor.execute(
            """
            SELECT id, production_date, machine_id, op_id, part_no, shift_code, status,
                   heat_no, rd_id, review_id, ot_flag, ot_from, ot_to, ecs_id,
                   lot_no, pd_id
            FROM dpr_bin_cards
            WHERE id = %s
            FOR UPDATE
            """,
            (int(card_id),),
        )
        card = cursor.fetchone()
        if not card:
            raise ValueError("Bin card not found")
        status = str(card.get("status") or "")
        if status == "posted":
            posted_replay = (
                str(card.get("lot_no") or ""),
                int(card["pd_id"]) if card.get("pd_id") is not None else 0,
            )
        elif status != "pending":
            raise ValueError("This card is already posted")
        else:
            production_date = _iso_date(card.get("production_date"))
            on = date.fromisoformat(production_date)
            machine_id = str(card.get("machine_id") or "").strip()
            part_no = str(card.get("part_no") or "").strip()
            operator_id = int(card["op_id"])
            card_rd_id = int(card["rd_id"]) if card.get("rd_id") is not None else None
            ecs_id = normalize_prod_ecs_id(
                payload.get("ecsId")
                if payload.get("ecsId") not in (None, "")
                else payload.get("category")
                if payload.get("category") not in (None, "")
                else card.get("ecs_id"),
                part_no=part_no,
            )
            try:
                payload_rd = (
                    int(payload.get("rdId"))
                    if payload.get("rdId") not in (None, "")
                    else None
                )
            except (TypeError, ValueError):
                payload_rd = None
            rd_id = payload_rd or card_rd_id

            plant = _machine_plant(machine_id)
            plant_id = int(plant["plant_id"])
            tools = {t["id"]: t for t in _ppc_tools(part_no)}
            tool = tools.get(tool_id)
            if not tool:
                raise ValueError("Selected tool is not active for this part")
            schedule = _pick_schedule(
                _schedule_rows(part_no, plant_id, on), tool_id, on
            )
            comp_id = int(schedule["comp_id"])
            issued = _erp_production_entry_batches(plant_id, on, comp_id)
            heat = _pick_issued_coil(issued, rd_id, heat_no)
            if heat.get("rmId") is None:
                raise ValueError("RM batch has no material")
            heat_no = str(heat["heatNo"])
            rd_id = int(heat["rdId"])
            rm_id = int(heat["rmId"])
            if tool.get("rmId") is not None and int(tool["rmId"]) != rm_id:
                raise ValueError(
                    "This batch is not the raw material for the selected tool"
                )

            if reasons:
                cursor.execute("SELECT Rej_Id AS id FROM rejectedtype")
                known = {int(r["id"]) for r in cursor.fetchall()}
                for reason in reasons:
                    if reason["rejectionTypeId"] not in known:
                        raise ValueError("Rejection type is not valid")

            cursor.execute(
                "SELECT RD_ID FROM rm_inwarddetails WHERE RD_ID = %s FOR UPDATE",
                (rd_id,),
            )
            if not cursor.fetchone():
                raise ValueError("RM batch is not issued for this part")
            locked = _erp_batch_remaining_locked(
                cursor, plant_id, on, comp_id, rd_id
            )
            if not locked:
                raise ValueError("RM batch is not issued for this part")
            if locked.get("rmId") is None:
                raise ValueError("RM batch has no material")
            heat = locked
            heat_no = str(heat["heatNo"])
            rm_id = int(heat["rmId"])
            if tool.get("rmId") is not None and int(tool["rmId"]) != rm_id:
                raise ValueError(
                    "This batch is not the raw material for the selected tool"
                )
            remaining = float(heat.get("pieces") or 0)
            qty_limit = max_producible_qty(remaining)
            if erp_prod_qty - qty_limit > 1e-6:
                raise ValueError("Qty exceeds RM available for this batch")

            shift_code = normalize_shift_code(card.get("shift_code"))
            if payload.get("shiftCode") not in (None, ""):
                shift_code = normalize_shift_code(
                    payload.get("shiftCode"), required=True
                )
            pd_shift = pd_shift_from_code(shift_code)

            ot_flag = normalize_dpr_ot_flag(
                payload.get("otFlag")
                if payload.get("otFlag") not in (None, "")
                else card.get("ot_flag")
            )
            if payload.get("otFrom") not in (None, "") or payload.get("otTo") not in (
                None,
                "",
            ):
                raw_ot_from = payload.get("otFrom")
                raw_ot_to = payload.get("otTo")
            else:
                raw_ot_from = _dpr_format_ot_time(card.get("ot_from"))
                raw_ot_to = _dpr_format_ot_time(card.get("ot_to"))
            ot_from_val = (
                normalize_dpr_ot_time(raw_ot_from) if raw_ot_from else None
            )
            ot_to_val = normalize_dpr_ot_time(raw_ot_to) if raw_ot_to else None
            if ot_flag == "Y":
                if not ot_from_val or not ot_to_val:
                    raise ValueError("Enter overtime From and To")
                if ot_from_val >= ot_to_val:
                    raise ValueError("OT From must be earlier than OT To")
            else:
                ot_from_val = None
                ot_to_val = None

            try:
                review_id = _lookup_review_id(
                    production_date,
                    machine_id,
                    part_no,
                    shift_code,
                    ot_flag,
                    review_id=card.get("review_id"),
                )
            except ValueError:
                # Legacy cards / soft-key fallback — sync can still match without id.
                review_id = (
                    int(card["review_id"])
                    if card.get("review_id") is not None
                    else None
                )

            fiscal = fiscal_year_label(on)
            cursor.execute(
                """
                SELECT RN_ID, RN_NUMBER
                FROM rm_inventorynumber
                WHERE RN_YEAR = %s AND RN_PLANT = %s AND RN_TYPE = 'LN'
                FOR UPDATE
                """,
                (fiscal, plant_id),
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
                    VALUES (%s, %s, 'LN', %s)
                    """,
                    (rn_number, plant_id, fiscal),
                )
            lot_number = f"LN/{plant_id}/{fiscal}/{rn_number}"
            posted_at = datetime.now().replace(microsecond=0)
            # PD_DATE = DPR line date (dpr_bin_cards.production_date), not post time.
            pd_date = on
            batch_no = heat.get("batchNo") or None
            ps_id = int(schedule["ps_id"])

            cursor.execute(
                """
                INSERT INTO production_details
                    (PD_BatchNO, PD_CMID, PD_CREATEDBY, PD_CREATEDDT, PD_DATE, PD_HEATNO,
                     PD_LASTUPDATEDBY, PD_LotNo, PD_MCID, PD_NETQTY, PD_OPERATION,
                     PD_PARENTPDID, PD_PLANTID, PD_PRODQTY, PD_PSID, PD_QASTATUS, PD_QTYKG,
                     PD_RMID, PD_SFREJECT, PD_SWQTY, PD_SCRAPQTY, PD_TOOLID, PD_OPID, PD_RDID,
                     PD_ECSID, PD_SHIFT, PD_OT_FLAG, PD_OT_FROM_TIME, PD_OT_TO_TIME)
                VALUES (%s, 0, %s, %s, %s, %s, %s, %s, %s, 0, 1, 0, %s, %s, %s, 'P',
                        %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    batch_no,
                    int(user_id),
                    posted_at,
                    pd_date,
                    heat_no,
                    int(user_id),
                    lot_number,
                    machine_id,
                    plant_id,
                    erp_prod_qty,
                    ps_id,
                    weight,
                    rm_id,
                    sf_nos,
                    waste_nos,
                    scrap,
                    tool_id,
                    operator_id,
                    rd_id,
                    ecs_id,
                    pd_shift,
                    ot_flag,
                    ot_from_val,
                    ot_to_val,
                ),
            )
            pd_id = int(cursor.lastrowid or 0)
            if not pd_id:
                raise RuntimeError("Production entry was not saved")

            # Weighed qty is good pieces only; SF/wastage are separate extras.
            # Pending QA insert + optional Accept/Returned stay on this cursor —
            # same txn as dpr_bin_cards / RM batch / lot-number FOR UPDATE locks.
            # If apply_production_qa fails, the whole post rolls back.
            offered = produced
            cursor.execute(
                """
                INSERT INTO qa_details
                    (QD_CMID, QD_CRID, QD_DATE, QD_NEXTSTAGE, QD_OFFEREDQTY, QD_PDID,
                     QD_QTYKG, QD_RECEIVEDQTY, QD_REJTYPE, QD_REWORK, QD_SOURCE, QD_STATUS,
                     QD_LASTUPDATEDBY)
                VALUES (0, 0, %s, 0, %s, %s, 0, 0, 0, 'P', 1, 'P', %s)
                """,
                (on, offered, pd_id, int(user_id)),
            )
            qd_id = int(cursor.lastrowid or 0)
            if not qd_id:
                raise RuntimeError("Production QA row was not saved")
            if weigh_qa.get("qaStatus") != "P":
                from .production_qa import apply_production_qa

                apply_production_qa(
                    cursor,
                    qd_id=qd_id,
                    pd_id=pd_id,
                    qa=weigh_qa,
                    offered_qty=offered,
                    plant_id=plant_id,
                    comp_id=comp_id,
                    lot_no=lot_number,
                    op_no=1,
                    sf_reject=sf_nos,
                    prod_qty=erp_prod_qty,
                    user_id=int(user_id),
                    on=on,
                )

            if sf_nos > 0:
                cursor.execute(
                    """
                    INSERT INTO comp_rejectdetails
                        (CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                         CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                         CR_SRC, CR_STATUS)
                    VALUES (0, %s, %s, %s, %s, 0, 1, %s, %s, 0, %s, %s, 'P', 11, 'P')
                    """,
                    (
                        comp_id,
                        on,
                        int(user_id),
                        lot_number,
                        pd_id,
                        plant_id,
                        sf_nos,
                        sf_kg,
                    ),
                )

            if waste_nos > 0:
                cursor.execute(
                    """
                    SELECT MM_mtId AS mt_id
                    FROM production_details
                    INNER JOIN materialmaster ON MM_Id = PD_RMID
                    WHERE PD_Id = %s
                    """,
                    (pd_id,),
                )
                mt_row = cursor.fetchone() or {}
                mt_id = int(mt_row.get("mt_id") or 0)
                cursor.execute(
                    """
                    INSERT INTO comp_scrapdetails
                        (SD_COMPID, SD_DATE, SD_LastUpdatedBy, SD_LOTNO, SD_MOVEMENT, SD_MTID,
                         SD_OPSTAGE, SD_PLANTID, SD_QTY, SD_QTYKG, SD_REFNO, SD_SOURCE, SD_SRC,
                         SD_SUPPLIER)
                    VALUES (%s, %s, %s, %s, 'I', %s, 1, %s, %s, %s, %s, 'P', 1, 0)
                    """,
                    (
                        comp_id,
                        on,
                        int(user_id),
                        lot_number,
                        mt_id,
                        plant_id,
                        waste_nos,
                        waste_kg,
                        pd_id,
                    ),
                )

            for reason in reasons:
                cursor.execute(
                    """
                    INSERT INTO rejection_reason_details (Rej_PD_ID, Rejres_Qty, Rejtype_ID)
                    VALUES (%s, %s, %s)
                    """,
                    (pd_id, reason["quantity"], reason["rejectionTypeId"]),
                )

            # Keep dpr_bin_card_reasons so Machine DPR can show SF badges per bin after post.
            cursor.execute(
                "DELETE FROM dpr_bin_card_reasons WHERE card_id = %s",
                (int(card_id),),
            )
            for reason in reasons:
                cursor.execute(
                    """
                    INSERT INTO dpr_bin_card_reasons (card_id, rejection_type_id, quantity)
                    VALUES (%s, %s, %s)
                    """,
                    (int(card_id), reason["rejectionTypeId"], reason["quantity"]),
                )

            qa_via = str(weigh_qa.get("qaStatus") or "P").strip().upper()
            qa_via_weigh = qa_via if qa_via in ("A", "R") else "N"
            cursor.execute(
                """
                UPDATE dpr_bin_cards
                SET status = 'posted',
                    bins_count = %s,
                    produced_qty = %s,
                    weight_kg = %s,
                    sf_reject_nos = %s,
                    sf_reject_kg = %s,
                    wastage_nos = %s,
                    wastage_kg = %s,
                    scrap_qty = %s,
                    heat_no = %s,
                    rd_id = %s,
                    tool_id = %s,
                    comp_id = %s,
                    pd_id = %s,
                    review_id = COALESCE(%s, review_id),
                    lot_no = %s,
                    qa_via_weigh = %s,
                    shift_code = %s,
                    ot_flag = %s,
                    ot_from = %s,
                    ot_to = %s,
                    ecs_id = %s,
                    posted_by = %s,
                    posted_at = %s
                WHERE id = %s AND status = 'pending'
                """,
                (
                    bins_count,
                    produced,
                    weight,
                    sf_nos,
                    sf_kg,
                    waste_nos,
                    waste_kg,
                    scrap,
                    heat_no,
                    rd_id,
                    tool_id,
                    comp_id,
                    pd_id,
                    review_id,
                    lot_number,
                    qa_via_weigh,
                    shift_code,
                    ot_flag,
                    ot_from_val,
                    ot_to_val,
                    ecs_id,
                    int(user_id),
                    posted_at,
                    int(card_id),
                ),
            )
            if cursor.rowcount != 1:
                raise ValueError("This card is already posted")

            _sync_dpr_produced(
                cursor,
                production_date,
                machine_id,
                part_no,
                operator_id,
                str(tool.get("toolNo") or "") or None,
                updated_by,
                shift_code,
                ot_flag,
                review_id=review_id,
            )

    if posted_replay is not None:
        lot_number, pd_id = posted_replay

    saved = fetch_one(_CARD_SELECT + " WHERE b.id = %s", (int(card_id),))
    return {
        "ok": True,
        "lotNumber": lot_number,
        "pdId": pd_id,
        "card": _card_row(saved) if saved else None,
    }


def bin_tag_copies(qr_token: str, bins: Optional[int] = None) -> Dict[str, Any]:
    """Pages for the identification tag. Pending prints one; posted prints one per bin."""
    card = get_bin_card_by_token(qr_token)
    if not card:
        raise ValueError("Tag not found")
    posted = card["status"] == "posted"
    if posted:
        count = int(bins) if bins else int(card.get("binsCount") or 1)
    else:
        count = 1
    if count < 1:
        raise ValueError("Bins must be at least 1")
    count = min(count, 50)
    return {
        "card": card,
        "posted": posted,
        "copies": [{"index": i, "total": count} for i in range(1, count + 1)],
    }
