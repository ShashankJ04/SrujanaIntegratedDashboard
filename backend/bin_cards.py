"""Shop-floor bin cards and the weighing post into ERP production entry.

Stage 1 stores a pending card (operator, part, machine). Stage 2 posts that
card with the same writes as ERP ``insertProductionEntry``.
"""

from __future__ import annotations

import secrets
from datetime import date, datetime
from typing import Any, Dict, List, Optional, Sequence

from .db import execute, execute_insert, fetch_all, fetch_one, get_cursor
from .models import (
    current_shift_context,
    get_dpr_operator_options,
    get_dpr_part_options,
    normalize_shift_code,
)

_TABLE_READY = False


def fiscal_year_label(on: date) -> str:
    """Indian fiscal year label, April–March, e.g. 2026-09-25 → ``26-27``."""
    start = on.year if on.month >= 4 else on.year - 1
    end = start + 1
    return f"{str(start)[-2:]}-{str(end)[-2:]}"


def available_pieces(issued_pieces: Optional[float], used_pieces: Optional[float]) -> float:
    """Pieces still available: issued minus already produced, never negative."""
    issued = float(issued_pieces or 0)
    used = float(used_pieces or 0)
    remaining = issued - used
    return remaining if remaining > 0 else 0.0


def ensure_dpr_bin_cards_table() -> None:
    global _TABLE_READY
    if _TABLE_READY:
        return
    execute(
        """
        CREATE TABLE IF NOT EXISTS dpr_bin_cards (
            id INT NOT NULL AUTO_INCREMENT,
            production_date DATE NOT NULL,
            machine_id VARCHAR(32) NOT NULL,
            op_id INT NOT NULL,
            part_no VARCHAR(64) NOT NULL,
            comp_id INT NOT NULL DEFAULT 0,
            bins_count INT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'pending',
            produced_qty DECIMAL(18, 4) NULL,
            weight_kg DECIMAL(18, 4) NULL,
            sf_reject_nos DECIMAL(18, 4) NULL,
            sf_reject_kg DECIMAL(18, 4) NULL,
            wastage_nos DECIMAL(18, 4) NULL,
            wastage_kg DECIMAL(18, 4) NULL,
            scrap_qty DECIMAL(18, 4) NULL,
            heat_no VARCHAR(64) NULL,
            tool_id INT NULL,
            pd_id INT NULL,
            lot_no VARCHAR(64) NULL,
            created_by INT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            posted_by INT NULL,
            posted_at DATETIME NULL,
            PRIMARY KEY (id),
            KEY idx_dpr_bin_machine_date (machine_id, production_date, status),
            KEY idx_dpr_bin_status (status, production_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        """
    )
    _ensure_bin_card_columns()
    _TABLE_READY = True


