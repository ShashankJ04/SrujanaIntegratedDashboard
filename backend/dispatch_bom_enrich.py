"""Hybrid BOM sales-order dispatch attribution for Dispatch between dates.

Prefer each schedule row's own status-7 SD_LOTSIZE. When that is zero, attribute
sales_order.INV_QTY from a matching parent BOM (same source as BOM Dispatch Details).

Parent→child linkage uses bom / bom_lin_item explosion (not components.CO_PARENTID),
because child schedule parts are often top-level components with CO_ID = CO_PARENTID.
"""

from __future__ import annotations

import logging
import re
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .db import fetch_all, fetch_one

logger = logging.getLogger(__name__)

BOM_ATTRIBUTED_STATUS = "BOM Dispatched"

_DISPATCHED_KEYS = ("Dispatched Qty(Nos)", "Dispatched Qty", "dispatched qty(nos)")
_REQUESTED_KEYS = ("Requested Qty(Nos)", "Requested Qty", "requested qty(nos)")
_PART_KEYS = ("Part No", "PartNo", "part no")
_CUSTOMER_KEYS = ("Customer", "CU_Name", "customer")
_STATUS_KEYS = ("Status", "status")


def _row_get(row: Dict[str, Any], candidates: Sequence[str]) -> Any:
    if not row:
        return None
    lower_map = {str(k).strip().lower(): k for k in row.keys()}
    for cand in candidates:
        key = lower_map.get(str(cand).strip().lower())
        if key is not None:
            return row.get(key)
    return None


def _row_set(row: Dict[str, Any], candidates: Sequence[str], value: Any) -> None:
    lower_map = {str(k).strip().lower(): k for k in row.keys()}
    for cand in candidates:
        key = lower_map.get(str(cand).strip().lower())
        if key is not None:
            row[key] = value
            return
    row[candidates[0]] = value


def _to_float(v: Any) -> float:
    if v is None or isinstance(v, bool):
        return 0.0
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, Decimal):
        return float(v)
    s = str(v).strip().replace(",", "")
    if not s:
        return 0.0
    try:
        return float(s)
    except ValueError:
        return 0.0


def _norm_part(part_no: Any) -> str:
    return str(part_no or "").strip().upper()


def _norm_customer(name: Any) -> str:
    return re.sub(r"\s+", " ", str(name or "").strip()).upper()


def _parse_report_date(raw: Any) -> Optional[date]:
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    s = str(raw).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(s[:10], fmt).date()
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).date()
    except ValueError:
        return None


