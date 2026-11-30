"""ERP component stock helpers for Laser Welding child-parts inspect.

Mirrors ComponentServiceImpl.reduceStock() and FG segregation writes.
Validated against live comp_transaction rows where CT_SOURCE = 18.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .config import Config
from .db import fetch_all, fetch_one

LW_ERP_PLANT_ID = int(getattr(Config, "LW_ERP_PLANT_ID", 1))
LW_FG_STAGE_ID = int(getattr(Config, "LW_FG_STAGE_ID", 6))
LW_FG_NEXT_STAGES = (
    LW_FG_STAGE_ID,
    LW_FG_STAGE_ID + 100,
    LW_FG_STAGE_ID + 200,
    LW_FG_STAGE_ID + 300,
)
LW_WHITELIST_ERP_PLANT_ID = int(getattr(Config, "LW_WHITELIST_ERP_PLANT_ID", 2))
LW_WHITELIST_ERP_PLANT_IDS = (1, 2)
LW_WHITELIST_PART_INSPECTION_STAGE_ID = int(
    getattr(Config, "LW_WHITELIST_PART_INSPECTION_STAGE_ID", 19)
)
LW_WHITELIST_PART_INSPECTION_NEXT_STAGES = (
    LW_WHITELIST_PART_INSPECTION_STAGE_ID,
    LW_WHITELIST_PART_INSPECTION_STAGE_ID + 100,
    LW_WHITELIST_PART_INSPECTION_STAGE_ID + 200,
    LW_WHITELIST_PART_INSPECTION_STAGE_ID + 300,
)
LW_FG_STAGE_IDS = (
    LW_FG_STAGE_ID,
    LW_WHITELIST_PART_INSPECTION_STAGE_ID,
)
LW_PACKING_ERP_PLANT_ID = int(getattr(Config, "LW_PACKING_ERP_PLANT_ID", 2))
LW_PACKING_INWARD_STAGE_ID = int(getattr(Config, "LW_PACKING_INWARD_STAGE_ID", 6))
LW_WHITELIST_QA_OUTWARD_STAGE_ID = int(
    getattr(Config, "LW_WHITELIST_QA_OUTWARD_STAGE_ID", 6)
)
LW_WHITELIST_PACK_INWARD_OP_STAGE = int(
    getattr(Config, "LW_WHITELIST_PACK_INWARD_OP_STAGE", 19)
)
LW_WHITELIST_PACK_INWARD_NEXT_STAGE = int(
    getattr(Config, "LW_WHITELIST_PACK_INWARD_NEXT_STAGE", 6)
)
CT_SOURCE_STOCK_TRANSFER = int(getattr(Config, "LW_CT_SOURCE_STOCK_TRANSFER", 18))
CT_SOURCE_WHITELIST_REDUCE = int(getattr(Config, "LW_WHITELIST_CT_SOURCE_REDUCE", 1))
LW_WHITELIST_REDUCE_OP_STAGE = int(getattr(Config, "LW_WHITELIST_REDUCE_OP_STAGE", 1))
CR_SRC_FG_SEGREGATION = int(getattr(Config, "LW_CR_SRC_FG_SEGREGATION", 9))


def _now() -> datetime:
    return datetime.now()


def _user_id(user_id: Optional[int]) -> int:
    return int(user_id) if user_id is not None else 0


def resolve_comp_id(part_number: str, cursor: Any = None) -> int:
    part = str(part_number or "").strip()
    if not part:
        raise ValueError("Part number is required")
    sql = """
        SELECT CO_ID AS comp_id
        FROM components
        WHERE TRIM(CO_PARTNO) = %s AND CO_ACTIVEYN = 'Y'
        LIMIT 1
    """
    if cursor is not None:
        cursor.execute(sql, (part,))
        row = cursor.fetchone()
    else:
        row = fetch_one(sql, (part,))
    if not row or not row.get("comp_id"):
        raise ValueError(
            f"No active component record for part {part!r} — "
            "ITEM_MASTER SS part must exist in components"
        )
    return int(row["comp_id"])


def _norm_supplier_id(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def fetch_lot_inventory(
    comp_id: int,
    plant_id: int = LW_ERP_PLANT_ID,
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    stages = tuple(next_stages or LW_FG_NEXT_STAGES)
    stage_placeholders = ", ".join(["%s"] * len(stages))
    sql = f"""
        SELECT
            CT_LOT_DC AS lot_no,
            COALESCE(SUM(
                CASE
                    WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                    WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction
        WHERE CT_COMPID = %s
          AND CT_PLANTID = %s
          AND CT_NEXTSTAGE IN ({stage_placeholders})
        GROUP BY CT_LOT_DC
        HAVING qty > 0
        ORDER BY CT_LOT_DC
    """
    params: Tuple[Any, ...] = (comp_id, plant_id, *stages)
    if cursor is not None:
        cursor.execute(sql, params)
        rows = cursor.fetchall() or []
    else:
        rows = fetch_all(sql, params)
    return [
        {
            "lotNo": str(r.get("lot_no") or "").strip(),
            "availableQty": int(float(r.get("qty") or 0)),
        }
        for r in rows
        if str(r.get("lot_no") or "").strip()
    ]


def fetch_lot_inventory_plants(
    comp_id: int,
    plant_ids: Sequence[int],
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    """Lot inventory grouped by lot number and plant (whitelist units 1+2)."""
    plants = tuple(int(p) for p in plant_ids if p is not None)
    if not plants:
        return []
    stages = tuple(next_stages or LW_FG_NEXT_STAGES)
    plant_placeholders = ", ".join(["%s"] * len(plants))
    stage_placeholders = ", ".join(["%s"] * len(stages))
    sql = f"""
        SELECT
            CT_LOT_DC AS lot_no,
            CT_PLANTID AS plant_id,
            COALESCE(SUM(
                CASE
                    WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                    WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction
        WHERE CT_COMPID = %s
          AND CT_PLANTID IN ({plant_placeholders})
          AND CT_NEXTSTAGE IN ({stage_placeholders})
        GROUP BY CT_LOT_DC, CT_PLANTID
        HAVING qty > 0
        ORDER BY CT_LOT_DC, CT_PLANTID
    """
    params: Tuple[Any, ...] = (comp_id, *plants, *stages)
    if cursor is not None:
        cursor.execute(sql, params)
        rows = cursor.fetchall() or []
    else:
        rows = fetch_all(sql, params)
    return [
        {
            "lotNo": str(r.get("lot_no") or "").strip(),
            "availableQty": int(float(r.get("qty") or 0)),
            "plantId": int(r.get("plant_id") or 0),
        }
        for r in rows
        if str(r.get("lot_no") or "").strip() and int(r.get("plant_id") or 0) > 0
    ]


def _fetch_eligible_lot_buckets(
    comp_id: int,
    plant_id: int,
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    """Eligible lots only (no untagged O): bifurcate I−O by supplier bucket."""
    stages = tuple(next_stages or LW_FG_NEXT_STAGES)
    stage_placeholders = ", ".join(["%s"] * len(stages))
    sql = f"""
        SELECT
            ct.CT_LOT_DC AS lot_no,
            CASE
                WHEN ct.CT_MOVEMENT = 'I' THEN
                    COALESCE(NULLIF(om.CM_SUPPLIERID, 0), COALESCE(ct.ct_lot_supplier_id, 0), 0)
                ELSE
                    COALESCE(ct.ct_lot_supplier_id, 0)
            END AS supplier_id,
            COALESCE(SUM(
                CASE
                    WHEN ct.CT_MOVEMENT = 'I' THEN ct.CT_QTY
                    WHEN ct.CT_MOVEMENT = 'O' THEN -ct.CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction ct
        LEFT JOIN comp_inwarddetails cd
            ON cd.CD_ID = ct.CT_CDID AND ct.CT_CDID > 0
        LEFT JOIN comp_inwardmaster om
            ON om.CM_ID = cd.CD_CMID
        WHERE ct.CT_COMPID = %s
          AND ct.CT_PLANTID = %s
          AND ct.CT_NEXTSTAGE IN ({stage_placeholders})
          AND ct.CT_LOT_DC IS NOT NULL
          AND TRIM(ct.CT_LOT_DC) <> ''
          AND ct.CT_LOT_DC NOT IN (
            SELECT DISTINCT o.CT_LOT_DC
            FROM comp_transaction o
            WHERE o.CT_COMPID = %s
              AND o.CT_PLANTID = %s
              AND o.CT_NEXTSTAGE IN ({stage_placeholders})
              AND o.CT_MOVEMENT = 'O'
              AND COALESCE(o.ct_lot_supplier_id, 0) = 0
              AND o.CT_LOT_DC IS NOT NULL
              AND TRIM(o.CT_LOT_DC) <> ''
          )
        GROUP BY ct.CT_LOT_DC, supplier_id
        HAVING qty > 0
        ORDER BY ct.CT_LOT_DC, supplier_id
    """
    params: Tuple[Any, ...] = (
        comp_id,
        plant_id,
        *stages,
        comp_id,
        plant_id,
        *stages,
    )
    if cursor is not None:
        cursor.execute(sql, params)
        rows = cursor.fetchall() or []
    else:
        rows = fetch_all(sql, params)
    out: List[Dict[str, Any]] = []
    for r in rows:
        lot_no = str(r.get("lot_no") or "").strip()
        if not lot_no:
            continue
        out.append(
            {
                "lotNo": lot_no,
                "availableQty": int(float(r.get("qty") or 0)),
                "supplierId": _norm_supplier_id(r.get("supplier_id")),
            }
        )
    return out


def _fetch_eligible_lot_buckets_plants(
    comp_id: int,
    plant_ids: Sequence[int],
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    plants = tuple(int(p) for p in plant_ids if p is not None)
    if not plants:
        return []
    stages = tuple(next_stages or LW_FG_NEXT_STAGES)
    plant_placeholders = ", ".join(["%s"] * len(plants))
    stage_placeholders = ", ".join(["%s"] * len(stages))
    sql = f"""
        SELECT
            ct.CT_LOT_DC AS lot_no,
            ct.CT_PLANTID AS plant_id,
            CASE
                WHEN ct.CT_MOVEMENT = 'I' THEN
                    COALESCE(NULLIF(om.CM_SUPPLIERID, 0), COALESCE(ct.ct_lot_supplier_id, 0), 0)
                ELSE
                    COALESCE(ct.ct_lot_supplier_id, 0)
            END AS supplier_id,
            COALESCE(SUM(
                CASE
                    WHEN ct.CT_MOVEMENT = 'I' THEN ct.CT_QTY
                    WHEN ct.CT_MOVEMENT = 'O' THEN -ct.CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction ct
        LEFT JOIN comp_inwarddetails cd
            ON cd.CD_ID = ct.CT_CDID AND ct.CT_CDID > 0
        LEFT JOIN comp_inwardmaster om
            ON om.CM_ID = cd.CD_CMID
        WHERE ct.CT_COMPID = %s
          AND ct.CT_PLANTID IN ({plant_placeholders})
          AND ct.CT_NEXTSTAGE IN ({stage_placeholders})
          AND ct.CT_LOT_DC IS NOT NULL
          AND TRIM(ct.CT_LOT_DC) <> ''
          AND NOT EXISTS (
            SELECT 1
            FROM comp_transaction o
            WHERE o.CT_COMPID = ct.CT_COMPID
              AND o.CT_PLANTID = ct.CT_PLANTID
              AND o.CT_LOT_DC = ct.CT_LOT_DC
              AND o.CT_NEXTSTAGE IN ({stage_placeholders})
              AND o.CT_MOVEMENT = 'O'
              AND COALESCE(o.ct_lot_supplier_id, 0) = 0
          )
        GROUP BY ct.CT_LOT_DC, ct.CT_PLANTID, supplier_id
        HAVING qty > 0
        ORDER BY ct.CT_LOT_DC, ct.CT_PLANTID, supplier_id
    """
    params: Tuple[Any, ...] = (comp_id, *plants, *stages, *stages)
    if cursor is not None:
        cursor.execute(sql, params)
        rows = cursor.fetchall() or []
    else:
        rows = fetch_all(sql, params)
    out: List[Dict[str, Any]] = []
    for r in rows:
        lot_no = str(r.get("lot_no") or "").strip()
        plant_id = int(r.get("plant_id") or 0)
        if not lot_no or plant_id <= 0:
            continue
        out.append(
            {
                "lotNo": lot_no,
                "availableQty": int(float(r.get("qty") or 0)),
                "supplierId": _norm_supplier_id(r.get("supplier_id")),
                "plantId": plant_id,
            }
        )
    return out


def fetch_lot_inventory_for_supplier(
    comp_id: int,
    plant_id: int = LW_ERP_PLANT_ID,
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
    supplier_id: int = 0,
) -> List[Dict[str, Any]]:
    """Bifurcated available qty for one supplier (0 = in-house).

    Eligible lots: no untagged O (ct_lot_supplier_id=0). Supplier >0 → that bucket only.
    In-house (0): bucket 0 on eligible lots, plus full unsplit qty on ineligible lots.
    """
    sid = _norm_supplier_id(supplier_id)
    buckets = _fetch_eligible_lot_buckets(
        comp_id, plant_id, cursor, next_stages=next_stages
    )
    if sid > 0:
        return [
            {
                "lotNo": r["lotNo"],
                "availableQty": r["availableQty"],
                "supplierId": sid,
            }
            for r in buckets
            if int(r.get("supplierId") or 0) == sid
        ]

    out: List[Dict[str, Any]] = [
        {
            "lotNo": r["lotNo"],
            "availableQty": r["availableQty"],
            "supplierId": 0,
        }
        for r in buckets
        if int(r.get("supplierId") or 0) == 0
    ]
    eligible_lots = {r["lotNo"] for r in buckets}
    for row in fetch_lot_inventory(
        comp_id, plant_id, cursor, next_stages=next_stages
    ):
        if row["lotNo"] in eligible_lots:
            continue
        out.append(
            {
                "lotNo": row["lotNo"],
                "availableQty": row["availableQty"],
                "supplierId": 0,
            }
        )
    out.sort(key=lambda x: x["lotNo"])
    return out


def fetch_lot_inventory_plants_for_supplier(
    comp_id: int,
    plant_ids: Sequence[int],
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
    supplier_id: int = 0,
) -> List[Dict[str, Any]]:
    sid = _norm_supplier_id(supplier_id)
    buckets = _fetch_eligible_lot_buckets_plants(
        comp_id, plant_ids, cursor, next_stages=next_stages
    )
    if sid > 0:
        return [
            {
                "lotNo": r["lotNo"],
                "availableQty": r["availableQty"],
                "supplierId": sid,
                "plantId": r["plantId"],
            }
            for r in buckets
            if int(r.get("supplierId") or 0) == sid
        ]

    out: List[Dict[str, Any]] = [
        {
            "lotNo": r["lotNo"],
            "availableQty": r["availableQty"],
            "supplierId": 0,
            "plantId": r["plantId"],
        }
        for r in buckets
        if int(r.get("supplierId") or 0) == 0
    ]
    eligible_keys = {(r["lotNo"], r["plantId"]) for r in buckets}
    for row in fetch_lot_inventory_plants(
        comp_id, plant_ids, cursor, next_stages=next_stages
    ):
        key = (row["lotNo"], row["plantId"])
        if key in eligible_keys:
            continue
        out.append(
            {
                "lotNo": row["lotNo"],
                "availableQty": row["availableQty"],
                "supplierId": 0,
                "plantId": row["plantId"],
            }
        )
    out.sort(key=lambda x: (x["lotNo"], x["plantId"]))
    return out


def fetch_suppliers_for_component(
    comp_id: int,
    plant_ids: Sequence[int],
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
) -> List[Dict[str, Any]]:
    """Suppliers with positive eligible bifurcated stock for this component."""
    plants = tuple(int(p) for p in plant_ids if p is not None)
    if not plants:
        return []
    if len(plants) == 1:
        buckets = _fetch_eligible_lot_buckets(
            comp_id, plants[0], cursor, next_stages=next_stages
        )
    else:
        buckets = _fetch_eligible_lot_buckets_plants(
            comp_id, plants, cursor, next_stages=next_stages
        )
    seen: Dict[int, None] = {}
    for r in buckets:
        sid = int(r.get("supplierId") or 0)
        if sid > 0:
            seen[sid] = None
    if not seen:
        return []
    ids = tuple(sorted(seen.keys()))
    ph = ", ".join(["%s"] * len(ids))
    sql = f"""
        SELECT SS_Id AS id, TRIM(SS_Name) AS name
        FROM supplier
        WHERE SS_Id IN ({ph})
        ORDER BY SS_Name
    """
    if cursor is not None:
        cursor.execute(sql, ids)
        rows = cursor.fetchall() or []
    else:
        rows = fetch_all(sql, ids)
    return [
        {"id": int(r["id"]), "name": str(r.get("name") or "").strip()}
        for r in rows
        if int(r.get("id") or 0) > 0
    ]


def lot_inventory_map(
    comp_id: int,
    plant_id: int = LW_ERP_PLANT_ID,
    cursor: Any = None,
    *,
    next_stages: Optional[Sequence[int]] = None,
    supplier_id: Optional[int] = None,
) -> Dict[str, int]:
    if supplier_id is None:
        rows = fetch_lot_inventory(
            comp_id, plant_id, cursor, next_stages=next_stages
        )
    else:
        rows = fetch_lot_inventory_for_supplier(
            comp_id,
            plant_id,
            cursor,
            next_stages=next_stages,
            supplier_id=_norm_supplier_id(supplier_id),
        )
    return {row["lotNo"]: row["availableQty"] for row in rows}


def validate_lot_lines(
    part_number: str,
    lines: Sequence[Dict[str, Any]],
    *,
    plant_id: int = LW_ERP_PLANT_ID,
    cursor: Any = None,
    next_stages: Optional[Sequence[int]] = None,
) -> None:
    comp_id = resolve_comp_id(part_number, cursor)
    for line in lines:
        lot_no = str(
            line.get("sourceLotNo")
            or line.get("source_lot_no")
            or line.get("lotNo")
            or line.get("lot_no")
            or ""
        ).strip()
        if not lot_no:
            continue
        insp = int(line.get("inspectedQty") or line.get("inspected_qty") or 0)
        qa = int(line.get("qaQty") or line.get("qa_qty") or 0)
        if insp <= 0 and qa <= 0:
            continue
        line_plant = line.get("plantId") or line.get("plant_id")
        line_plant_id = int(line_plant) if line_plant is not None else plant_id
        sid = _norm_supplier_id(
            line.get("supplierId")
            if line.get("supplierId") is not None
            else line.get("supplier_id")
        )
        # Prefer supplier bucket when present; fall back to unsplit physical stock.
        inv_supplier = lot_inventory_map(
            comp_id,
            line_plant_id,
            cursor,
            next_stages=next_stages,
            supplier_id=sid,
        )
        available = inv_supplier.get(lot_no)
        if available is None:
            inv_all = lot_inventory_map(
                comp_id, line_plant_id, cursor, next_stages=next_stages
            )
            available = inv_all.get(lot_no)
        if available is None:
            raise ValueError(
                f"Lot {lot_no} has no available stock for part {part_number} "
                f"in plant {line_plant_id}"
            )
        unsplit = lot_inventory_map(
            comp_id, line_plant_id, cursor, next_stages=next_stages
        ).get(lot_no)
        if unsplit is not None:
            available = min(int(available), int(unsplit))
        if insp > available:
            raise ValueError(
                f"Inspected QTY ({insp}) exceeds available stock ({available}) "
                f"for lot {lot_no}"
            )
        if qa > insp:
            raise ValueError(f"QA cannot exceed Inspected QTY for lot {lot_no}")


def _lock_lot_stock(cursor: Any, lot_no: str) -> Dict[str, Any]:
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
    if not row:
        raise ValueError(f"Lot stock record not found for lot {lot_no}")
    return row


def _lock_component_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    stage_id: int,
) -> Dict[str, Any]:
    cursor.execute(
        """
        SELECT *
        FROM comp_stock
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        FOR UPDATE
        """,
        (comp_id, plant_id, stage_id),
    )
    row = cursor.fetchone()
    if not row:
        raise ValueError(
            f"Component stock not found for comp_id={comp_id}, "
            f"plant={plant_id}, stage={stage_id}"
        )
    return row


def _insert_outward_transaction(
    cursor: Any,
    *,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    lot_no: str,
    qty: int,
    user_id: Optional[int],
    txn_time: datetime,
    op_stage: Optional[int] = None,
    next_stage: Optional[int] = None,
    ct_source: Optional[int] = None,
    ct_lot_supplier_id: int = 0,
) -> None:
    """Insert outward comp_transaction row (CT_SOURCE 18 stock transfer or 9 FG segregation)."""
    if qty <= 0:
        return
    op = int(op_stage if op_stage is not None else stage_id)
    nxt = int(next_stage if next_stage is not None else stage_id)
    fg_flag = "Y" if op in LW_FG_STAGE_IDS else "N"
    source = int(ct_source if ct_source is not None else CT_SOURCE_STOCK_TRANSFER)
    uid = _user_id(user_id)
    lot_supp = _norm_supplier_id(ct_lot_supplier_id)
    cursor.execute(
        """
        INSERT INTO comp_transaction (
            CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
            CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
            CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID, ct_lot_supplier_id,
            CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
        ) VALUES (%s, %s, 'O', %s, %s, %s, %s, %s, %s, 0, 0, 0, 0, %s, %s, %s, %s)
        """,
        (
            plant_id,
            comp_id,
            qty,
            op,
            nxt,
            fg_flag,
            source,
            lot_no,
            lot_supp,
            txn_time,
            uid,
            txn_time,
        ),
    )


def _insert_fg_segregation_outward(
    cursor: Any,
    *,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    lot_no: str,
    qty: int,
    user_id: Optional[int],
    txn_time: datetime,
    ct_lot_supplier_id: int = 0,
) -> None:
    """FG segregation outward — CT_SOURCE=9, stage → stage, QA qty only."""
    _insert_outward_transaction(
        cursor,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=stage_id,
        lot_no=lot_no,
        qty=qty,
        user_id=user_id,
        txn_time=txn_time,
        op_stage=stage_id,
        next_stage=stage_id,
        ct_source=CR_SRC_FG_SEGREGATION,
        ct_lot_supplier_id=ct_lot_supplier_id,
    )


def _update_lot_despatch(cursor: Any, lot_no: str, qty: int) -> None:
    if qty <= 0:
        return
    row = _lock_lot_stock(cursor, lot_no)
    despatch = int(row.get("CL_DESPATCH") or 0) + qty
    production = int(row.get("CL_PRODUCTION") or 0)
    adjustment = int(row.get("CL_ADJUSTMENT") or 0)
    scrap = int(row.get("CL_SCRAP") or 0)
    total = (production + adjustment) - (scrap + despatch)
    if total < 0:
        total = 0
    cursor.execute(
        """
        UPDATE comp_lotstock SET
            CL_DESPATCH = %s,
            CL_TOTAL = %s
        WHERE CL_LOTNO = %s
        """,
        (despatch, total, lot_no),
    )


def _reduce_component_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    qty: int,
) -> None:
    if qty <= 0:
        return
    row = _lock_component_stock(cursor, comp_id, plant_id, stage_id)
    current = int(float(row.get("CS_QTY") or 0))
    new_qty = current - qty
    if new_qty < 0:
        new_qty = 0
    cursor.execute(
        """
        UPDATE comp_stock SET CS_QTY = %s
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        """,
        (new_qty, comp_id, plant_id, stage_id),
    )


def reduce_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    lot_lines: Sequence[Dict[str, Any]],
    user_id: Optional[int] = None,
) -> None:
    """Outward stock transfer — comp_transaction (insp-qa), lotstock/stock (full insp)."""
    txn_time = _now()
    total_stock_qty = 0
    for line in lot_lines:
        lot_no = str(line.get("lotNo") or line.get("lot_no") or "").strip()
        stock_qty = int(line.get("qty") or 0)
        txn_qty = int(line.get("txnQty", stock_qty) or 0)
        if not lot_no or stock_qty <= 0:
            continue
        total_stock_qty += stock_qty
        if txn_qty > 0:
            _insert_outward_transaction(
                cursor,
                comp_id=comp_id,
                plant_id=plant_id,
                stage_id=stage_id,
                lot_no=lot_no,
                qty=txn_qty,
                user_id=user_id,
                txn_time=txn_time,
                ct_lot_supplier_id=_norm_supplier_id(
                    line.get("supplierId")
                    if line.get("supplierId") is not None
                    else line.get("supplier_id")
                ),
            )
        _update_lot_despatch(cursor, lot_no, stock_qty)

    if total_stock_qty <= 0:
        raise ValueError("No quantity to reduce from stock")

    _reduce_component_stock(cursor, comp_id, plant_id, stage_id, total_stock_qty)


def whitelist_reduce_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    lot_lines: Sequence[Dict[str, Any]],
    user_id: Optional[int] = None,
) -> None:
    """Whitelist inspect step 1 — txn (source 1, op 1→19) + comp_stock stage 19↓; no lotstock."""
    txn_time = _now()
    total_stock_qty = 0
    stock_stage = LW_WHITELIST_PART_INSPECTION_STAGE_ID
    for line in lot_lines:
        lot_no = str(line.get("lotNo") or line.get("lot_no") or "").strip()
        stock_qty = int(line.get("qty") or 0)
        if not lot_no or stock_qty <= 0:
            continue
        total_stock_qty += stock_qty
        _insert_outward_transaction(
            cursor,
            comp_id=comp_id,
            plant_id=plant_id,
            stage_id=stock_stage,
            lot_no=lot_no,
            qty=stock_qty,
            user_id=user_id,
            txn_time=txn_time,
            op_stage=LW_WHITELIST_REDUCE_OP_STAGE,
            next_stage=stock_stage,
            ct_source=CT_SOURCE_WHITELIST_REDUCE,
            ct_lot_supplier_id=_norm_supplier_id(
                line.get("supplierId")
                if line.get("supplierId") is not None
                else line.get("supplier_id")
            ),
        )

    if total_stock_qty <= 0:
        raise ValueError("No quantity to reduce from stock")

    _reduce_component_stock(cursor, comp_id, plant_id, stock_stage, total_stock_qty)


def _insert_inward_transaction(
    cursor: Any,
    *,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    lot_no: str,
    qty: int,
    user_id: Optional[int],
    txn_time: datetime,
    op_stage: Optional[int] = None,
    next_stage: Optional[int] = None,
) -> None:
    """Insert inward row — mirror of outward stock transfer (CT_MOVEMENT=I)."""
    if qty <= 0:
        return
    op = int(op_stage if op_stage is not None else stage_id)
    nxt = int(next_stage if next_stage is not None else stage_id)
    fg_flag = "Y" if op in LW_FG_STAGE_IDS else "N"
    uid = _user_id(user_id)
    cursor.execute(
        """
        INSERT INTO comp_transaction (
            CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
            CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
            CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID,
            CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
        ) VALUES (%s, %s, 'I', %s, %s, %s, %s, %s, %s, 0, 0, 0, %s, %s, %s)
        """,
        (
            plant_id,
            comp_id,
            qty,
            op,
            nxt,
            fg_flag,
            CT_SOURCE_STOCK_TRANSFER,
            lot_no,
            txn_time,
            uid,
            txn_time,
        ),
    )


def _update_lot_inward(cursor: Any, lot_no: str, qty: int) -> None:
    """Reverse despatch effect — return qty to lot availability."""
    if qty <= 0:
        return
    row = _lock_lot_stock(cursor, lot_no)
    despatch = int(row.get("CL_DESPATCH") or 0) - qty
    if despatch < 0:
        despatch = 0
    production = int(row.get("CL_PRODUCTION") or 0)
    adjustment = int(row.get("CL_ADJUSTMENT") or 0)
    scrap = int(row.get("CL_SCRAP") or 0)
    total = (production + adjustment) - (scrap + despatch)
    if total < 0:
        total = 0
    cursor.execute(
        """
        UPDATE comp_lotstock SET
            CL_DESPATCH = %s,
            CL_TOTAL = %s
        WHERE CL_LOTNO = %s
        """,
        (despatch, total, lot_no),
    )


def _increase_component_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    qty: int,
    *,
    create_if_missing: bool = False,
) -> None:
    """Increase CS_QTY; optionally insert a new comp_stock row when none exists."""
    if qty <= 0:
        return
    cursor.execute(
        """
        SELECT *
        FROM comp_stock
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        FOR UPDATE
        """,
        (comp_id, plant_id, stage_id),
    )
    row = cursor.fetchone()
    if not row:
        if not create_if_missing:
            raise ValueError(
                f"Component stock not found for comp_id={comp_id}, "
                f"plant={plant_id}, stage={stage_id}"
            )
        cursor.execute(
            """
            INSERT INTO comp_stock (CS_COMPID, CS_PLANTID, CS_STAGEID, CS_QTY)
            VALUES (%s, %s, %s, %s)
            """,
            (comp_id, plant_id, stage_id, qty),
        )
        return
    current = int(float(row.get("CS_QTY") or 0))
    cursor.execute(
        """
        UPDATE comp_stock SET CS_QTY = %s
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        """,
        (current + qty, comp_id, plant_id, stage_id),
    )


def add_stock(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    lot_no: str,
    qty: int,
    user_id: Optional[int] = None,
) -> None:
    """Inward stock transfer — mirror of reduce_stock for packing whitelist parts."""
    lot_no = str(lot_no or "").strip()
    qty = int(qty or 0)
    if not lot_no or qty <= 0:
        raise ValueError("Lot number and quantity are required for inward stock")
    txn_time = _now()
    _insert_inward_transaction(
        cursor,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=stage_id,
        lot_no=lot_no,
        qty=qty,
        user_id=user_id,
        txn_time=txn_time,
    )
    _update_lot_inward(cursor, lot_no, qty)
    _increase_component_stock(cursor, comp_id, plant_id, stage_id, qty)


def fg_segregate(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    lot_no: str,
    qty: int,
    user_id: Optional[int] = None,
    *,
    stage_id: Optional[int] = None,
    update_lot_fg: bool = True,
    balance_inward: bool = False,
    supplier_id: int = 0,
) -> None:
    """FG Segregation — comp_transaction (source 9), reject row, optional CL_FG.

    Whitelist inspect passes balance_inward=True: full inspect was already outward
    (source 1, includes QA), so insert a CT-only packing-style inward (I, op 19→6,
    source 18, QA qty) before the QA outward. No comp_stock change on that inward.

    supplier_id stamps ct_lot_supplier_id on the QA outward so supplier bifurcation stays
    eligible (untagged O would force the lot onto the in-house-only path).
    """
    lot_no = str(lot_no or "").strip()
    qty = int(qty or 0)
    if not lot_no or qty <= 0:
        return

    txn_time = _now()
    effective_stage_id = int(stage_id if stage_id is not None else LW_FG_STAGE_ID)
    uid = _user_id(user_id)
    sid = _norm_supplier_id(supplier_id)

    if balance_inward:
        _insert_inward_transaction(
            cursor,
            comp_id=comp_id,
            plant_id=plant_id,
            stage_id=LW_WHITELIST_PACK_INWARD_OP_STAGE,
            lot_no=lot_no,
            qty=qty,
            user_id=user_id,
            txn_time=txn_time,
            op_stage=LW_WHITELIST_PACK_INWARD_OP_STAGE,
            next_stage=LW_WHITELIST_PACK_INWARD_NEXT_STAGE,
        )

    _insert_fg_segregation_outward(
        cursor,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=effective_stage_id,
        lot_no=lot_no,
        qty=qty,
        user_id=user_id,
        txn_time=txn_time,
        ct_lot_supplier_id=sid,
    )

    cursor.execute(
        "SELECT CO_WEIGHT AS weight FROM components WHERE CO_ID = %s LIMIT 1",
        (comp_id,),
    )
    comp_row = cursor.fetchone() or {}
    weight = float(comp_row.get("weight") or 0)
    qty_kg = round(qty * weight, 4)

    cursor.execute(
        """
        INSERT INTO comp_rejectdetails (
            CR_PLANT, CR_SOURCE, CR_SRC, CR_PDID, CR_CMID, CR_QAID,
            CR_COMPID, CR_OPSTAGE, CR_LOTNO, CR_NEXTSTAGE,
            CR_QTY, CR_QTYKG, CR_STATUS, CR_DATE, CR_LASTUPDATEDBY, CR_LASTUPDATED
        ) VALUES (%s, 'F', %s, 0, 0, 0, %s, %s, %s, %s, %s, %s, 'P', %s, %s, %s)
        """,
        (
            plant_id,
            CR_SRC_FG_SEGREGATION,
            comp_id,
            effective_stage_id,
            lot_no,
            effective_stage_id,
            qty,
            qty_kg,
            txn_time,
            uid,
            txn_time,
        ),
    )

    if update_lot_fg:
        cursor.execute(
            """
            SELECT CL_FG
            FROM comp_lotstock
            WHERE CL_LOTNO = %s
            FOR UPDATE
            """,
            (lot_no,),
        )
        row = cursor.fetchone()
        if row:
            cl_fg = int(row.get("CL_FG") or 0) - qty
            cursor.execute(
                "UPDATE comp_lotstock SET CL_FG = %s WHERE CL_LOTNO = %s",
                (cl_fg, lot_no),
            )


def whitelist_pack_inward(
    cursor: Any,
    comp_id: int,
    plant_id: int,
    lot_no: str,
    pack_qty: int,
    user_id: Optional[int] = None,
) -> None:
    """Whitelist pack — inward txn (op 19→6) + comp_stock stage 6↑ + CL_FG↑ if lot exists."""
    lot_no = str(lot_no or "").strip()
    qty = int(pack_qty or 0)
    if not lot_no or qty <= 0:
        raise ValueError("Lot number and quantity are required for whitelist pack inward")
    op_stage = LW_WHITELIST_PACK_INWARD_OP_STAGE
    next_stage = LW_WHITELIST_PACK_INWARD_NEXT_STAGE
    stock_plant = int(plant_id)
    _insert_inward_transaction(
        cursor,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=op_stage,
        lot_no=lot_no,
        qty=qty,
        user_id=user_id,
        txn_time=_now(),
        op_stage=op_stage,
        next_stage=next_stage,
    )
    _increase_component_stock(
        cursor,
        comp_id,
        stock_plant,
        next_stage,
        qty,
        create_if_missing=True,
    )
    cursor.execute(
        """
        SELECT CL_FG
        FROM comp_lotstock
        WHERE CL_LOTNO = %s
        FOR UPDATE
        """,
        (lot_no,),
    )
    lot_row = cursor.fetchone()
    if lot_row:
        cl_fg = int(lot_row.get("CL_FG") or 0) + qty
        cursor.execute(
            "UPDATE comp_lotstock SET CL_FG = %s WHERE CL_LOTNO = %s",
            (cl_fg, lot_no),
        )