def _column_exists(name: str) -> bool:
    row = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_bin_cards'
          AND COLUMN_NAME = %s
        """,
        (name,),
    )
    return bool(row and int(row.get("c") or 0) > 0)


def _ensure_bin_card_columns() -> None:
    if not _column_exists("qr_token"):
        execute(
            "ALTER TABLE dpr_bin_cards ADD COLUMN qr_token VARCHAR(64) NULL AFTER id"
        )
    if not _column_exists("machine_qty"):
        execute(
            "ALTER TABLE dpr_bin_cards ADD COLUMN machine_qty DECIMAL(18, 4) NULL AFTER bins_count"
        )
    index = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_bin_cards'
          AND INDEX_NAME = 'uq_dpr_bin_qr'
        """
    )
    missing = fetch_all(
        "SELECT id FROM dpr_bin_cards WHERE qr_token IS NULL OR qr_token = ''"
    )
    for row in missing:
        execute(
            "UPDATE dpr_bin_cards SET qr_token = %s WHERE id = %s",
            (secrets.token_urlsafe(16), int(row["id"])),
        )
    if not index or int(index.get("c") or 0) == 0:
        execute("ALTER TABLE dpr_bin_cards ADD UNIQUE KEY uq_dpr_bin_qr (qr_token)")
    if not _column_exists("shift_code"):
        execute(
            "ALTER TABLE dpr_bin_cards ADD COLUMN shift_code CHAR(1) NULL AFTER part_no"
        )
        execute(
            "UPDATE dpr_bin_cards SET shift_code = '1' WHERE shift_code IS NULL OR shift_code = ''"
        )
        execute(
            "ALTER TABLE dpr_bin_cards MODIFY shift_code CHAR(1) NOT NULL DEFAULT '1'"
        )
    execute(
        """
        CREATE TABLE IF NOT EXISTS dpr_bin_card_reasons (
            id INT NOT NULL AUTO_INCREMENT,
            card_id INT NOT NULL,
            rejection_type_id INT NOT NULL,
            quantity DECIMAL(18, 4) NOT NULL,
            PRIMARY KEY (id),
            KEY idx_dpr_bin_reason_card (card_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        """
    )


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
    return {
        "id": int(row["id"]),
        "productionDate": _iso_date(row.get("production_date")),
        "machineId": str(row.get("machine_id") or ""),
        "machineLabel": str(row.get("machine_name") or row.get("machine_id") or ""),
        "operatorId": int(row["op_id"]) if row.get("op_id") is not None else None,
        "operatorLabel": str(row.get("operator_name") or ""),
        "partNo": str(row.get("part_no") or ""),
        "shiftCode": normalize_shift_code(row.get("shift_code")),
        "partName": str(row.get("part_name") or ""),
        "compId": int(row.get("comp_id") or 0),
        "binsCount": int(row["bins_count"]) if row.get("bins_count") is not None else None,
        "machineQty": _num(row.get("machine_qty")),
        "qrToken": str(row.get("qr_token") or "") or None,
        "heatNo": str(row.get("heat_no") or "") or None,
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
    pending_ids = [
        int(c["id"])
        for c in cards
        if c.get("id") is not None and str(c.get("status") or "") == "pending"
    ]
    by_card = _draft_reasons_for_cards(pending_ids)
    for card in cards:
        if str(card.get("status") or "") == "pending":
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

    sf_kg = field("sfRejectKg", "shopfloor rejection (kg)")
    waste_nos = _whole_number(field("wastageNos", "setup wastage (nos)"), "setup wastage (nos)")
    waste_kg = field("wastageKg", "setup wastage (kg)")
    scrap = field("scrapQty", "scrap (kg)")
    if waste_nos == 0 and waste_kg > 0:
        raise ValueError("Enter setup wastage pieces before the kg")
    reasons = _parse_reasons_payload(payload.get("reasons"))
    sf_nos = int(sum(r["quantity"] for r in reasons))
    if sf_nos == 0 and sf_kg > 0:
        raise ValueError("Add a rejection reason before the rejection kg")
    return {
        "sfRejectNos": sf_nos,
        "sfRejectKg": sf_kg,
        "wastageNos": waste_nos,
        "wastageKg": waste_kg,
        "scrapQty": scrap,
        "reasons": reasons,
    }


_CARD_SELECT = """
    SELECT
        b.id, b.qr_token, b.production_date, b.machine_id, b.op_id, b.part_no, b.shift_code, b.comp_id,
        b.bins_count, b.machine_qty, b.status, b.produced_qty, b.weight_kg, b.heat_no,
        b.sf_reject_nos, b.sf_reject_kg, b.wastage_nos, b.wastage_kg, b.scrap_qty,
        b.lot_no, b.pd_id, b.created_at,
        COALESCE(o.OP_NAME, '') AS operator_name,
        COALESCE(pn.part_name, '') AS part_name,
        COALESCE(m.MCM_Name, '') AS machine_name,
        COALESCE(ct.CT_TOOLNO, '') AS tool_no
    FROM dpr_bin_cards b
    LEFT JOIN operators o ON o.OP_ID = b.op_id
    LEFT JOIN machinemaster m ON m.MCM_Id = b.machine_id
    LEFT JOIN components_tool ct ON ct.CT_ID = b.tool_id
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
    ensure_dpr_bin_cards_table()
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


def list_pending_bin_cards(production_date: Optional[str] = None) -> List[Dict[str, Any]]:
    ensure_dpr_bin_cards_table()
    if production_date:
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


def list_posted_bin_cards(production_date: Optional[str] = None, limit: int = 40) -> List[Dict[str, Any]]:
    ensure_dpr_bin_cards_table()
    if production_date:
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
    return [_card_row(r) for r in rows]


def get_bin_card_by_token(qr_token: str) -> Optional[Dict[str, Any]]:
    ensure_dpr_bin_cards_table()
    tok = str(qr_token or "").strip()
    if not tok:
        return None
    row = fetch_one(_CARD_SELECT + " WHERE b.qr_token = %s", (tok,))
    if not row:
        return None
    return _card_row(row)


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


def create_bin_card(
    machine_id: str,
    production_date: str,
    operator_id: int,
    part_no: str,
    machine_qty: Any,
    created_by: int,
    shift_code: Any = None,
    losses: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    ensure_dpr_bin_cards_table()
    mid = str(machine_id or "").strip()
    part = str(part_no or "").strip()
    if not mid or not part:
        raise ValueError("Machine and part are required")
    shift = normalize_shift_code(shift_code, required=True)
    try:
        date.fromisoformat(production_date)
    except (TypeError, ValueError):
        raise ValueError("Invalid production date")
    live_date = current_shift_context()["reviewDate"]
    if production_date not in (date.today().isoformat(), live_date):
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
    draft = _parse_losses_payload(losses or {}, default_zero=True)
    already = fetch_one(
        """
        SELECT id FROM dpr_bin_cards
        WHERE machine_id = %s AND production_date = %s AND part_no = %s
          AND shift_code = %s
          AND status <> 'void'
        LIMIT 1
        """,
        (mid, production_date, part, shift),
    )
    if already:
        raise ValueError("This part is already in a bin. Print the existing tag.")

    operators = {int(o["id"]) for o in get_dpr_operator_options()}
    if int(operator_id) not in operators:
        raise ValueError("Select an active operator")
    parts = {str(p.get("part_no") or "").strip().lower() for p in get_dpr_part_options()}
    if part.lower() not in parts:
        raise ValueError("Select a part from the list")

    known_types = {int(t["id"]) for t in _rejection_types()}
    for reason in draft["reasons"]:
        if reason["rejectionTypeId"] not in known_types:
            raise ValueError("Rejection type is not valid")

    comp_id = _component_id_for_part(part)
    new_id = execute_insert(
        """
        INSERT INTO dpr_bin_cards
            (qr_token, production_date, machine_id, op_id, part_no, shift_code, comp_id,
             machine_qty, status, created_by,
             sf_reject_nos, sf_reject_kg, wastage_nos, wastage_kg, scrap_qty)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'pending', %s, %s, %s, %s, %s, %s)
        """,
        (
            secrets.token_urlsafe(16),
            production_date,
            mid,
            int(operator_id),
            part,
            shift,
            comp_id,
            qty,
            int(created_by),
            draft["sfRejectNos"],
            draft["sfRejectKg"],
            draft["wastageNos"],
            draft["wastageKg"],
            draft["scrapQty"],
        ),
    )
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


def _schedule_rows(part_no: str, plant_id: int, machine_id: str, on: date) -> List[Dict[str, Any]]:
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
          AND PS_MCID = %s
        """,
        (on.month, on.year, plant_id, part_no, machine_id),
    )
    return list(rows)