def _load_bom_sales_orders(from_date: date, to_date: date) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
            TRIM(so.BOM_NO) AS bom_no,
            COALESCE(so.QTY, 0) AS qty,
            COALESCE(so.INV_QTY, 0) AS inv_qty,
            so.SO_DATE AS so_date,
            so.CUST_ID AS cust_id,
            COALESCE(c.CU_Name, '') AS customer_name
        FROM sales_order so
        INNER JOIN customer c ON c.cu_id = so.CUST_ID
        WHERE so.CATEGORY_ID = 2
          AND so.BOM_NO IS NOT NULL
          AND TRIM(so.BOM_NO) <> ''
          AND COALESCE(so.INV_QTY, 0) > 0
          AND so.SO_DATE BETWEEN %s AND %s
        """,
        (from_date, to_date),
    )
    out: List[Dict[str, Any]] = []
    for r in rows or []:
        bom_no = _norm_part(r.get("bom_no"))
        if not bom_no:
            continue
        out.append(
            {
                "bom_no": bom_no,
                "qty": _to_float(r.get("qty")),
                "inv_qty": _to_float(r.get("inv_qty")),
                "so_date": r.get("so_date"),
                "cust_id": r.get("cust_id"),
                "customer_name": _norm_customer(r.get("customer_name")),
            }
        )
    return out


def _child_qty_map_for_bom(bom_no: str) -> Dict[str, float]:
    """Map child part no → qty per parent assembly for one BOM_NO.

    Includes the assembly itself at qty 1, plus exploded SS children.
    Falls back to raw bom_lin_item rows when explode returns nothing.
    """
    bn = _norm_part(bom_no)
    result: Dict[str, float] = {bn: 1.0}
    if not bn:
        return result

    bom = fetch_one(
        """
        SELECT bom_id
        FROM bom
        WHERE UPPER(TRIM(bom_no)) = %s
          AND is_latest_version = 'Y'
        LIMIT 1
        """,
        (bn,),
    )
    bom_id = str((bom or {}).get("bom_id") or "").strip()
    if not bom_id:
        return result

    try:
        from .bom_requirements import explode_bom_per_unit

        for leaf in explode_bom_per_unit(bom_id):
            pn = _norm_part(leaf.get("partNo"))
            if not pn:
                continue
            qty = float(leaf.get("qtyPerUnit") or 0) or 1.0
            result[pn] = qty
    except Exception:
        logger.exception("BOM explode failed for %s", bn)

    if len(result) <= 1:
        # Fallback: every non-header lin_item row.
        try:
            lines = fetch_all(
                """
                SELECT TRIM(PART_NO) AS part_no, COALESCE(qty, 1) AS qty
                FROM bom_lin_item
                WHERE bom_id = %s
                  AND PARENT_ITEM_ID != 0
                  AND PART_NO IS NOT NULL
                  AND TRIM(PART_NO) <> ''
                """,
                (bom_id,),
            )
            for line in lines or []:
                pn = _norm_part(line.get("part_no"))
                if pn and pn not in result:
                    result[pn] = float(line.get("qty") or 0) or 1.0
        except Exception:
            logger.exception("bom_lin_item fallback failed for %s", bn)

    return result


def _build_part_to_boms(
    bom_nos: Sequence[str],
) -> Dict[str, List[Tuple[str, float]]]:
    """part_no → [(bom_no, qty_per), ...] for all parent BOMs that contain the part."""
    index: Dict[str, List[Tuple[str, float]]] = {}
    seen_bom: set = set()
    for raw in bom_nos:
        bn = _norm_part(raw)
        if not bn or bn in seen_bom:
            continue
        seen_bom.add(bn)
        try:
            child_map = _child_qty_map_for_bom(bn)
        except Exception:
            logger.exception("Failed building child map for BOM %s", bn)
            continue
        for part_no, qty_per in child_map.items():
            index.setdefault(part_no, []).append((bn, float(qty_per) or 1.0))
    return index


def _pick_sales_order(
    candidates: Sequence[Dict[str, Any]],
    requested_qty: float,
) -> Optional[Dict[str, Any]]:
    if not candidates:
        return None
    exact = [c for c in candidates if abs(c["qty"] - requested_qty) < 1e-6]
    pool = exact if exact else list(candidates)
    pool.sort(key=lambda c: (-c["inv_qty"], -c["qty"]))
    return pool[0]


def enrich_dispatch_between_dates_rows(
    rows: List[Dict[str, Any]],
    variables: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """Mutate/return schedule rows with hybrid BOM INV_QTY attribution."""
    if not rows:
        return rows

    variables = variables or {}
    from_date = _parse_report_date(variables.get("fromDate") or variables.get("from_date"))
    to_date = _parse_report_date(variables.get("toDate") or variables.get("to_date"))
    if from_date is None or to_date is None:
        logger.warning(
            "dispatch_bom_enrich: missing fromDate/toDate; skipping BOM attribution"
        )
        return rows

    try:
        sales_orders = _load_bom_sales_orders(from_date, to_date)
    except Exception:
        logger.exception("dispatch_bom_enrich: failed loading sales_order; skipping")
        return rows

    if not sales_orders:
        return rows

    try:
        part_to_boms = _build_part_to_boms([so["bom_no"] for so in sales_orders])
    except Exception:
        logger.exception("dispatch_bom_enrich: failed building BOM child index; skipping")
        return rows

    by_customer: Dict[str, List[Dict[str, Any]]] = {}
    for so in sales_orders:
        by_customer.setdefault(so["customer_name"], []).append(so)

    for row in rows:
        own_disp = _to_float(_row_get(row, _DISPATCHED_KEYS))
        if own_disp > 0:
            continue

        part_no = _norm_part(_row_get(row, _PART_KEYS))
        customer = _norm_customer(_row_get(row, _CUSTOMER_KEYS))
        if not part_no or not customer:
            continue

        bom_hits = part_to_boms.get(part_no) or []
        if not bom_hits:
            continue

        qty_by_bom = {bn: qp for bn, qp in bom_hits}
        cust_sos = by_customer.get(customer) or []
        matches = [so for so in cust_sos if so["bom_no"] in qty_by_bom]
        if not matches:
            continue

        requested = _to_float(_row_get(row, _REQUESTED_KEYS))
        chosen = _pick_sales_order(matches, requested)
        if not chosen:
            continue

        qty_per = float(qty_by_bom.get(chosen["bom_no"]) or 1.0)
        attributed = round(chosen["inv_qty"] * qty_per, 4)
        if attributed <= 0:
            continue

        _row_set(row, _DISPATCHED_KEYS, attributed)
        _row_set(row, _STATUS_KEYS, BOM_ATTRIBUTED_STATUS)

    return rows