def _pick_schedule(
    rows: Sequence[Dict[str, Any]], tool_id: Optional[int], on: date
) -> Dict[str, Any]:
    if not rows:
        raise ValueError("This part is not on the released schedule for this machine")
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
    sm_id: int, comp_id: int, ps_id: int, tool_id: int, rm_id: int, heat_no: str
) -> float:
    issued_row = fetch_one(
        """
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
        GROUP BY RT_RMID
        """,
        (sm_id, comp_id, tool_id, rm_id, heat_no),
    )
    issued = None if not issued_row or issued_row.get("aval_qty") is None else float(issued_row["aval_qty"])
    used_row = fetch_one(
        """
        SELECT SUM(PD_PRODQTY) AS used_qty
        FROM production_details
        WHERE PD_PSID = %s AND PD_RMID = %s AND PD_HEATNO = %s
        """,
        (ps_id, rm_id, heat_no),
    )
    used = float((used_row or {}).get("used_qty") or 0)
    return available_pieces(issued, used)


def get_bin_card_form(card_id: int) -> Dict[str, Any]:
    ensure_dpr_bin_cards_table()
    row = fetch_one(_CARD_SELECT + " WHERE b.id = %s", (int(card_id),))
    if not row:
        raise ValueError("Bin card not found")
    card = _card_row(row)
    if card["status"] != "pending":
        raise ValueError("This card is already posted")
    on = date.fromisoformat(card["productionDate"])
    plant = _machine_plant(card["machineId"])
    plant_id = int(plant["plant_id"])
    schedules = _schedule_rows(card["partNo"], plant_id, card["machineId"], on)
    tools = _ppc_tools(card["partNo"])
    schedule = None
    heats: List[Dict[str, Any]] = []
    schedule_error = ""
    try:
        tool_hint = tools[0]["id"] if len(tools) == 1 else None
        schedule = _pick_schedule(schedules, tool_hint, on)
        heats = _heats(int(schedule["sm_id"]), int(schedule["comp_id"]), plant_id)
    except ValueError as exc:
        schedule_error = str(exc)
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
                        "pieces": _remaining_pieces(
                            int(schedule["sm_id"]),
                            int(schedule["comp_id"]),
                            int(schedule["ps_id"]),
                            int(tool["id"]),
                            int(heat["rmId"]),
                            heat["heatNo"],
                        ),
                    }
                )
    card = _attach_draft_reasons([card])[0]
    return {
        "card": card,
        "tools": tools,
        "heats": heats,
        "availability": availability,
        "rejectionTypes": _rejection_types(),
        "reasons": card.get("reasons") or [],
        "scheduleError": schedule_error,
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
) -> None:
    cursor.execute(
        """
        SELECT COALESCE(SUM(produced_qty), 0) AS qty
        FROM dpr_bin_cards
        WHERE status = 'posted'
          AND production_date = %s
          AND machine_id = %s
          AND part_no = %s
          AND shift_code = %s
        """,
        (production_date, machine_id, part_no, shift_code),
    )
    summed = cursor.fetchone() or {}
    produced = float(summed.get("qty") or 0)
    cursor.execute(
        """
        SELECT id FROM dpr_daily_review
        WHERE review_date = %s AND machine_id = %s AND part_no = %s AND shift_code = %s
          AND ot_flag = 'N'
        LIMIT 1
        FOR UPDATE
        """,
        (production_date, machine_id, part_no, shift_code),
    )
    existing = cursor.fetchone()
    if existing:
        cursor.execute(
            """
            UPDATE dpr_daily_review
            SET produced_qty = %s, updated_by = %s
            WHERE id = %s
            """,
            (produced, updated_by, existing["id"]),
        )
        return
    cursor.execute(
        """
        INSERT INTO dpr_daily_review
            (review_date, machine_id, op_id, part_no, shift_code, tool_no, planned_qty,
             produced_qty, remarks, created_by, updated_by)
        VALUES (%s, %s, %s, %s, %s, %s, 0, %s, '', %s, %s)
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
    ensure_dpr_bin_cards_table()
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
    losses = _parse_losses_payload(payload, default_zero=False)
    sf_kg = losses["sfRejectKg"]
    waste_nos = losses["wastageNos"]
    waste_kg = losses["wastageKg"]
    scrap = losses["scrapQty"]
    reasons = losses["reasons"]
    # Java updateProductionEntry sets SF reject pieces to the sum of the reason rows.
    sf_nos = int(losses["sfRejectNos"])
    if sf_nos > produced:
        raise ValueError("Shopfloor rejection cannot exceed qty")

    heat_no = str(payload.get("heatNo") or "").strip()
    if not heat_no:
        raise ValueError("Select an RM batch")
    try:
        tool_id = int(payload.get("toolId"))
    except (TypeError, ValueError):
        raise ValueError("Select a tool")

    with get_cursor() as cursor:
        cursor.execute(
            """
            SELECT id, production_date, machine_id, op_id, part_no, shift_code, status
            FROM dpr_bin_cards
            WHERE id = %s
            FOR UPDATE
            """,
            (int(card_id),),
        )
        card = cursor.fetchone()
        if not card:
            raise ValueError("Bin card not found")
        if str(card.get("status") or "") != "pending":
            raise ValueError("This card is already posted")

        production_date = _iso_date(card.get("production_date"))
        on = date.fromisoformat(production_date)
        machine_id = str(card.get("machine_id") or "").strip()
        part_no = str(card.get("part_no") or "").strip()
        operator_id = int(card["op_id"])

        plant = _machine_plant(machine_id)
        plant_id = int(plant["plant_id"])
        tools = {t["id"]: t for t in _ppc_tools(part_no)}
        tool = tools.get(tool_id)
        if not tool:
            raise ValueError("Selected tool is not active for this part")
        schedule = _pick_schedule(
            _schedule_rows(part_no, plant_id, machine_id, on), tool_id, on
        )
        heats = _heats(int(schedule["sm_id"]), int(schedule["comp_id"]), plant_id)
        heat = next((h for h in heats if h["heatNo"] == heat_no), None)
        if not heat:
            raise ValueError("RM batch is not issued for this part")
        if heat.get("rmId") is None:
            raise ValueError("RM batch has no material")
        rm_id = int(heat["rmId"])
        if tool.get("rmId") is not None and int(tool["rmId"]) != rm_id:
            raise ValueError("This batch is not the raw material for the selected tool")

        if reasons:
            cursor.execute("SELECT Rej_Id AS id FROM rejectedtype")
            known = {int(r["id"]) for r in cursor.fetchall()}
            for reason in reasons:
                if reason["rejectionTypeId"] not in known:
                    raise ValueError("Rejection type is not valid")

        remaining = _remaining_pieces(
            int(schedule["sm_id"]),
            int(schedule["comp_id"]),
            int(schedule["ps_id"]),
            tool_id,
            rm_id,
            heat_no,
        )
        if produced - remaining > 1e-6:
            raise ValueError(
                f"Qty exceeds RM available for this batch ({remaining:g} nos left)"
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
        pd_date = posted_at
        batch_no = heat.get("batchNo") or None
        comp_id = int(schedule["comp_id"])
        ps_id = int(schedule["ps_id"])

        cursor.execute(
            """
            INSERT INTO production_details
                (PD_BatchNO, PD_CMID, PD_CREATEDBY, PD_CREATEDDT, PD_DATE, PD_HEATNO,
                 PD_LASTUPDATEDBY, PD_LotNo, PD_MCID, PD_NETQTY, PD_OPERATION,
                 PD_PARENTPDID, PD_PLANTID, PD_PRODQTY, PD_PSID, PD_QASTATUS, PD_QTYKG,
                 PD_RMID, PD_SFREJECT, PD_SWQTY, PD_SCRAPQTY, PD_TOOLID, PD_OPID)
            VALUES (%s, 0, %s, %s, %s, %s, %s, %s, %s, 0, 1, 0, %s, %s, %s, 'P',
                    %s, %s, %s, %s, %s, %s, %s)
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
                produced,
                ps_id,
                weight,
                rm_id,
                sf_nos,
                waste_nos,
                scrap,
                tool_id,
                operator_id,
            ),
        )
        pd_id = int(cursor.lastrowid or 0)
        if not pd_id:
            raise RuntimeError("Production entry was not saved")

        offered = produced - sf_nos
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

        if sf_nos > 0:
            cursor.execute(
                """
                INSERT INTO comp_rejectdetails
                    (CR_CMID, CR_COMPID, CR_DATE, CR_LASTUPDATEDBY, CR_LOTNO, CR_NEXTSTAGE,
                     CR_OPSTAGE, CR_PDID, CR_PLANT, CR_QAID, CR_QTY, CR_QTYKG, CR_SOURCE,
                     CR_SRC, CR_STATUS)
                VALUES (0, %s, %s, %s, %s, 0, 1, %s, %s, 0, %s, %s, 'P', 11, 'P')
                """,
                (comp_id, on, int(user_id), lot_number, pd_id, plant_id, sf_nos, sf_kg),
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

        cursor.execute(
            "DELETE FROM dpr_bin_card_reasons WHERE card_id = %s",
            (int(card_id),),
        )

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
                tool_id = %s,
                comp_id = %s,
                pd_id = %s,
                lot_no = %s,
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
                tool_id,
                comp_id,
                pd_id,
                lot_number,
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
            normalize_shift_code(card.get("shift_code")),
        )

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
