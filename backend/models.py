from __future__ import annotations

import os
import sys
import threading
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

from flask import current_app

from .db import execute, fetch_all, fetch_one


@dataclass
class ColumnMeta:
    name: str
    label: str
    data_type: str
    is_numeric: bool
    is_sortable: bool


_EXCESS_FILTER_COLUMN_NAMES = frozenset({
    "part_no",
    "part_name",
    "production_pending",
    "produced_qty",
    "balance_production_qty",
})

_PENDING_FILTER_COLUMN_NAMES = frozenset({
    "part_no",
    "part_name",
    "balance_production_qty",
    "estimated_time",
})


_DASHBOARD_BASE_CACHE: Dict[str, Any] = {"rows": [], "last_refreshed": None, "ts": 0.0}
_DASHBOARD_BASE_CACHE_LOCK = threading.Lock()
_PULSE_CACHE_LOCK = threading.Lock()
_PULSE_CACHE: Dict[str, Any] = {"ts": 0.0, "items": []}
_PULSE_SCHEMA_CACHE: Dict[str, Tuple[float, set]] = {}
_REPORT_SUMMARY_CACHE_LOCK = threading.Lock()
# period_key ("YYYY-MM") -> {"ts": float, "summary": dict}
_REPORT_SUMMARY_CACHE: Dict[str, Dict[str, Any]] = {}
_YEARLY_PROD_KPI_CACHE_LOCK = threading.Lock()
_YEARLY_PROD_KPI_CACHE: Dict[str, Dict[str, Any]] = {}
_RM_CHART_CACHE_LOCK = threading.Lock()
_RM_CHART_CACHE: Dict[str, Dict[str, Any]] = {}


def _clear_reports_summary_cache() -> None:
    with _REPORT_SUMMARY_CACHE_LOCK:
        _REPORT_SUMMARY_CACHE.clear()
    with _YEARLY_PROD_KPI_CACHE_LOCK:
        _YEARLY_PROD_KPI_CACHE.clear()
    with _RM_CHART_CACHE_LOCK:
        _RM_CHART_CACHE.clear()
    try:
        from .dispatch_calendar import clear_dispatch_calendar_payload_cache
        clear_dispatch_calendar_payload_cache()
    except Exception:
        pass
    try:
        from . import production_calendar as _pc
        with _pc._PROD_DAY_QTY_CACHE_LOCK:
            _pc._PROD_DAY_QTY_CACHE.clear()
    except Exception:
        pass


def _report_summary_period_key(year: int, month: int) -> str:
    return f"{int(year):04d}-{int(month):02d}"


def get_dashboard_columns() -> List[ColumnMeta]:
    """Column metadata for the dashboard base/derived metrics.

    These are defined explicitly rather than inferred from INFORMATION_SCHEMA
    so that we can compose data from multiple sources (base metrics + buffer config)
    while still reusing the generic table rendering on the frontend.
    """
    return [
        ColumnMeta(
            name="part_no",
            label="Part Number",
            data_type="varchar",
            is_numeric=False,
            is_sortable=True,
        ),
        ColumnMeta(
            name="part_name",
            label="Part Name",
            data_type="varchar",
            is_numeric=False,
            is_sortable=True,
        ),
        ColumnMeta(
            name="feb",
            label="Total Requirement",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="buffer_qty",
            label="Buffer Qty",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="wip",
            label="WIP--Closing Stock",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="fg",
            label="FG-Closing Stock",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="total_stock",
            label="Total Stock",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="production_pending",
            label="Production Pending",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="produced_qty",
            label="Produced Qty",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="balance_production_qty",
            label="Balance Production Quantity",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="estimated_time",
            label="Estimated Time(hours)",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="qty_can_be_produced_nos",
            label="RM Coverage (Nos)",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_rawmt_part_no",
            label="RM Code",
            data_type="varchar",
            is_numeric=False,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_conval",
            label="Input RM (Grams)",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_inward_accepted_qty",
            label="RM Closing Stock",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_utilized",
            label="RM Utilized",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="total_rm_utilized",
            label="Total RM Utilized",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="current_acceptedqty",
            label="Current Stock Available Actual",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="current_stock_available",
            label="Theoretical Stock AV",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_requirement",
            label="RM Production Requirement",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_balance_kgs",
            label="RM Balance (Kgs)",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="total_rm_production_requirement",
            label="Total RM Production Requirement",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="rm_allocated",
            label="RM Allocated",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
        ColumnMeta(
            name="balance_allocated_rm_qty",
            label="Balance Allocated RM Qty",
            data_type="decimal",
            is_numeric=True,
            is_sortable=True,
        ),
    ]


def _matches_global_search(
    row: Dict[str, Any],
    columns: List[ColumnMeta],
    term: str,
) -> bool:
    for col in columns:
        val = row.get(col.name)
        if val is None:
            continue
        if term in str(val).lower():
            return True
    return False


def _dashboard_row_sort_key(val: Any) -> Tuple[int, Any]:
    """Sort key for mixed-type dashboard cells: numbers, then text, then empty/null."""
    if val is None or val == "":
        return (2, "")
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return (0, float(val))
    try:
        return (0, float(val))
    except (TypeError, ValueError):
        return (1, str(val).lower())


def _build_inventory_rows_for_dispatch_period(month: int, year: int) -> List[Dict[str, Any]]:
    """Inventory metrics for parts on the customer dispatch schedule for a month."""
    from .dispatch_calendar import get_dispatch_schedule_by_part

    schedule = get_dispatch_schedule_by_part(month, year)
    part_nos = [
        str(info.get("partNo") or pk).strip()
        for pk, info in schedule.items()
        if float(info.get("scheduledQty") or 0) > 0
    ]
    base_rows = _fetch_inventory_metrics_for_parts(part_nos, month, year)
    return _merge_dispatch_schedule_into_inventory_rows(base_rows, schedule, month, year)


def _normalize_inventory_part_key(part_no: Any) -> str:
    return str(part_no or "").strip().lower()


def _empty_inventory_base_row(part_no: str, part_name: str = "") -> Dict[str, Any]:
    return {
        "part_no": part_no,
        "part_id": None,
        "part_name": part_name or part_no,
        "feb": 0.0,
        "wip": 0.0,
        "fg": 0.0,
        "total_stock": 0.0,
        "produced_qty": 0.0,
        "rm_rawmt_part_no": None,
        "rm_conval": 0.0000000000,
        "rm_inward_accepted_qty": 0.0,
        "current_acceptedqty": 0.0,
    }


def _fetch_inventory_metrics_for_parts(
    part_nos: Sequence[str],
    month: int,
    year: int,
) -> List[Dict[str, Any]]:
    """Stock, production, and RM metrics for the given component part numbers.

    Produced qty is attributed to the schedule month (SM_MONTH/SM_YEAR) rather than
    the production booking date, matching the Yearly Production report.
    """
    cleaned = [str(p or "").strip() for p in part_nos if str(p or "").strip()]
    if not cleaned:
        return []
    placeholders = ", ".join(["%s"] * len(cleaned))
    sql = f"""
        SELECT
            TRIM(c.CO_PARTNO) AS part_no,
            CASE
                WHEN c.CO_ID = c.CO_PARENTID THEN c.CO_ID
                ELSE c.CO_PARENTID
            END AS part_id,
            TRIM(c.CO_PARTNAME) AS part_name,
            IFNULL(y_wip.csQty, 0) AS wip,
            IFNULL(y_fg.csQty, 0) AS fg,
            (IFNULL(y_wip.csQty, 0) + IFNULL(y_fg.csQty, 0)) AS total_stock,
            IFNULL(z.pdProdQty, 0) AS produced_qty,
            rm.rm_rawmt_part_no,
            IFNULL(rm.rm_conval, 0) AS rm_conval,
            IFNULL(rm.rm_inward_accepted_qty, 0) AS rm_inward_accepted_qty,
            IFNULL(rm.current_acceptedqty, 0) AS current_acceptedqty
        FROM components c
        LEFT JOIN (
            SELECT TRIM(c2.CO_PARTNO) AS PART_NO, SUM(a.csQty) AS csQty
            FROM (
                SELECT CH_CompId AS csCompId, CH_Qty AS csQty
                FROM comp_stockhistory
                WHERE CH_Month = EXTRACT(MONTH FROM CURRENT_DATE) - 1
                  AND CH_Year = EXTRACT(YEAR FROM DATE_ADD(CURRENT_DATE, INTERVAL -1 MONTH))
                  AND CH_StageId = 6
                  AND CH_WEEK = 0
            ) a
            JOIN components c2 ON a.csCompId = c2.CO_id
            WHERE c2.CO_ACTIVEYN = 'Y'
            GROUP BY TRIM(c2.CO_PARTNO)
        ) y_fg ON TRIM(c.CO_PARTNO) = y_fg.PART_NO
        LEFT JOIN (
            SELECT TRIM(c2.CO_PARTNO) AS PART_NO, SUM(a.csQty) AS csQty
            FROM (
                SELECT CH_CompId AS csCompId, CH_Qty AS csQty
                FROM comp_stockhistory
                WHERE CH_Month = EXTRACT(MONTH FROM CURRENT_DATE) - 1
                  AND CH_Year = EXTRACT(YEAR FROM DATE_ADD(CURRENT_DATE, INTERVAL -1 MONTH))
                  AND CH_StageId != 6
                  AND CH_WEEK = 0
            ) a
            JOIN components c2 ON a.csCompId = c2.CO_id
            WHERE c2.CO_ACTIVEYN = 'Y'
            GROUP BY TRIM(c2.CO_PARTNO)
        ) y_wip ON TRIM(c.CO_PARTNO) = y_wip.PART_NO
        LEFT JOIN (
            SELECT TRIM(CO_partNo) AS PART_NO, SUM(PD_PRODQTY) AS pdProdQty
            FROM scheduled_production
            INNER JOIN production_details ON PS_ID = PD_PSID
            INNER JOIN schedule_master ON SM_Id = PS_SMID
            INNER JOIN components ON CO_Id = PS_ParentCompId
            WHERE SM_MONTH = %s
              AND SM_YEAR = %s
              AND SM_Status = 'S'
              AND pd_ecsid = 8
            GROUP BY TRIM(CO_partNo)
        ) z ON TRIM(c.CO_PARTNO) = z.PART_NO
        LEFT JOIN (
            SELECT
                TRIM(mq.co_partNo) AS PART_NO,
                mq.mm_rawmtpartNo AS rm_rawmt_part_no,
                mq.conVal AS rm_conval,
                IFNULL(iq.total_acceptedqty, 0) AS rm_inward_accepted_qty,
                IFNULL(inq.current_acceptedqty, 0) AS current_acceptedqty
            FROM (
                SELECT rmx.*, rmy.conVal
                FROM (
                    SELECT c3.co_id, c3.co_partNo, c3.CO_PARTNAME, mm_rawmtpartNo, mm_id
                    FROM components c3
                    JOIN (
                        SELECT ct_compid AS compId, MAX(ct_rmid) AS rmId
                        FROM components_tool
                        WHERE CT_ACTIVEYN = 'Y'
                        GROUP BY ct_compid
                    ) ct ON c3.co_id = ct.compId
                    JOIN materialmaster ON ct.rmId = mm_id
                    WHERE c3.co_activeyn = 'Y'
                      AND TRIM(c3.co_partNo) IN ({placeholders})
                ) rmx
                LEFT JOIN (
                    SELECT co_Id, co_partNo, co_partname, ct.rmId, ct_compid, MM_RawMtPartNo,
                        ROUND(1000 / ((1 / ((MT_Density * MM_Thickness) * MM_StripWidth))
                            * ((1000 * ct.ctNoOfCavity) / ct.ctPitch)), 10) AS conVal
                    FROM components
                    INNER JOIN (
                        SELECT CT_RMID AS rmId, ct_compid,
                               CT_NO_OF_CAVITY AS ctNoOfCavity, CT_Pitch AS ctPitch
                        FROM components_tool
                        WHERE ct_id IN (
                            SELECT MAX(ct_id) FROM components_tool
                            WHERE CT_ActiveYN='Y' AND CT_PPC='Y'
                              AND CT_PITCH > 0 AND CT_NO_OF_CAVITY > 0
                            GROUP BY ct_compid
                        )
                        AND CT_ActiveYN='Y' AND CT_PPC='Y'
                        AND CT_PITCH > 0 AND CT_NO_OF_CAVITY > 0
                    ) ct ON co_id = ct.ct_compid
                    INNER JOIN materialmaster ON ct.rmId = mm_id
                    INNER JOIN materialtypemaster ON MM_MTID = MT_Id
                    WHERE co_activeyn = 'Y' AND co_id = CO_PARENTID
                ) rmy ON rmx.co_Id = rmy.co_Id
                     AND rmx.co_partNo = rmy.co_partNo
                     AND rmx.CO_PARTNAME = rmy.CO_PARTNAME
            ) mq
            LEFT JOIN (
                SELECT RD_RMID,
                    ROUND(SUM(CASE WHEN ri_movement = 'I' THEN RD_acceptedqty ELSE 0 END)
                        - SUM(CASE WHEN ri_movement = 'O' THEN RD_acceptedqty ELSE 0 END), 2) AS total_acceptedqty
                FROM rm_inwarddetails, rm_inwardmaster, materialmaster, materialtypemaster
                WHERE rd_riid = ri_id AND RD_RMID = MM_Id AND MM_mtId = MT_Id
                  AND RI_date <= last_day(DATE_ADD(current_date, INTERVAL -1 MONTH))
                GROUP BY RD_RMID
            ) iq ON mq.mm_id = iq.RD_rmid
            LEFT JOIN (
                SELECT RD_RMID,
                    ROUND(SUM(CASE WHEN ri_movement = 'I' THEN RD_acceptedqty ELSE 0 END)
                        - SUM(CASE WHEN ri_movement = 'O' THEN RD_acceptedqty ELSE 0 END), 2) AS current_acceptedqty
                FROM rm_inwarddetails, rm_inwardmaster, materialmaster, materialtypemaster
                WHERE rd_riid = ri_id AND RD_RMID = MM_Id AND MM_mtId = MT_Id
                GROUP BY RD_RMID
            ) inq ON mq.mm_id = inq.RD_rmid
        ) rm ON TRIM(c.CO_PARTNO) = rm.PART_NO
        WHERE c.CO_ACTIVEYN = 'Y'
          AND TRIM(c.CO_PARTNO) IN ({placeholders})
    """
    params = (int(month), int(year)) + tuple(cleaned + cleaned)
    return list(fetch_all(sql, params))


def _merge_dispatch_schedule_into_inventory_rows(
    base_rows: List[Dict[str, Any]],
    schedule: Dict[str, Dict[str, Any]],
    month: int,
    year: int,
) -> List[Dict[str, Any]]:
    """Keep dispatch-scheduled parts with non-zero requirement; drop zero-requirement parts."""
    base_by_pk: Dict[str, Dict[str, Any]] = {}
    for row in base_rows:
        pk = _normalize_inventory_part_key(row.get("part_no"))
        if pk:
            base_by_pk[pk] = row

    missing_part_nos: List[str] = []
    for pk, info in schedule.items():
        qty = float(info.get("scheduledQty") or 0)
        if qty <= 0:
            continue
        if pk not in base_by_pk:
            missing_part_nos.append(str(info.get("partNo") or pk).strip())

    supplemental_by_pk: Dict[str, Dict[str, Any]] = {}
    for row in _fetch_inventory_metrics_for_parts(missing_part_nos, month, year):
        pk = _normalize_inventory_part_key(row.get("part_no"))
        if pk:
            supplemental_by_pk[pk] = row

    merged: List[Dict[str, Any]] = []
    for pk, info in schedule.items():
        qty = float(info.get("scheduledQty") or 0)
        if qty <= 0:
            continue
        if pk in base_by_pk:
            row = dict(base_by_pk[pk])
        elif pk in supplemental_by_pk:
            row = dict(supplemental_by_pk[pk])
        else:
            part_no = str(info.get("partNo") or pk).strip()
            row = _empty_inventory_base_row(part_no)
        row["feb"] = qty
        merged.append(row)
    return merged


def refresh_dashboard_base_cache() -> Dict[str, Any]:
    """Rebuild dashboard rows from customer schedule + inventory metrics and cache in memory.

    Called on Hard Refresh and when the 5-minute TTL expires.
    """
    global _DASHBOARD_BASE_CACHE

    today = date.today()
    rows = _build_inventory_rows_for_dispatch_period(today.month, today.year)
    with _DASHBOARD_BASE_CACHE_LOCK:
        _DASHBOARD_BASE_CACHE = {
            "rows": rows,
            "last_refreshed": datetime.utcnow(),
            "ts": time.monotonic(),
        }
        snapshot = {
            "rows": list(rows),
            "last_refreshed": _DASHBOARD_BASE_CACHE["last_refreshed"],
        }
    # Keep summary KPI consistent after explicit base cache refresh.
    _clear_reports_summary_cache()
    return snapshot


def _inventory_base_cache_seconds() -> int:
    try:
        return int(current_app.config.get("INVENTORY_BASE_CACHE_SECONDS", 300) or 300)
    except RuntimeError:
        return 300


def _get_cached_base_rows() -> List[Dict[str, Any]]:
    """Return cached base rows (or empty list if cache is empty)."""
    with _DASHBOARD_BASE_CACHE_LOCK:
        return list(_DASHBOARD_BASE_CACHE.get("rows", []))


def _ensure_cached_base_rows() -> List[Dict[str, Any]]:
    """Return inventory base rows, rebuilding if empty or TTL expired."""
    cache_seconds = _inventory_base_cache_seconds()
    now = time.monotonic()
    with _DASHBOARD_BASE_CACHE_LOCK:
        rows = list(_DASHBOARD_BASE_CACHE.get("rows", []))
        cached_ts = float(_DASHBOARD_BASE_CACHE.get("ts") or 0.0)
        fresh = bool(rows) and cache_seconds > 0 and (now - cached_ts) < cache_seconds
        if cache_seconds <= 0:
            fresh = False
    if not fresh:
        refresh_dashboard_base_cache()
        return _get_cached_base_rows()
    return rows


def get_dashboard_base_rows(
    page: int,
    page_size: int,
    global_search: Optional[str],
    sort_by: Optional[str],
    sort_dir: Optional[str],
) -> Dict[str, Any]:
    """Return paginated base metrics using the in-memory cache only.

    This function does NOT execute the heavy SQL; it works over the
    cache populated by refresh_dashboard_base_cache().
    """
    columns = get_dashboard_columns()
    base_rows = _ensure_cached_base_rows()

    # Apply global search across all configured columns (string match)
    if global_search:
        term = str(global_search).lower()
        filtered: List[Dict[str, Any]] = []
        for row in base_rows:
            if _matches_global_search(row, columns, term):
                filtered.append(row)
        working_rows = filtered
    else:
        working_rows = list(base_rows)

    # Apply sorting
    if sort_by:
        col_names = {c.name for c in columns if c.is_sortable}
        if sort_by in col_names:
            direction = -1 if (sort_dir or "").lower() == "desc" else 1

            working_rows.sort(
                key=lambda row: _dashboard_row_sort_key(row.get(sort_by)),
                reverse=direction < 0,
            )

    total_count = len(working_rows)

    max_page_size = 200

    if page_size == -1:
        page = 1
        effective_page_size = total_count
        page_rows = working_rows
    else:
        if page_size <= 0:
            page_size = 25
        page_size = min(page_size, max_page_size)
        page = max(page, 1)
        total_pages = max(1, (total_count + page_size - 1) // page_size)
        page = min(page, total_pages)
        offset = (page - 1) * page_size
        page_rows = working_rows[offset : offset + page_size]
        effective_page_size = page_size

    return {
        "columns": [c.__dict__ for c in columns],
        "rows": page_rows,
        "totalCount": total_count,
        "page": page,
        "pageSize": effective_page_size,
    }


def _rm_material_group_key(row: Dict[str, Any]) -> str:
    """Aggregate RM metrics by raw material part number; isolated rows without RM code."""
    rm = row.get("rm_rawmt_part_no")
    if rm is not None and str(rm).strip():
        return str(rm).strip()
    return f"__nopart__{row.get('part_no', '')}"


def _normalize_rm_allocation_inputs(rows: List[Dict[str, Any]]) -> None:
    """Round base RM fields and compute per-row rm_utilized from produced × conval."""
    for row in rows:
        row["rm_inward_accepted_qty"] = round(
            float(row.get("rm_inward_accepted_qty") or 0), 2
        )
        row["current_acceptedqty"] = round(
            float(row.get("current_acceptedqty") or 0), 2
        )
        pq = float(row.get("produced_qty") or 0)
        cv = float(row.get("rm_conval") or 0)
        row["rm_utilized"] = round((pq * cv) / 1000, 2) if cv else 0.0
        rq = float(row.get("rm_requirement") or 0)
        row["rm_requirement"] = round(rq, 2)


def _rm_material_group_aggregates(
    rows: List[Dict[str, Any]],
) -> Tuple[Dict[str, float], Dict[str, float], Dict[str, float], Dict[str, float]]:
    """Sum utilization/requirement by RM; keep max inward and max current actual stock."""
    sum_util: Dict[str, float] = defaultdict(float)
    sum_req: Dict[str, float] = defaultdict(float)
    inward_by_key: Dict[str, float] = {}
    actual_by_key: Dict[str, float] = {}

    for row in rows:
        key = _rm_material_group_key(row)
        sum_util[key] += float(row.get("rm_utilized") or 0)
        sum_req[key] += float(row.get("rm_requirement") or 0)
        inv = float(row.get("rm_inward_accepted_qty") or 0)
        if key not in inward_by_key:
            inward_by_key[key] = inv
        else:
            inward_by_key[key] = max(inward_by_key[key], inv)
        act = float(row.get("current_acceptedqty") or 0)
        if key not in actual_by_key:
            actual_by_key[key] = act
        else:
            actual_by_key[key] = max(actual_by_key[key], act)

    return sum_util, sum_req, inward_by_key, actual_by_key


def _apply_rm_allocation_assignments(
    rows: List[Dict[str, Any]],
    sum_util: Dict[str, float],
    sum_req: Dict[str, float],
    inward_by_key: Dict[str, float],
    actual_by_key: Dict[str, float],
) -> None:
    """Fill RM totals/allocations; allocation uses current actual stock, theoretical remains standalone."""
    for row in rows:
        key = _rm_material_group_key(row)
        total_u = sum_util[key]
        total_prod_req = sum_req[key]
        inward = inward_by_key[key]
        actual_stock = max(float(actual_by_key.get(key, 0.0)), 0.0)

        raw_available = inward - total_u
        current_stock = float(raw_available) if raw_available > 0 else 0.0

        rm_req = float(row.get("rm_requirement") or 0)

        if total_prod_req > 0:
            rm_allocated = rm_req * (actual_stock / total_prod_req)
        else:
            rm_allocated = 0.0

        balance_allocated = min(rm_allocated, rm_req)

        cv = float(row.get("rm_conval") or 0)
        qty_nos = ((balance_allocated * 1000) / cv) if cv else 0.0
        rm_bal_kgs = balance_allocated - rm_req

        row["total_rm_utilized"] = round(total_u, 2)
        row["current_stock_available"] = round(current_stock, 2)
        row["total_rm_production_requirement"] = round(total_prod_req, 2)
        row["rm_allocated"] = round(rm_allocated, 2)
        row["balance_allocated_rm_qty"] = round(balance_allocated, 2)
        row["qty_can_be_produced_nos"] = int(round(qty_nos))
        row["rm_balance_kgs"] = round(rm_bal_kgs, 2)


def _apply_rm_allocation_metrics(rows: List[Dict[str, Any]]) -> None:
    """Per-row RM utilization and allocation; totals are summed by rm_rawmt_part_no."""
    _normalize_rm_allocation_inputs(rows)
    su, sr, inv, act = _rm_material_group_aggregates(rows)
    _apply_rm_allocation_assignments(rows, su, sr, inv, act)


def _enrich_dashboard_buffer_rows(
    base_rows: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Buffer + balance production + rm_requirement for each base row (dashboard rules)."""
    buffer_map = get_buffer_config_for_all_parts()
    enriched_rows: List[Dict[str, Any]] = []
    for row in base_rows:
        part_no = str(row.get("part_no", ""))
        qty = float(row.get("feb") or 0)
        total_stock = float(row.get("total_stock") or 0)
        produced_qty = float(row.get("produced_qty") or 0)

        buffer_qty = float(buffer_map.get(part_no, 0.0))
        production_pending = round(qty + buffer_qty) - total_stock
        balance_production_qty = production_pending - produced_qty

        rm_conval = float(row.get("rm_conval") or 0)
        if balance_production_qty > 0 and rm_conval:
            rm_requirement = round((balance_production_qty * rm_conval) / 1000, 2)
        else:
            rm_requirement = 0.0

        enriched = dict(row)
        enriched.update(
            {
                "buffer_qty": buffer_qty,
                "production_pending": production_pending,
                "balance_production_qty": balance_production_qty,
                "rm_requirement": rm_requirement,
            }
        )
        enriched_rows.append(enriched)
    return enriched_rows


def _apply_estimated_time_from_balance(rows: List[Dict[str, Any]]) -> None:
    """Estimated time (hours) from balance_production_qty using production-calendar rates.

    Production calendar stores days = balance / (SPM * cavity * 60 * work_hours).
    Here we return hours = days * work_hours = balance / (SPM * cavity * 60),
    rounded to 2 decimals. Only for positive balance with a positive rate.
    """
    from . import production_calendar as _pc

    part_info = _pc._fetch_part_info()
    for row in rows:
        balance = float(row.get("balance_production_qty") or 0)
        if balance <= 0:
            row["estimated_time"] = None
            continue
        pk = _pc._normalize_part_key(row.get("part_no"))
        info = part_info.get(pk, {})
        spm = _pc._to_float(info.get("spm"))
        cavity = _pc._to_float(info.get("cavity"))
        rate = spm * cavity
        if rate > 0:
            row["estimated_time"] = round(balance / (rate * 60), 2)
        else:
            row["estimated_time"] = None


def build_enriched_inventory_rows_for_period(
    month: int,
    year: int,
) -> List[Dict[str, Any]]:
    """Fully enriched inventory grid for a calendar month (live cache or rebuilt schedule)."""
    today = date.today()
    if month == today.month and year == today.year:
        base_rows = _ensure_cached_base_rows()
    else:
        base_rows = _build_inventory_rows_for_dispatch_period(month, year)

    enriched_all = _enrich_dashboard_buffer_rows(base_rows)
    _normalize_rm_allocation_inputs(enriched_all)
    sum_util, sum_req, inward_by_key, actual_by_key = _rm_material_group_aggregates(
        enriched_all
    )
    _apply_rm_allocation_assignments(
        enriched_all, sum_util, sum_req, inward_by_key, actual_by_key
    )
    _apply_estimated_time_from_balance(enriched_all)
    return enriched_all


def get_dashboard_rows_with_buffer(
    page: int,
    page_size: int,
    global_search: Optional[str],
    sort_by: Optional[str],
    sort_dir: Optional[str],
    row_filter: Optional[str] = None,
    snapshot_year: Optional[int] = None,
    snapshot_month: Optional[int] = None,
) -> Dict[str, Any]:
    """Return dashboard rows enriched with buffer and RM derived columns.

    Default buffer_qty is 0 when not configured for a part_no.
    All filtering, sorting, and pagination are applied on the enriched rows so
    that derived column sorting works correctly.

    Past months are served from frozen end-of-month snapshots (read-only).
    """
    from .inventory_snapshot import is_current_inventory_period, load_snapshot_rows

    columns = get_dashboard_columns()
    today = date.today()
    year = snapshot_year if snapshot_year is not None else today.year
    month = snapshot_month if snapshot_month is not None else today.month
    is_current = is_current_inventory_period(year, month)

    if is_current:
        enriched_all = build_enriched_inventory_rows_for_period(month, year)
        snapshot_available = True
    else:
        loaded = load_snapshot_rows(year, month)
        if loaded is None:
            enriched_all = []
            snapshot_available = False
        else:
            enriched_all = loaded
            snapshot_available = True

    if global_search:
        term = str(global_search).lower()
        enriched_rows = [
            r
            for r in enriched_all
            if _matches_global_search(r, columns, term)
        ]
    else:
        enriched_rows = list(enriched_all)

    row_filter_key = (row_filter or "").strip().lower()
    if row_filter_key == "pending":
        enriched_rows = [
            r
            for r in enriched_rows
            if float(r.get("balance_production_qty") or 0) > 0
        ]
    elif row_filter_key == "excess":
        enriched_rows = [
            r
            for r in enriched_rows
            if float(r.get("balance_production_qty") or 0) < 0
            and float(r.get("produced_qty") or 0) > 0
        ]

    # Apply sorting on enriched rows
    if sort_by:
        col_names = {c.name for c in columns if c.is_sortable}
        if sort_by in col_names:
            direction = -1 if (sort_dir or "").lower() == "desc" else 1

            enriched_rows.sort(
                key=lambda row: _dashboard_row_sort_key(row.get(sort_by)),
                reverse=direction < 0,
            )

    total_count = len(enriched_rows)

    max_page_size = 200

    if page_size == -1:
        page = 1
        effective_page_size = total_count
        page_rows = enriched_rows
    else:
        if page_size <= 0:
            page_size = 25
        page_size = min(page_size, max_page_size)
        page = max(page, 1)
        total_pages = max(1, (total_count + page_size - 1) // page_size)
        page = min(page, total_pages)
        offset = (page - 1) * page_size
        page_rows = enriched_rows[offset : offset + page_size]
        effective_page_size = page_size

    if row_filter_key == "pending":
        columns = [c for c in columns if c.name in _PENDING_FILTER_COLUMN_NAMES]
    elif row_filter_key == "excess":
        columns = [c for c in columns if c.name in _EXCESS_FILTER_COLUMN_NAMES]

    return {
        "columns": [c.__dict__ for c in columns],
        "rows": page_rows,
        "totalCount": total_count,
        "page": page,
        "pageSize": effective_page_size,
        "periodYear": year,
        "periodMonth": month,
        "isReadOnly": not is_current,
        "snapshotAvailable": snapshot_available,
    }


def get_buffer_config_for_all_parts() -> Dict[str, float]:
    """Return buffer_qty per part_no as a simple dictionary."""
    sql = "SELECT part_no, buffer_qty FROM buffer_stock_config"
    rows = fetch_all(sql)
    return {str(r["part_no"]): float(r["buffer_qty"]) for r in rows}


def get_buffer_config_for_part(part_no: str) -> Optional[float]:
    """Return buffer_qty for a specific part_no, or None if not configured."""
    sql = "SELECT buffer_qty FROM buffer_stock_config WHERE part_no = %s"
    row = fetch_one(sql, (part_no,))
    if not row:
        return None
    return float(row["buffer_qty"])


def upsert_buffer_config(part_no: str, buffer_qty: float, updated_by: Optional[str] = None) -> None:
    """Insert or update buffer_qty for a part_no (may be negative)."""

    sql = """
        INSERT INTO buffer_stock_config (part_no, buffer_qty, updated_by)
        VALUES (%s, %s, %s)
        ON DUPLICATE KEY UPDATE
            buffer_qty = VALUES(buffer_qty),
            updated_by = VALUES(updated_by)
    """
    execute(sql, (part_no, buffer_qty, updated_by))
    _clear_reports_summary_cache()


def _get_enriched_rows_for_reports() -> List[Dict[str, Any]]:
    """Return dashboard rows enriched with balance production values."""
    base_rows = _ensure_cached_base_rows()

    buffer_map = get_buffer_config_for_all_parts()
    enriched_rows: List[Dict[str, Any]] = []
    for row in base_rows:
        part_no = str(row.get("part_no", ""))
        req = float(row.get("feb") or 0)
        total_stock = float(row.get("total_stock") or 0)
        produced = float(row.get("produced_qty") or 0)
        buffer_qty = float(buffer_map.get(part_no, 0.0))
        production_pending = round(req + buffer_qty) - total_stock
        balance = production_pending - produced

        rm_conval = float(row.get("rm_conval") or 0)
        if balance > 0 and rm_conval:
            rm_requirement = round((balance * rm_conval) / 1000, 2)
        else:
            rm_requirement = 0.0

        enriched = dict(row)
        enriched.update(
            {
                "buffer_qty": buffer_qty,
                "production_pending": float(production_pending),
                "balance_production_qty": float(balance),
                "rm_requirement": rm_requirement,
            }
        )
        enriched_rows.append(enriched)
    return enriched_rows


def get_inventory_planned_total() -> float:
    """Sum of positive production_pending across all inventory rows."""
    rows = _get_enriched_rows_for_reports()
    return sum(
        max(0.0, float(row.get("production_pending") or 0)) for row in rows
    )


def get_inventory_balance_total() -> float:
    """Sum of positive balance_production_qty across all inventory rows."""
    rows = _get_enriched_rows_for_reports()
    return sum(
        max(0.0, float(row.get("balance_production_qty") or 0)) for row in rows
    )


BOM_DISPATCH_REPORT_ID = "44f78950-7e3e-46f2-a278-ba88e0c7d8c9"
BOM_DISPATCH_PIVOT_REPORT_ID = "97e39414-c6d7-4392-aa6f-1972c41cfc1e"


def get_fast_production_month_kpi(month: int, year: int) -> Dict[str, Any]:
    """Overview-friendly month KPI without the hybrid BOM dispatch SQL.

    Planned / balance / validActual come from ``inventory_report_rows``;
    produced / scheduled / dispatched use direct month-filtered aggregates.
    """
    m = int(month)
    y = int(year)
    irr = fetch_one(
        """
        SELECT
            COALESCE(SUM(GREATEST(COALESCE(production_pending, 0), 0)), 0) AS planned,
            COALESCE(SUM(GREATEST(COALESCE(balance_production_qty, 0), 0)), 0) AS balance,
            COALESCE(SUM(
                GREATEST(COALESCE(production_pending, 0), 0)
                - GREATEST(COALESCE(balance_production_qty, 0), 0)
            ), 0) AS valid_actual
        FROM inventory_report_rows
        WHERE report_month = %s
          AND report_year = %s
        """,
        (m, y),
    ) or {}
    produced_row = fetch_one(
        """
        SELECT COALESCE(SUM(pd.PD_PRODQTY), 0) AS produced
        FROM production_details pd
        INNER JOIN scheduled_production sp ON pd.PD_PSID = sp.PS_ID
        INNER JOIN schedule_master sm ON sm.SM_Id = sp.PS_SMID
        WHERE pd.pd_ecsid = 8
          AND sm.SM_Status = 'S'
          AND sm.SM_MONTH = %s
          AND sm.SM_YEAR = %s
        """,
        (m, y),
    ) or {}
    scheduled_row = fetch_one(
        """
        SELECT COALESCE(SUM(sc.CS_QTY), 0) AS scheduled
        FROM schedule_master sm
        INNER JOIN schedule_details sd ON sm.SM_ID = sd.SC_SMID
        INNER JOIN scheduled_customer sc ON sd.SC_ID = sc.CS_SCID
        WHERE sc.CS_SCHEDULESTATE IN (1, 2, 3)
          AND sm.SM_MONTH = %s
          AND sm.SM_YEAR = %s
        """,
        (m, y),
    ) or {}
    dispatched_row = fetch_one(
        """
        SELECT COALESCE(SUM(scd.SD_LOTSIZE), 0) AS dispatched
        FROM scheduled_customerdispatch scd
        INNER JOIN scheduled_customer sc ON scd.SD_CSID = sc.CS_Id
        INNER JOIN schedule_details sd ON sd.SC_ID = sc.CS_SCID
        INNER JOIN schedule_master sm ON sm.SM_ID = sd.SC_SMID
        WHERE scd.SD_Status = 7
          AND sm.SM_MONTH = %s
          AND sm.SM_YEAR = %s
        """,
        (m, y),
    ) or {}
    planned = float(irr.get("planned") or 0.0)
    produced = float(produced_row.get("produced") or 0.0)
    balance = float(irr.get("balance") or 0.0)
    valid_actual = float(irr.get("valid_actual") or 0.0)
    excess = max(0.0, produced - valid_actual)
    scheduled = float(scheduled_row.get("scheduled") or 0.0)
    dispatched = float(dispatched_row.get("dispatched") or 0.0)
    pct: Optional[float] = (
        round((100.0 * produced / planned), 2) if planned > 0 else None
    )
    return {
        "planned": planned,
        "produced": produced,
        "balance": balance,
        "validActual": valid_actual,
        "excess": excess,
        "scheduled": scheduled,
        "dispatched": dispatched,
        "pct": pct,
        "openingStock": 0.0,
        "precise": False,
    }


def get_yearly_production_month_kpi(month: int, year: int) -> Dict[str, Any]:
    """Month totals using the same SQL shape as the Yearly Production report.

    Planned / ValidActual / Excess come from ``inventory_report_rows``;
    Produced from ``production_details`` (pd_ecsid = 8) via schedule month;
    Scheduled from customer schedule; Dispatched from status-7 schedule lots,
    else parent BOM ``sales_order.INV_QTY`` attributed onto child schedule parts.

    Month/year filters are pushed into each subquery so MySQL does not materialize
    all-history joins before the outer WHERE.
    """
    m = int(month)
    y = int(year)
    cache_key = f"{y:04d}-{m:02d}"
    try:
        cache_seconds = int(
            current_app.config.get("REPORTS_SUMMARY_CACHE_SECONDS", 30) or 30
        )
    except RuntimeError:
        cache_seconds = 30
    now = time.monotonic()
    if cache_seconds > 0:
        with _YEARLY_PROD_KPI_CACHE_LOCK:
            entry = _YEARLY_PROD_KPI_CACHE.get(cache_key) or {}
            cached = entry.get("kpi")
            if cached is not None and (now - float(entry.get("ts") or 0.0)) < cache_seconds:
                return dict(cached)

    row = fetch_one(
        """
        SELECT
            COALESCE(SUM(GREATEST(COALESCE(irr.production_pending, 0), 0)), 0) AS planned,
            COALESCE(SUM(COALESCE(cust.scheduled_qty, 0)), 0) AS scheduled,
            COALESCE(SUM(COALESCE(pr.prodqty, 0)), 0) AS produced,
            COALESCE(SUM(
                GREATEST(COALESCE(irr.production_pending, 0), 0)
                - GREATEST(COALESCE(irr.balance_production_qty, 0), 0)
            ), 0) AS valid_actual,
            COALESCE(SUM(
                COALESCE(pr.prodqty, 0)
                - (
                    GREATEST(COALESCE(irr.production_pending, 0), 0)
                    - GREATEST(COALESCE(irr.balance_production_qty, 0), 0)
                )
            ), 0) AS excess,
            COALESCE(SUM(GREATEST(COALESCE(irr.balance_production_qty, 0), 0)), 0) AS balance,
            COALESCE(SUM(COALESCE(disp.dispqty, 0)), 0) AS dispatched
        FROM schedule_master sm
        JOIN (
            SELECT DISTINCT sc_smid, CO_PARENTID AS parent_compid
            FROM schedule_details sd
            LEFT JOIN components c ON sd.sc_compid = c.co_id
        ) sd ON sd.sc_smid = sm.SM_ID
        LEFT JOIN (
            SELECT
                parent_compid AS comp,
                smid,
                SUM(
                    CASE
                        WHEN own_sum > 0 THEN own_sum
                        ELSE bom_max
                    END
                ) AS dispqty
            FROM (
                SELECT
                    line.parent_compid,
                    line.smid,
                    line.cust_id,
                    line.comp_id,
                    SUM(line.own_disp) AS own_sum,
                    MAX(COALESCE(line.bom_attrib, 0)) AS bom_max
                FROM (
                    SELECT
                        c.CO_PARENTID AS parent_compid,
                        sd.SC_SMID AS smid,
                        sc.CS_CUSTID AS cust_id,
                        c.CO_ID AS comp_id,
                        COALESCE(own.own_disp, 0) AS own_disp,
                        CASE
                          WHEN COALESCE(own.own_disp, 0) > 0 THEN NULL
                          ELSE (
                            SELECT ROUND(so.INV_QTY * COALESCE(bp.qty_factor, 1), 4)
                            FROM sales_order so
                            INNER JOIN (
                              SELECT
                                UPPER(TRIM(b.bom_no)) AS bom_no_key,
                                UPPER(TRIM(bli.PART_NO)) AS part_no_key,
                                CASE
                                  WHEN bli.PARENT_ITEM_ID = 0 THEN 1
                                  ELSE COALESCE(bli.qty, 1)
                                END AS qty_factor
                              FROM bom b
                              INNER JOIN bom_lin_item bli ON bli.bom_id = b.bom_id
                              WHERE b.is_latest_version = 'Y'
                            ) bp
                              ON bp.bom_no_key = UPPER(TRIM(so.BOM_NO))
                             AND bp.part_no_key = UPPER(TRIM(c.CO_PARTNO))
                            WHERE so.CATEGORY_ID = 2
                              AND so.CUST_ID = sc.CS_CUSTID
                              AND COALESCE(so.INV_QTY, 0) > 0
                              AND MONTH(so.SO_DATE) = smx.SM_MONTH
                              AND YEAR(so.SO_DATE) = smx.SM_YEAR
                            ORDER BY
                                CASE WHEN so.QTY = sc.CS_QTY THEN 0 ELSE 1 END,
                                so.INV_QTY DESC
                            LIMIT 1
                          )
                        END AS bom_attrib
                    FROM scheduled_customer sc
                    INNER JOIN schedule_details sd ON sd.SC_ID = sc.CS_SCID
                    INNER JOIN components c ON c.CO_ID = sd.SC_COMPID
                    INNER JOIN schedule_master smx ON smx.SM_ID = sd.SC_SMID
                    LEFT JOIN (
                        SELECT
                            SD_CSID AS cs_id,
                            SUM(COALESCE(SD_LOTSIZE, 0)) AS own_disp
                        FROM scheduled_customerdispatch
                        WHERE SD_Status = 7
                        GROUP BY SD_CSID
                    ) own ON own.cs_id = sc.CS_ID
                    WHERE sc.CS_SCHEDULESTATE IN (1, 2, 3)
                      AND smx.SM_MONTH = %s
                      AND smx.SM_YEAR = %s
                ) line
                GROUP BY line.parent_compid, line.smid, line.cust_id, line.comp_id
            ) per_cust_part
            GROUP BY parent_compid, smid
        ) disp ON disp.smid = sm.SM_ID AND sd.parent_compid = disp.comp
        LEFT JOIN (
            SELECT
                sp.PS_PARENTCOMPID AS comp,
                sp.PS_SMID AS smid,
                SUM(pd.PD_PRODQTY) AS prodqty
            FROM scheduled_production sp
            JOIN production_details pd ON pd.PD_PSID = sp.PS_ID AND pd.pd_ecsid = 8
            JOIN schedule_master smp ON smp.SM_ID = sp.PS_SMID
            WHERE smp.SM_MONTH = %s
              AND smp.SM_YEAR = %s
            GROUP BY sp.PS_PARENTCOMPID, sp.PS_SMID
        ) pr ON pr.smid = sm.SM_ID AND sd.parent_compid = pr.comp
        LEFT JOIN inventory_report_rows irr
            ON irr.part_id = sd.parent_compid
            AND irr.report_month = sm.SM_MONTH
            AND irr.report_year = sm.SM_YEAR
        LEFT JOIN (
            SELECT
                sm2.SM_ID AS smid,
                c2.CO_PARENTID AS comp,
                SUM(sc.CS_QTY) AS scheduled_qty
            FROM schedule_master sm2
            JOIN schedule_details sd2 ON sm2.SM_ID = sd2.SC_SMID
            JOIN scheduled_customer sc ON sd2.SC_ID = sc.CS_SCID
            JOIN components c2 ON sd2.SC_COMPID = c2.CO_ID
            WHERE sc.CS_SCHEDULESTATE IN (1, 2, 3)
              AND sm2.SM_MONTH = %s
              AND sm2.SM_YEAR = %s
            GROUP BY sm2.SM_ID, c2.CO_PARENTID
        ) cust ON cust.smid = sm.SM_ID AND cust.comp = sd.parent_compid
        WHERE sm.SM_MONTH = %s
          AND sm.SM_YEAR = %s
        """,
        (m, y, m, y, m, y, m, y),
    )
    planned = float((row or {}).get("planned") or 0.0)
    produced = float((row or {}).get("produced") or 0.0)
    balance = float((row or {}).get("balance") or 0.0)
    valid_actual = float((row or {}).get("valid_actual") or 0.0)
    excess = float((row or {}).get("excess") or 0.0)
    scheduled = float((row or {}).get("scheduled") or 0.0)
    dispatched = float((row or {}).get("dispatched") or 0.0)
    pct: Optional[float] = (
        round((100.0 * produced / planned), 2) if planned > 0 else None
    )
    kpi = {
        "planned": planned,
        "produced": produced,
        "balance": balance,
        "validActual": valid_actual,
        "excess": excess,
        "scheduled": scheduled,
        "dispatched": dispatched,
        "pct": pct,
        "openingStock": 0.0,
    }
    if cache_seconds > 0:
        with _YEARLY_PROD_KPI_CACHE_LOCK:
            _YEARLY_PROD_KPI_CACHE[cache_key] = {"ts": time.monotonic(), "kpi": dict(kpi)}
    return kpi


def get_bom_delivery_kpi(month: int, year: int) -> Dict[str, Any]:
    """Month-to-date BOM delivery totals (BOM Dispatch Details report query)."""
    scheduled = 0.0
    delivered = 0.0
    try:
        row = fetch_one(
            """
            SELECT
                COALESCE(SUM(so.QTY), 0) AS total_scheduled,
                COALESCE(SUM(so.INV_QTY), 0) AS total_delivered
            FROM sales_order so
            INNER JOIN customer c ON c.cu_id = so.CUST_ID
            WHERE so.CATEGORY_ID = 2
              AND so.BOM_NO IS NOT NULL
              AND MONTH(so.SO_DATE) = %s
              AND YEAR(so.SO_DATE) = %s
            """,
            (month, year),
        )
        if row:
            scheduled = float(row.get("total_scheduled") or 0.0)
            delivered = float(row.get("total_delivered") or 0.0)
    except Exception:
        pass

    balance = max(scheduled - delivered, 0.0)
    pct = round((delivered / scheduled) * 100) if scheduled > 0 else None
    return {
        "scheduled": scheduled,
        "delivered": delivered,
        "balance": balance,
        "pct": pct,
        "reportId": BOM_DISPATCH_REPORT_ID,
        "pivotReportId": BOM_DISPATCH_PIVOT_REPORT_ID,
    }


def _get_enriched_rows_for_period(month: int, year: int) -> List[Dict[str, Any]]:
    """Inventory-enriched rows for a calendar month (live cache or snapshot/rebuild)."""
    from .inventory_snapshot import is_current_inventory_period, load_snapshot_rows

    if is_current_inventory_period(year, month):
        return _get_enriched_rows_for_reports()
    loaded = load_snapshot_rows(year, month)
    if loaded is not None:
        return list(loaded)
    return build_enriched_inventory_rows_for_period(month, year)


def get_report_summary(
    month: Optional[int] = None,
    year: Optional[int] = None,
    *,
    precise: bool = False,
) -> Dict[str, Any]:
    """High-level KPI metrics for Overview / reports using balance production qty.

    Quantity Progress, Dispatch, Parts Progress, and BOM Delivery are scoped to
    the given calendar month (defaults to the current month). YTD KPIs are always
    financial-year-to-date and ignore the month filter.

    ``precise=True`` uses the heavy Yearly Production hybrid-dispatch SQL.
    Overview first paint should use the fast path (default).
    """
    today = date.today()
    period_month = int(month) if month is not None else today.month
    period_year = int(year) if year is not None else today.year
    if period_month < 1 or period_month > 12:
        period_month = today.month
        period_year = today.year

    cache_seconds = int(
        current_app.config.get("REPORTS_SUMMARY_CACHE_SECONDS", 30) or 30
    )
    period_key = (
        _report_summary_period_key(period_year, period_month)
        + (":precise" if precise else ":fast")
    )
    now = time.monotonic()
    if cache_seconds > 0:
        with _REPORT_SUMMARY_CACHE_LOCK:
            entry = _REPORT_SUMMARY_CACHE.get(period_key) or {}
            cached_ts = float(entry.get("ts") or 0.0)
            cached_summary = entry.get("summary")
            if cached_summary is not None and (now - cached_ts) < cache_seconds:
                return dict(cached_summary)

    rows = _get_enriched_rows_for_period(period_month, period_year)

    total_so = 0.0
    total_produced_qty = 0.0
    total_production_requirement = 0.0
    total_production_pending = 0.0
    total_pending = 0.0
    total_excess = 0.0
    total_parts = 0
    parts_completed = 0
    parts_pending = 0

    for row in rows:
        req = float(row.get("feb") or 0)
        produced = float(row.get("produced_qty") or 0)
        buffer_qty = float(row.get("buffer_qty") or 0)
        balance = float(row.get("balance_production_qty") or 0)
        production_pending = float(row.get("production_pending") or 0)

        total_so += req
        total_produced_qty += max(0.0, produced)
        total_production_requirement += max(0.0, req + buffer_qty)
        total_production_pending += max(0.0, production_pending)

        if balance > 0:
            total_pending += balance
            parts_pending += 1
        else:
            total_excess += abs(balance)
            parts_completed += 1
        total_parts += 1

    dispatch_qty_mtd = 0.0
    dispatch_invoice_count_mtd = 0
    try:
        month_start = date(period_year, period_month, 1)
        if period_month == 12:
            next_month_start = date(period_year + 1, 1, 1)
        else:
            next_month_start = date(period_year, period_month + 1, 1)
        month_end = next_month_start - timedelta(days=1)
        dispatch_row = fetch_one(
            """
            SELECT
                COALESCE(SUM(SD_LOTSIZE), 0) AS dispatched_qty_mtd,
                COUNT(DISTINCT COALESCE(NULLIF(TRIM(SD_INVOICE), ''), SD_ID)) AS dispatch_invoice_count_mtd
            FROM scheduled_customerdispatch
            INNER JOIN scheduled_customer ON SD_CSID = CS_Id
            INNER JOIN customer ON CU_Id = CS_CUSTID
            INNER JOIN schedule_details ON SC_Id = CS_SCID
            INNER JOIN components ON CO_Id = SC_COMPID
            INNER JOIN dispatch_status ON DS_Id = SD_Status
            WHERE SD_Status = 7
              AND CS_Date BETWEEN %s AND %s
            """,
            (month_start.isoformat(), month_end.isoformat()),
        )
        if dispatch_row:
            dispatch_qty_mtd = float(dispatch_row.get("dispatched_qty_mtd") or 0.0)
            dispatch_invoice_count_mtd = int(
                dispatch_row.get("dispatch_invoice_count_mtd") or 0
            )
    except Exception:
        pass

    production_kpi: Dict[str, Any] = {
        "planned": 0.0,
        "openingStock": 0.0,
        "balance": 0.0,
        "produced": 0.0,
        "validActual": 0.0,
        "excess": 0.0,
        "scheduled": 0.0,
        "dispatched": 0.0,
        "pct": None,
    }
    try:
        production_kpi = (
            get_yearly_production_month_kpi(period_month, period_year)
            if precise
            else get_fast_production_month_kpi(period_month, period_year)
        )
        if precise:
            production_kpi = dict(production_kpi)
            production_kpi["precise"] = True
        # Quantity Progress Balance Qty / Actual / Excess align with inventory / Yearly Production.
        total_pending = float(production_kpi.get("balance") or 0.0)
        total_produced_qty = float(production_kpi.get("produced") or 0.0)
        total_production_pending = float(production_kpi.get("planned") or 0.0)
        total_excess = max(0.0, float(production_kpi.get("excess") or 0.0))
    except Exception:
        pass

    dispatch_kpi: Dict[str, Any] = {
        "scheduled": 0.0,
        "dispatched": 0.0,
        "pct": None,
    }
    try:
        # Prefer Yearly Production scheduled/dispatched (includes hybrid BOM
        # INV_QTY attribution) so Overview matches that report.
        yp_scheduled = float(production_kpi.get("scheduled") or 0.0)
        yp_dispatched = float(production_kpi.get("dispatched") or 0.0)
        if yp_scheduled > 0 or yp_dispatched > 0:
            dispatch_kpi = {
                "scheduled": yp_scheduled,
                "dispatched": yp_dispatched,
                "pct": (
                    round((100.0 * yp_dispatched / yp_scheduled), 2)
                    if yp_scheduled > 0
                    else None
                ),
            }
            dispatch_qty_mtd = yp_dispatched
        else:
            from .dispatch_calendar import get_dispatch_kpi

            dispatch_kpi = get_dispatch_kpi(period_month, period_year)
            dispatch_qty_mtd = float(dispatch_kpi.get("dispatched") or 0.0)
    except Exception:
        pass

    bom_delivery_kpi: Dict[str, Any] = {
        "scheduled": 0.0,
        "delivered": 0.0,
        "balance": 0.0,
        "pct": None,
        "reportId": BOM_DISPATCH_REPORT_ID,
        "pivotReportId": BOM_DISPATCH_PIVOT_REPORT_ID,
    }
    try:
        bom_delivery_kpi = get_bom_delivery_kpi(period_month, period_year)
    except Exception:
        pass

    ytd_kpi: Dict[str, Any] = {}
    try:
        from .ytd_kpi import get_ytd_kpi

        ytd_kpi = get_ytd_kpi(today)
    except Exception:
        pass

    summary = {
        "month": period_month,
        "year": period_year,
        "total_so_qty": total_so,
        "total_produced_qty": total_produced_qty,
        "total_production_requirement": total_production_requirement,
        "total_production_pending": total_production_pending,
        "total_pending_qty": total_pending,
        "total_positive_balance_production": total_pending,
        "total_excess_qty": total_excess,
        "parts_total": total_parts,
        "parts_completed": parts_completed,
        "parts_pending": parts_pending,
        "dispatch_qty_mtd": dispatch_qty_mtd,
        "dispatch_invoice_count_mtd": dispatch_invoice_count_mtd,
        "production_kpi": production_kpi,
        "dispatch_kpi": dispatch_kpi,
        "bom_delivery_kpi": bom_delivery_kpi,
        "ytd_kpi": ytd_kpi,
    }
    if cache_seconds > 0:
        with _REPORT_SUMMARY_CACHE_LOCK:
            _REPORT_SUMMARY_CACHE[period_key] = {
                "ts": now,
                "summary": dict(summary),
            }
    return summary


def get_production_vs_requirement(limit: int = 15) -> Dict[str, Any]:
    """Top components by pending production (based on balance production qty)."""
    rows = _get_enriched_rows_for_reports()

    ranked: List[Dict[str, Any]] = []
    for row in rows:
        req = float(row.get("feb") or 0)
        balance = float(row.get("balance_production_qty") or 0)
        pending = max(balance, 0.0)
        excess = abs(min(balance, 0.0))
        ranked.append(
            {
                "part_no": row.get("part_no"),
                "part_name": row.get("part_name"),
                "required_qty": req,
                "pending_qty": pending,
                "excess_qty": excess,
                "balance_qty": balance,
            }
        )

    ranked.sort(key=lambda r: r["pending_qty"], reverse=True)
    top = ranked[: max(1, limit)]

    return {
        "items": top,
        "labels": [f'{r["part_no"]}' for r in top],
        "required": [r["required_qty"] for r in top],
        "pending": [r["pending_qty"] for r in top],
        "excess": [r["excess_qty"] for r in top],
        "meta": top,
    }


def get_completion_buckets() -> Dict[str, Any]:
    """Bucket components by fulfillment based on balance production qty."""
    rows = _get_enriched_rows_for_reports()

    buckets = {
        "NotStarted": 0,
        "Low(0-50%)": 0,
        "Medium(50-90%)": 0,
        "NearDone(90-100%)": 0,
        "DoneOrExcess(>=100%)": 0,
    }

    for row in rows:
        req = float(row.get("feb") or 0)
        balance = float(row.get("balance_production_qty") or 0)
        if req <= 0:
            continue
        pending = max(balance, 0.0)
        pct = max(0.0, min(1.0, (req - pending) / req))
        if pct <= 0.0:
            buckets["NotStarted"] += 1
        elif pct < 0.5:
            buckets["Low(0-50%)"] += 1
        elif pct < 0.9:
            buckets["Medium(50-90%)"] += 1
        elif pct < 1.0:
            buckets["NearDone(90-100%)"] += 1
        else:
            buckets["DoneOrExcess(>=100%)"] += 1

    labels = list(buckets.keys())
    counts = [buckets[label] for label in labels]
    return {
        "buckets": [{"label": l, "count": c} for l, c in zip(labels, counts)],
        "labels": labels,
        "counts": counts
    }


def get_top_shortfalls(limit: int = 20) -> List[Dict[str, Any]]:
    """Return parts with the highest pending balance production quantity."""
    rows = _get_enriched_rows_for_reports()
    items: List[Dict[str, Any]] = []
    for row in rows:
        req = float(row.get("feb") or 0)
        balance = float(row.get("balance_production_qty") or 0)
        pending = max(balance, 0.0)
        excess = abs(min(balance, 0.0))
        if pending <= 0 and excess <= 0:
            continue
        items.append(
            {
                "part_no": row.get("part_no"),
                "part_name": row.get("part_name"),
                "required_qty": req,
                "pending_qty": pending,
                "excess_qty": excess,
                "balance_qty": balance,
            }
        )

    items.sort(key=lambda r: r["pending_qty"], reverse=True)
    return items[: max(1, limit)]


def get_pending_treemap(limit: int = 40) -> List[Dict[str, Any]]:
    """Treemap payload for pending component production."""
    rows = _get_enriched_rows_for_reports()
    items: List[Dict[str, Any]] = []
    for row in rows:
        balance = float(row.get("balance_production_qty") or 0)
        pending = max(balance, 0.0)
        if pending <= 0:
            continue
        items.append(
            {
                "part_no": row.get("part_no"),
                "part_name": row.get("part_name"),
                "pending_qty": pending,
            }
        )
    items.sort(key=lambda r: r["pending_qty"], reverse=True)
    return {"items": items[: max(1, limit)]}


RM_SHORTAGE_WEEK_BUCKETS: Dict[str, Tuple[int, int]] = {
    "week_1": (1, 7),
    "week_2": (8, 14),
    "week_3": (15, 21),
    "week_4": (22, 28),
    "week_5": (29, 31),
}


def _rm_shortage_by_material_from_req(
    rows: List[Dict[str, Any]],
    req_by_rm: Dict[str, float],
) -> List[Dict[str, Any]]:
    """Material-level RM shortage from pre-aggregated requirement kg per RM key."""
    seen_shortage_mat: set = set()
    out: List[Dict[str, Any]] = []
    for row in rows:
        key = _rm_material_group_key(row)
        if key.startswith("__nopart__") or key in seen_shortage_mat:
            continue
        seen_shortage_mat.add(key)
        ca = float(row.get("current_acceptedqty") or 0)
        tpr = round(float(req_by_rm.get(key, 0.0)), 2)
        shortage = round(ca - tpr, 2)
        rm_code = str(row.get("rm_rawmt_part_no") or key).strip() or key
        out.append(
            {
                "rm_rawmt_part_no": rm_code,
                "current_acceptedqty": ca,
                "total_rm_production_requirement": tpr,
                "rm_shortage_actual": shortage,
            }
        )
    out.sort(key=lambda r: abs(float(r["rm_shortage_actual"])), reverse=True)
    return out


def _week_rm_req_by_material(
    rows: List[Dict[str, Any]],
    day_qty_by_part: Dict[str, Dict[str, Any]],
    day_start: int,
    day_end: int,
    days_in_month: int,
) -> Dict[str, float]:
    """Sum production-calendar pending qty × rm_conval (kg) by RM material key."""
    req_by_rm: Dict[str, float] = defaultdict(float)
    for row in rows:
        pk = _normalize_inventory_part_key(row.get("part_no"))
        if not pk:
            continue
        rm_conval = float(row.get("rm_conval") or 0)
        if rm_conval <= 0:
            continue
        part_days = day_qty_by_part.get(pk)
        days_map = (part_days or {}).get("days") or {}
        week_qty = sum(
            float(days_map.get(f"day_{d}") or 0)
            for d in range(day_start, min(day_end, days_in_month) + 1)
        )
        if week_qty <= 0:
            continue
        key = _rm_material_group_key(row)
        req_by_rm[key] += round((week_qty * rm_conval) / 1000, 2)
    return dict(req_by_rm)


def _attach_week_requirement_to_material_items(
    items: List[Dict[str, Any]],
    rows: List[Dict[str, Any]],
    week_breakdown_by_rm: Dict[str, Dict[str, float]],
) -> None:
    """Add week_requirement_kg and week_shortage_kg to each material shortage row."""
    for item in items:
        rm_code = str(item.get("rm_rawmt_part_no") or "").strip()
        matched: Dict[str, float] = {}
        for row in rows:
            key = _rm_material_group_key(row)
            code = str(row.get("rm_rawmt_part_no") or key).strip() or key
            if code == rm_code:
                matched = week_breakdown_by_rm.get(key, {})
                break
        item["week_requirement_kg"] = matched
        item["week_shortage_kg"] = _week_shortage_kg_from_item(item, matched)


def _week_shortage_kg_from_item(
    item: Dict[str, Any],
    week_requirement: Dict[str, float],
) -> Dict[str, float]:
    """Distribute total month shortage (kg) across weeks by requirement share."""
    shortage = float(item.get("rm_shortage_actual") or 0)
    if shortage >= 0:
        return {k: 0.0 for k in RM_SHORTAGE_WEEK_BUCKETS}

    shortage_abs = abs(shortage)
    month_req = float(item.get("total_rm_production_requirement") or 0)
    week_req_total = sum(float(week_requirement.get(k, 0) or 0) for k in RM_SHORTAGE_WEEK_BUCKETS)
    denom = month_req if month_req > 0 else week_req_total
    if denom <= 0:
        return {k: 0.0 for k in RM_SHORTAGE_WEEK_BUCKETS}

    keys = list(RM_SHORTAGE_WEEK_BUCKETS.keys())
    out: Dict[str, float] = {}
    allocated = 0.0
    for i, k in enumerate(keys):
        if i == len(keys) - 1:
            out[k] = round(max(0.0, shortage_abs - allocated), 2)
        else:
            share = round(shortage_abs * (float(week_requirement.get(k, 0) or 0) / denom), 2)
            out[k] = share
            allocated += share
    return out


def _week_requirement_breakdown_by_material(
    rows: List[Dict[str, Any]],
    day_qty_by_part: Dict[str, Dict[str, Any]],
    days_in_month: int,
) -> Dict[str, Dict[str, float]]:
    """RM material key -> week_1 … week_5 requirement kg."""
    breakdown: Dict[str, Dict[str, float]] = defaultdict(dict)
    for period_key, (day_start, day_end) in RM_SHORTAGE_WEEK_BUCKETS.items():
        week_req = _week_rm_req_by_material(
            rows,
            day_qty_by_part,
            day_start,
            day_end,
            days_in_month,
        )
        for rm_key, kg in week_req.items():
            breakdown[rm_key][period_key] = kg
    return {k: dict(v) for k, v in breakdown.items()}


def get_rm_chart_data(limit: int = 20, include_weeks: bool = True) -> Dict[str, Any]:
    """Return aggregated raw-material chart series from enriched dashboard rows.

    ``include_weeks=False`` skips the production-calendar rebuild used for W1–W5
    shortage stacking (often 15s+). Overview loads that in a second request.
    """
    limit = max(1, int(limit or 20))
    include_weeks = bool(include_weeks)
    try:
        cache_seconds = int(
            current_app.config.get("INVENTORY_BASE_CACHE_SECONDS", 300) or 300
        )
    except RuntimeError:
        cache_seconds = 300
    cache_key = f"rm-charts:{limit}:weeks={1 if include_weeks else 0}"
    now = time.monotonic()
    if cache_seconds > 0:
        with _RM_CHART_CACHE_LOCK:
            entry = _RM_CHART_CACHE.get(cache_key) or {}
            cached = entry.get("data")
            if cached is not None and (now - float(entry.get("ts") or 0.0)) < cache_seconds:
                return dict(cached)

    rows = _get_enriched_rows_for_reports()
    _apply_rm_allocation_metrics(rows)

    top_rm: List[Dict[str, Any]] = []
    material_agg: Dict[str, float] = {}

    for row in rows:
        rm_req = float(row.get("rm_requirement") or 0)
        rm_inward = float(row.get("rm_inward_accepted_qty") or 0)
        rm_part = row.get("rm_rawmt_part_no") or ""

        top_rm.append(
            {
                "part_no": row.get("part_no"),
                "part_name": row.get("part_name"),
                "rm_requirement": rm_req,
                "rm_inward_accepted_qty": rm_inward,
                "rm_rawmt_part_no": rm_part,
                "rm_balance_kgs": float(row.get("rm_balance_kgs") or 0),
                "current_stock_available": float(row.get("current_stock_available") or 0),
            }
        )

        if rm_part and rm_req != 0:
            material_agg[rm_part] = material_agg.get(rm_part, 0) + rm_req

    top_rm.sort(key=lambda r: abs(r["rm_requirement"]), reverse=True)
    top_rm = top_rm[: max(1, limit)]

    mat_labels = sorted(material_agg.keys(), key=lambda k: material_agg[k], reverse=True)
    mat_values = [material_agg[k] for k in mat_labels]

    seen_mat: set = set()
    material_stock_vs_req: List[Dict[str, Any]] = []
    for row in rows:
        key = _rm_material_group_key(row)
        if key.startswith("__nopart__") or key in seen_mat:
            continue
        seen_mat.add(key)
        material_stock_vs_req.append(
            {
                "rm_code": str(row.get("rm_rawmt_part_no") or key).strip() or key,
                "current_stock": float(row.get("current_acceptedqty") or 0),
                "total_production_req": float(row.get("total_rm_production_requirement") or 0),
                "total_rm_utilized": float(row.get("total_rm_utilized") or 0),
            }
        )
    material_stock_vs_req.sort(
        key=lambda x: x["total_production_req"], reverse=True
    )
    material_stock_vs_req = material_stock_vs_req[: max(1, min(limit, 15))]

    top_rm_balance = sorted(
        rows,
        key=lambda r: abs(float(r.get("rm_balance_kgs") or 0)),
        reverse=True,
    )[: max(1, limit)]
    top_rm_balance_parts = [
        {
            "part_no": r.get("part_no"),
            "rm_balance_kgs": float(r.get("rm_balance_kgs") or 0),
            "rm_requirement": float(r.get("rm_requirement") or 0),
            "rm_rawmt_part_no": r.get("rm_rawmt_part_no") or "",
        }
        for r in top_rm_balance
    ]

    util_pairs: List[Tuple[str, float]] = []
    seen_u: set = set()
    for row in rows:
        key = _rm_material_group_key(row)
        if key.startswith("__nopart__") or key in seen_u:
            continue
        seen_u.add(key)
        util_pairs.append(
            (
                str(row.get("rm_rawmt_part_no") or key).strip() or key,
                float(row.get("total_rm_utilized") or 0),
            )
        )
    util_pairs.sort(key=lambda p: p[1], reverse=True)
    util_pairs = util_pairs[:15]

    rm_shortage_rows: List[Dict[str, Any]] = []
    for row in rows:
        ca = float(row.get("current_acceptedqty") or 0)
        # Use total plant-level requirement for the RM instead of just this single part's req
        tpr = float(row.get("total_rm_production_requirement") or 0)
        shortage = round(ca - tpr, 2)
        rm_shortage_rows.append(
            {
                "part_no": row.get("part_no"),
                "part_name": row.get("part_name"),
                "rm_rawmt_part_no": row.get("rm_rawmt_part_no") or "",
                "current_acceptedqty": ca,
                "rm_requirement": tpr,
                "rm_shortage_actual": shortage,
            }
        )
    rm_shortage_rows.sort(
        key=lambda r: abs(float(r["rm_shortage_actual"])), reverse=True
    )
    rm_shortage_by_part = rm_shortage_rows[: max(1, min(limit, 15))]

    # Month shortage from allocated row totals — no production calendar required.
    month_req_by_rm: Dict[str, float] = {}
    for row in rows:
        key = _rm_material_group_key(row)
        if key.startswith("__nopart__"):
            continue
        month_req_by_rm[key] = float(row.get("total_rm_production_requirement") or 0)
    rm_shortage_by_material = _rm_shortage_by_material_from_req(rows, month_req_by_rm)
    rm_shortage_by_material_periods: Dict[str, List[Dict[str, Any]]] = {
        "month": rm_shortage_by_material,
    }
    weeks_ready = False

    if include_weeks:
        from datetime import date as _date_cls
        import calendar as _calendar_mod
        from .production_calendar import get_production_day_qty_by_part

        today = _date_cls.today()
        days_in_month = _calendar_mod.monthrange(today.year, today.month)[1]
        day_qty_by_part = get_production_day_qty_by_part(today.month, today.year)
        week_breakdown_by_rm = _week_requirement_breakdown_by_material(
            rows,
            day_qty_by_part,
            days_in_month,
        )
        _attach_week_requirement_to_material_items(
            rm_shortage_by_material,
            rows,
            week_breakdown_by_rm,
        )
        for period_key, (day_start, day_end) in RM_SHORTAGE_WEEK_BUCKETS.items():
            week_req = _week_rm_req_by_material(
                rows,
                day_qty_by_part,
                day_start,
                day_end,
                days_in_month,
            )
            week_items = _rm_shortage_by_material_from_req(rows, week_req)
            _attach_week_requirement_to_material_items(
                week_items,
                rows,
                week_breakdown_by_rm,
            )
            rm_shortage_by_material_periods[period_key] = week_items
        weeks_ready = True

    payload = {
        "top_rm_parts": top_rm,
        "material_mix": {"labels": mat_labels, "values": mat_values},
        "material_stock_vs_req": material_stock_vs_req,
        "top_rm_balance_parts": top_rm_balance_parts,
        "material_utilized": {
            "labels": [p[0] for p in util_pairs],
            "values": [p[1] for p in util_pairs],
        },
        "rm_shortage_by_part": rm_shortage_by_part,
        "rm_shortage_by_material": rm_shortage_by_material,
        "rm_shortage_by_material_periods": rm_shortage_by_material_periods,
        "weeksReady": weeks_ready,
    }
    if cache_seconds > 0:
        with _RM_CHART_CACHE_LOCK:
            _RM_CHART_CACHE[cache_key] = {"ts": time.monotonic(), "data": dict(payload)}
    return payload


# ══════════════════════════════════════════════════════════════════════════
# DPR — Daily Production Review
# ══════════════════════════════════════════════════════════════════════════

def _dpr_operator_label(row: Dict[str, Any]) -> str:
    name = str(row.get("name") or "").strip()
    ecno = str(row.get("ecno") or "").strip()
    if name and ecno and name.lower() != ecno.lower():
        return f"{name} ({ecno})"
    return name or ecno


def get_dpr_operator_options() -> List[Dict[str, Any]]:
    """Active press operators (OP_OTID = 1) for DPR line assignment."""
    rows = fetch_all(
        """
        SELECT
            OP_ID AS id,
            COALESCE(OP_ECNO, '') AS ecno,
            COALESCE(OP_NAME, '') AS name
        FROM operators
        WHERE OP_ACTIVEYN = 'Y' AND OP_OTID = 1
        ORDER BY OP_NAME, OP_ECNO
        """
    )
    out: List[Dict[str, Any]] = []
    for row in rows:
        if not row or row.get("id") is None:
            continue
        out.append(
            {
                "id": int(row["id"]),
                "label": _dpr_operator_label(row),
            }
        )
    return out


def get_dpr_machine_options() -> List[Dict[str, Any]]:
    """Machine dropdown options from machinemaster (press / MCM_Type = 1)."""
    sql = (
        "SELECT MCM_Id AS id, MCM_Name AS label FROM machinemaster "
        "WHERE MCM_Type = 1 AND MCM_ACTIVEYN = 'Y' ORDER BY MCM_Name"
    )
    rows = fetch_all(sql)
    out: List[Dict[str, Any]] = []
    for row in rows:
        if not row:
            continue
        keys = {str(k).lower(): k for k in row.keys()}
        id_key = (
            keys.get("id")
            or keys.get("machine_id")
            or keys.get("mc_id")
            or keys.get("mcm_id")
        )
        label_key = (
            keys.get("label")
            or keys.get("name")
            or keys.get("machine_name")
            or keys.get("mcm_name")
            or id_key
        )
        if id_key is None:
            continue
        mid = row.get(id_key)
        label = row.get(label_key) if label_key else mid
        out.append(
            {
                "id": str(mid).strip() if mid is not None else "",
                "label": str(label).strip() if label is not None else "",
            }
        )
    return [x for x in out if x["id"]]


def get_hub_pulse_feed() -> List[Dict[str, Any]]:
    """Short ops ticker for the Hub top bar across core transactional tables."""

    cache_seconds = int(current_app.config.get("HUB_PULSE_CACHE_SECONDS", 20) or 20)
    now = time.monotonic()
    if cache_seconds > 0:
        with _PULSE_CACHE_LOCK:
            cached_ts = float(_PULSE_CACHE.get("ts") or 0.0)
            if (now - cached_ts) < cache_seconds:
                return list(_PULSE_CACHE.get("items") or [])

    def _table_columns(table: str) -> set:
        schema_cache_seconds = int(
            current_app.config.get("HUB_SCHEMA_CACHE_SECONDS", 600) or 600
        )
        if schema_cache_seconds > 0:
            cached = _PULSE_SCHEMA_CACHE.get(table)
            if cached and (now - cached[0]) < schema_cache_seconds:
                return set(cached[1])
        rows = fetch_all(
            """
            SELECT COLUMN_NAME
            FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = %s
            """,
            (table,),
        )
        cols = {str(r.get("COLUMN_NAME") or "").strip() for r in rows}
        if schema_cache_seconds > 0:
            _PULSE_SCHEMA_CACHE[table] = (now, cols)
        return cols

    def _pick(cols: set, candidates: List[str]) -> Optional[str]:
        low_map = {str(c).lower(): c for c in cols}
        for c in candidates:
            hit = low_map.get(str(c).lower())
            if hit:
                return hit
        return None

    def _qid(col: str) -> str:
        return f"`{col}`"

    pulse: List[Dict[str, Any]] = []
    enriched_done: set = set()

    # 1) Production details (explicit, rich event)
    try:
        prods = fetch_all(
            """
            SELECT TRIM(co.CO_PARTNO) AS part_no, pd.PD_PRODQTY AS qty, pd.PD_DATE AS date
            FROM production_details pd
            INNER JOIN components_tool ct ON pd.PD_TOOLID = ct.CT_ID
            INNER JOIN components co ON ct.CT_COMPID = co.CO_ID
            ORDER BY pd.PD_DATE DESC
            LIMIT 5
            """
        )
        for p in prods:
            qraw = p.get("qty")
            try:
                qn = int(float(qraw)) if qraw is not None and str(qraw).strip() != "" else 0
            except (TypeError, ValueError):
                qn = 0
            pn = str(p.get("part_no") or "").strip() or "—"
            pulse.append(
                {
                    "id": f"prod-{pn}-{p.get('date')}",
                    "text": f"Production: {qn} nos of {pn}",
                    "time": p.get("date"),
                }
            )
    except Exception:
        pass

    # 2) Enriched table-specific feeds (as available)
    try:
        rows = fetch_all(
            """
            SELECT
                ct.CT_DATE AS event_time,
                ct.CT_ID AS event_ref,
                ct.CT_QTY AS event_qty,
                COALESCE(c.CO_PARTNO, '') AS part_no,
                COALESCE(c.CO_PARTNAME, '') AS part_name,
                COALESCE(os.OS_NAME, '') AS stage_name
            FROM comp_transaction ct
            LEFT JOIN components c ON c.CO_ID = ct.CT_COMPID
            LEFT JOIN comp_opstages os ON os.OS_ID = ct.CT_OPSTAGE
            ORDER BY ct.CT_DATE DESC, ct.CT_ID DESC
            LIMIT 2
            """
        )
        for idx, r in enumerate(rows):
            stage = str(r.get("stage_name") or "").strip() or "Stage N/A"
            part = str(r.get("part_no") or "").strip()
            part_name = str(r.get("part_name") or "").strip()
            part_txt = part if part else (part_name if part_name else "Unknown part")
            pulse.append(
                {
                    "id": f"comp_transaction-{r.get('event_ref')}-{idx}",
                    "text": f"Component movement | {stage} | {part_txt} | Qty {r.get('event_qty')}",
                    "time": r.get("event_time"),
                }
            )
        if rows:
            enriched_done.add("comp_transaction")
    except Exception:
        pass

    try:
        rows = fetch_all(
            """
            SELECT
                do.SO_NO AS event_ref,
                do.STATUS_ID AS status_id,
                COALESCE(ds.DS_NAME, '') AS status_name,
                do.DISPATCHED_QTY AS event_qty,
                do.DISPATCHED_DATE AS event_time
            FROM dispatch_order do
            LEFT JOIN dispatch_status ds ON ds.DS_ID = do.STATUS_ID
            ORDER BY do.DISPATCHED_DATE DESC, do.DISPATCH_ORDER_ID DESC
            LIMIT 2
            """
        )
        for idx, r in enumerate(rows):
            status = str(r.get("status_name") or "").strip()
            if not status:
                status = f"Status {r.get('status_id')}"
            pulse.append(
                {
                    "id": f"dispatch_order-{r.get('event_ref')}-{idx}",
                    "text": f"Dispatch order | {r.get('event_ref')} | {status} | Qty {r.get('event_qty')}",
                    "time": r.get("event_time"),
                }
            )
        if rows:
            enriched_done.add("dispatch_order")
    except Exception:
        pass

    try:
        rows = fetch_all(
            """
            SELECT
                it.TRANSACTION_DATE AS event_time,
                it.QTY AS event_qty,
                it.TRANSACTION_TYPE_ID AS ttype_id
            FROM inventory_transaction it
            ORDER BY it.TRANSACTION_DATE DESC
            LIMIT 2
            """
        )
        for idx, r in enumerate(rows):
            ttype = str(r.get("ttype_id") or "").strip() or "N/A"
            pulse.append(
                {
                    "id": f"inventory_transaction-{ttype}-{r.get('event_time')}-{idx}",
                    "text": f"Inventory movement | Type {ttype} | Qty {r.get('event_qty')}",
                    "time": r.get("event_time"),
                }
            )
        if rows:
            enriched_done.add("inventory_transaction")
    except Exception:
        pass

    try:
        rows = fetch_all(
            """
            SELECT
                rt.RT_DATE AS event_time,
                rt.RT_ID AS event_ref,
                rt.RT_QTY AS event_qty,
                rt.RT_MOVEMENT AS movement_code,
                rt.RT_MOVEMENTTYPE AS movement_type_id,
                COALESCE(rm.ML_DESCRIPTION, '') AS movement_type_name
            FROM rm_transaction rt
            LEFT JOIN rm_movements rm ON rm.ML_ID = rt.RT_MOVEMENTTYPE
            ORDER BY rt.RT_DATE DESC, rt.RT_ID DESC
            LIMIT 2
            """
        )
        for idx, r in enumerate(rows):
            mv = str(r.get("movement_code") or "").strip().upper()
            mv_txt = "Inward" if mv == "I" else ("Outward" if mv == "O" else (mv or "N/A"))
            mv_type = str(r.get("movement_type_name") or "").strip()
            if not mv_type:
                mv_type = f"Type {r.get('movement_type_id')}"
            pulse.append(
                {
                    "id": f"rm_transaction-{r.get('event_ref')}-{idx}",
                    "text": f"RM movement | {mv_txt} | {mv_type} | Qty {r.get('event_qty')}",
                    "time": r.get("event_time"),
                }
            )
        if rows:
            enriched_done.add("rm_transaction")
    except Exception:
        pass

    # 3) Generic feed builders for remaining tables
    generic_specs = [
        ("comp_transaction", "Component movement", ["CT_Date", "ct_date", "created_at"], ["CT_QTy", "ct_qty", "qty"], ["CT_ID", "ct_id", "CT_CompId", "ct_compid"]),
        ("dispatch_order", "Dispatch order", ["DO_Date", "dispatch_date", "created_at", "updated_at"], ["DO_QTY", "qty", "order_qty"], ["DO_NO", "dispatch_no", "order_no", "SO_NO", "so_no"]),
        ("inventory_transaction", "Inventory movement", ["IT_Date", "trans_date", "transaction_date", "created_at", "updated_at"], ["IT_Qty", "qty", "quantity"], ["IT_ID", "it_id", "tag_id", "TAG_ID"]),
        ("rm_transaction", "RM movement", ["RT_Date", "trans_date", "created_at", "updated_at"], ["RT_Qty", "qty", "quantity"], ["RT_ID", "rt_id", "RT_BatchNo", "rt_batchno"]),
        ("scheduled_customer", "Customer schedule", ["CS_DATE", "created_at", "updated_at"], ["CS_QTY", "qty"], ["CS_Id", "CS_SCID"]),
        ("tool_life", "Tool update", ["updated_at", "TL_updated_at", "created_at"], ["TL_tool_life", "TL_preventive_maintenance_strokes"], ["TL_tool_number", "TL_tool_id"]),
    ]

    for table, title, date_candidates, qty_candidates, id_candidates in generic_specs:
        try:
            if table in enriched_done:
                continue
            cols = _table_columns(table)
            if not cols:
                continue
            dcol = _pick(cols, date_candidates)
            qcol = _pick(cols, qty_candidates)
            icol = _pick(cols, id_candidates)
            if not dcol and not icol:
                continue

            select_bits = [f"{_qid(dcol)} AS event_time"]
            if dcol:
                select_bits = [f"{_qid(dcol)} AS event_time"]
            else:
                select_bits = ["NULL AS event_time"]
            if qcol:
                select_bits.append(f"{_qid(qcol)} AS event_qty")
            if icol:
                select_bits.append(f"{_qid(icol)} AS event_ref")
            order_col = dcol or icol
            sql = f"SELECT {', '.join(select_bits)} FROM {_qid(table)} ORDER BY {_qid(order_col)} DESC LIMIT 2"
            rows = fetch_all(sql)
            for idx, r in enumerate(rows):
                qty = r.get("event_qty")
                ref = str(r.get("event_ref") or "").strip()
                qty_txt = ""
                if qty is not None and str(qty).strip() != "":
                    qty_txt = f" | Qty {qty}"
                ref_txt = f" | {ref}" if ref else ""
                pulse.append(
                    {
                        "id": f"{table}-{ref or 'x'}-{r.get('event_time')}-{idx}",
                        "text": f"{title}{ref_txt}{qty_txt}",
                        "time": r.get("event_time"),
                    }
                )
        except Exception:
            # Keep pulse resilient even when one source schema differs.
            continue

    # 4) DPR daily snapshot for context
    try:
        today = datetime.now().date().isoformat()
        row = fetch_one(
            "SELECT COUNT(*) AS c FROM dpr_daily_review WHERE review_date = %s",
            (today,),
        )
        c = int(row.get("c") or 0) if row else 0
        pulse.append(
            {
                "id": "dpr-today",
                "text": f"DPR today: {c} line(s) updated",
                "time": today,
            }
        )
    except Exception:
        pass

    pulse.sort(key=lambda x: str(x.get("time") or ""), reverse=True)
    items = pulse[:18]
    if cache_seconds > 0:
        with _PULSE_CACHE_LOCK:
            _PULSE_CACHE["ts"] = now
            _PULSE_CACHE["items"] = list(items)
    return items


def get_dpr_qr_storage_dir() -> Path:
    """Directory for DPR machine QR PNGs (`qr-codes/` at project root by default)."""
    configured = str(current_app.config.get("DPR_QR_STORAGE_DIR") or "").strip()
    if configured:
        expanded = os.path.expandvars(os.path.expanduser(configured))
        p = Path(expanded)
        if p.is_absolute():
            return p
        if getattr(sys, "frozen", False):
            base_dir = Path(sys.executable).resolve().parent
        else:
            base_dir = Path(current_app.root_path).parent
        return (base_dir / p).resolve()
    if getattr(sys, "frozen", False):
        base_dir = Path(sys.executable).resolve().parent
    else:
        base_dir = Path(current_app.root_path).parent
    return (base_dir / "qr-codes").resolve()


def write_dpr_machine_qr_png(path: Union[str, Path], scan_url: str, machine_label: str) -> None:
    """Render QR for scan_url and stamp machine name above (shop-floor print)."""
    try:
        import qrcode
    except ImportError as e:
        raise RuntimeError("Install the qrcode package (see requirements.txt)") from e
    from PIL import Image, ImageDraw, ImageFont

    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)

    qr_img = qrcode.make(scan_url).convert("RGB")
    label = str(machine_label or "").strip() or "Machine"
    pad = 14
    label_h = 46
    canvas = Image.new(
        "RGB",
        (qr_img.width + pad * 2, qr_img.height + label_h + pad * 2),
        "white",
    )
    draw = ImageDraw.Draw(canvas)
    try:
        font = ImageFont.truetype("arial.ttf", 22)
    except Exception:
        font = ImageFont.load_default()
    bbox = draw.textbbox((0, 0), label, font=font)
    text_w = max(0, bbox[2] - bbox[0])
    text_x = max(pad, (canvas.width - text_w) // 2)
    draw.text((text_x, pad), label, fill="black", font=font)
    canvas.paste(qr_img, (pad, label_h + pad))
    canvas.save(str(out))


def fetch_dpr_machine_qr_row(machine_id: str) -> Optional[Dict[str, Any]]:
    """Lookup `dpr_machine_qr` (machine_id, qr_token, png_filename). Returns None if missing or table absent."""
    mid = str(machine_id or "").strip()
    if not mid:
        return None
    try:
        row = fetch_one(
            """
            SELECT machine_id, qr_token, png_filename
            FROM dpr_machine_qr
            WHERE machine_id = %s
            """,
            (mid,),
        )
        return row
    except Exception:
        return None


def list_dpr_machine_pages() -> List[Dict[str, Any]]:
    """Machines that have a shop-floor page, for the machine switcher."""
    try:
        rows = fetch_all(
            """
            SELECT machine_id, qr_token
            FROM dpr_machine_qr
            WHERE qr_token IS NOT NULL AND TRIM(qr_token) <> ''
            """
        )
    except Exception:
        return []
    labels = {m["id"]: m["label"] for m in get_dpr_machine_options()}
    pages: List[Dict[str, Any]] = []
    for row in rows or []:
        mid = str(row.get("machine_id") or "").strip()
        tok = str(row.get("qr_token") or "").strip()
        if not mid or not tok:
            continue
        pages.append(
            {
                "machineId": mid,
                "machineLabel": labels.get(mid, mid),
                "qrToken": tok,
            }
        )
    pages.sort(key=lambda item: (item["machineLabel"].lower(), item["machineId"].lower()))
    return pages


def fetch_dpr_machine_by_qr_token(token: str) -> Optional[Dict[str, Any]]:
    """Resolve stable shop-floor QR token to a machine row."""
    tok = str(token or "").strip()
    if not tok:
        return None
    try:
        row = fetch_one(
            """
            SELECT machine_id, qr_token, png_filename
            FROM dpr_machine_qr
            WHERE qr_token = %s
            """,
            (tok,),
        )
        return row
    except Exception:
        return None


# Synthetic DPR part numbers (not in components) for new-product lines.
_DPR_NPD_PARTS: Tuple[Tuple[str, str], ...] = (
    ("NPD-001", "New Product Development"),
    ("NPD-002", "New Product Development"),
    ("NPD-003", "New Product Development"),
    ("NPD-004", "New Product Development"),
)
# Former NPD-XXX picklist slot (now NPD-004); keep name resolution for existing DPR rows.
_DPR_NPD_LEGACY_PART_NAMES: Dict[str, str] = {
    "NPD-XXX": "New Product Development",
}


def get_dpr_part_options(limit: int = 8000, *, include_npd: bool = True) -> List[Dict[str, str]]:
    """Distinct active components for Part No picklist."""
    sql = """
        SELECT TRIM(co_partNo) AS part_no, MIN(CO_PARTNAME) AS part_name
        FROM components
        WHERE co_activeyn = 'Y'
        GROUP BY TRIM(co_partNo)
        ORDER BY part_no
        LIMIT %s
    """
    rows = fetch_all(sql, (max(1, min(limit, 20000)),))
    out = [
        {
            "part_no": str(r["part_no"] or "").strip(),
            "part_name": str(r["part_name"] or "").strip(),
        }
        for r in rows
        if r.get("part_no")
    ]
    if include_npd:
        existing = {str(x.get("part_no") or "").strip().lower() for x in out}
        for part_no, part_name in _DPR_NPD_PARTS:
            if part_no.lower() not in existing:
                out.append({"part_no": part_no, "part_name": part_name})
                existing.add(part_no.lower())
    out.sort(key=lambda x: str(x.get("part_no") or "").strip().lower())
    return out


def get_rm_calculator_part_options(limit: int = 8000) -> List[Dict[str, str]]:
    """DPR-style part picklist without synthetic new-product-development parts."""
    return get_dpr_part_options(limit, include_npd=False)


def _dpr_active_tools_for_part(part_no: str) -> List[str]:
    """Active tool numbers for a part, latest first, deduped."""
    p = str(part_no or "").strip()
    if not p:
        return []
    sql = """
        SELECT ct.ct_toolno AS tool_no
        FROM components_tool ct
        INNER JOIN components c ON ct.CT_COMPID = c.CO_ID
        WHERE ct.ct_activeyn = 'Y'
          AND c.co_activeyn = 'Y'
          AND TRIM(c.co_partNo) = %s
        ORDER BY ct.ct_id DESC
    """
    rows = fetch_all(sql, (p,))
    seen: set[str] = set()
    out: List[str] = []
    for row in rows:
        tool_no = str(row.get("tool_no") or "").strip()
        if not tool_no:
            continue
        key = tool_no.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(tool_no)
    return out


def _dpr_tool_row_for_part(part_no: str) -> Optional[Dict[str, Any]]:
    """Latest active components_tool row for a part."""
    p = str(part_no or "").strip()
    if not p:
        return None
    sql = """
        SELECT
            ct.ct_toolno AS tool_no,
            ct.CT_NO_OF_CAVITY AS cavity,
            ct.ct_rmid AS rm_id,
            mm.MM_RAWMTPARTNO AS rm_code,
            c.CO_PARENTID AS comp_id
        FROM components_tool ct
        INNER JOIN components c ON ct.CT_COMPID = c.CO_ID
        LEFT JOIN materialmaster mm ON mm.MM_ID = ct.ct_rmid
        WHERE ct.ct_activeyn = 'Y'
          AND c.co_activeyn = 'Y'
          AND TRIM(c.co_partNo) = %s
        ORDER BY ct.ct_id DESC
        LIMIT 1
    """
    row = fetch_one(sql, (p,))
    return dict(row) if row else None


def _dpr_rm_available_for_rmid(rm_id: Any) -> Optional[float]:
    """Current accepted RM qty for an RD_RMID."""
    if rm_id is None:
        return None
    try:
        rid = int(rm_id)
    except (TypeError, ValueError):
        return None
    sql = """
        SELECT ROUND(
            COALESCE(SUM(CASE WHEN ri_movement = 'I' THEN RD_acceptedqty ELSE 0 END), 0)
            - COALESCE(SUM(CASE WHEN ri_movement = 'O' THEN RD_acceptedqty ELSE 0 END), 0),
            2
        ) AS current_acceptedqty
        FROM rm_inwarddetails
        INNER JOIN rm_inwardmaster ON rd_riid = ri_id
        INNER JOIN materialmaster ON RD_RMID = MM_Id
        INNER JOIN materialtypemaster ON MM_mtId = MT_Id
        WHERE RD_RMID = %s
    """
    row = fetch_one(sql, (rid,))
    if not row or row.get("current_acceptedqty") is None:
        return None
    return float(row["current_acceptedqty"])


def _dpr_rm_issued_map(review_date: str) -> Dict[Tuple[int, int], float]:
    """RM issued grouped by (rm_id, comp_id) from rm_inward tables."""
    sql = """
        SELECT
            ROUND(
                COALESCE(SUM(CASE WHEN ri_movement = 'O' THEN RD_acceptedqty ELSE 0 END), 0)
                - COALESCE(SUM(CASE WHEN ri_movement = 'I' THEN RD_acceptedqty ELSE 0 END), 0),
                2
            ) AS issued_qty,
            RD_RMID AS rm_id,
            RD_COMPID AS CO_PARENTID
        FROM rm_inwarddetails
        INNER JOIN rm_inwardmaster ON rd_riid = ri_id
        INNER JOIN materialmaster ON RD_RMID = MM_Id
        INNER JOIN materialtypemaster ON MM_mtId = MT_Id
        WHERE RI_MOVEMENTTYPE = 3
          AND rd_smid = 1
        GROUP BY RD_RMID, RD_COMPID
    """
    rows = fetch_all(sql)
    out: Dict[Tuple[int, int], float] = {}
    for r in rows:
        try:
            rid = int(r.get("rm_id"))
            comp_id = int(r.get("CO_PARENTID"))
            qty = float(r.get("issued_qty") or 0)
        except (TypeError, ValueError):
            continue
        out[(rid, comp_id)] = qty
    return out


def _dpr_strokes_consumed_by_tool() -> Dict[str, float]:
    """Total strokes per tool from production vs cavity."""
    sql = """
        SELECT
            comp.toolNo AS tool_no,
            MAX(comp.componentStrokes) AS total_strokes
        FROM (
            SELECT
                ct.CT_TOOLNO AS toolNo,
                SUM(pd.PD_PRODQTY / GREATEST(COALESCE(ct.CT_NO_OF_CAVITY, 1), 1)) AS componentStrokes
            FROM production_details pd
            INNER JOIN components_tool ct ON ct.CT_ID = pd.PD_TOOLID
            GROUP BY ct.CT_TOOLNO, ct.CT_COMPID
        ) comp
        GROUP BY comp.toolNo
    """
    rows = fetch_all(sql)
    out: Dict[str, float] = {}
    for r in rows:
        key = str(r.get("tool_no") or "").strip()
        if not key:
            continue
        try:
            out[key] = float(r.get("total_strokes") or 0)
        except (TypeError, ValueError):
            continue
    return out


def _dpr_pm_due_by_tool() -> Dict[str, float]:
    """PM Due = PM_next_stroke from latest preventive_maintenance row per tool."""
    sql = """
        SELECT
            pm.PM_tool_number AS tool_no,
            pm.PM_next_stroke AS pm_due
        FROM (
            SELECT pm1.PM_tool_number, pm1.PM_next_stroke
            FROM preventive_maintenance pm1
            INNER JOIN (
                SELECT PM_tool_number, MAX(PM_id) AS maxId
                FROM preventive_maintenance
                GROUP BY PM_tool_number
            ) latest_pm ON latest_pm.maxId = pm1.PM_id
        ) pm
        ORDER BY pm.PM_tool_number
    """
    rows = fetch_all(sql)
    out: Dict[str, float] = {}
    for r in rows:
        key = str(r.get("tool_no") or "").strip()
        if not key:
            continue
        try:
            if r.get("pm_due") is not None:
                out[key] = float(r.get("pm_due"))
        except (TypeError, ValueError):
            continue
    return out


def _dpr_rm_coverage_by_part_map() -> Dict[str, float]:
    """RM coverage nos by part from reports allocation output."""
    rows = _get_enriched_rows_for_reports()
    _apply_rm_allocation_metrics(rows)
    out: Dict[str, float] = {}
    for row in rows:
        key = str(row.get("part_no") or "").strip().lower()
        if not key:
            continue
        try:
            out[key] = float(row.get("qty_can_be_produced_nos") or 0)
        except (TypeError, ValueError):
            continue
    return out


def _dpr_rm_allocated_by_part_map() -> Dict[str, float]:
    """balance_allocated_rm_qty (kg) by part from reports allocation output."""
    rows = _get_enriched_rows_for_reports()
    _apply_rm_allocation_metrics(rows)
    out: Dict[str, float] = {}
    for row in rows:
        key = str(row.get("part_no") or "").strip().lower()
        if not key:
            continue
        try:
            out[key] = float(row.get("balance_allocated_rm_qty") or 0)
        except (TypeError, ValueError):
            continue
    return out


def _dpr_derived_fields(
    part_no: str,
    planned_qty: float,
    review_date: Optional[str] = None,
    rm_issued_by_rmid: Optional[Dict[Tuple[int, int], float]] = None,
    strokes_by_tool: Optional[Dict[str, float]] = None,
    pm_due_by_tool: Optional[Dict[str, float]] = None,
    rm_coverage_by_part: Optional[Dict[str, float]] = None,
    rm_allocated_by_part: Optional[Dict[str, float]] = None,
    selected_tool_no: Optional[str] = None,
) -> Dict[str, Any]:
    """Tool no, RM values, strokes consumed and PM due for a part + date."""
    tools = _dpr_active_tools_for_part(part_no)
    tool = _dpr_tool_row_for_part(part_no)
    tool_no = None
    selected = str(selected_tool_no or "").strip()
    if selected:
        for candidate in tools:
            if str(candidate).strip().lower() == selected.lower():
                tool_no = str(candidate).strip()
                break
    strokes = None
    pm_due = None
    rm_avail = None
    rm_issued = None
    rm_coverage_nos = None
    rm_allocated = None
    rm_code = None
    coverage_map = rm_coverage_by_part if rm_coverage_by_part is not None else _dpr_rm_coverage_by_part_map()
    alloc_map = rm_allocated_by_part if rm_allocated_by_part is not None else _dpr_rm_allocated_by_part_map()
    part_key = str(part_no or "").strip().lower()
    if part_key:
        rm_coverage_nos = coverage_map.get(part_key)
        rm_allocated = alloc_map.get(part_key)
    if not tool_no and tool:
        tool_no = tool.get("tool_no")
        if tool_no is not None:
            tool_no = str(tool_no).strip() or None
    if tool:
        rm_code = str(tool.get("rm_code") or "").strip() or None
        rm_id_raw = tool.get("rm_id")
        comp_id_raw = tool.get("comp_id")
        rm_avail = _dpr_rm_available_for_rmid(rm_id_raw)
        try:
            rm_id = int(rm_id_raw) if rm_id_raw is not None else None
        except (TypeError, ValueError):
            rm_id = None
        try:
            comp_id = int(comp_id_raw) if comp_id_raw is not None else None
        except (TypeError, ValueError):
            comp_id = None
        if rm_id is not None:
            rm_map = rm_issued_by_rmid if rm_issued_by_rmid is not None else (
                _dpr_rm_issued_map(review_date or "") if review_date else {}
            )
            if comp_id is not None:
                rm_issued = rm_map.get((rm_id, comp_id))
            if rm_issued is None:
                vals = [v for (rid, _cid), v in rm_map.items() if rid == rm_id]
                rm_issued = sum(vals) if vals else None

    if tool_no:
        s_map = strokes_by_tool if strokes_by_tool is not None else _dpr_strokes_consumed_by_tool()
        p_map = pm_due_by_tool if pm_due_by_tool is not None else _dpr_pm_due_by_tool()
        if tool_no in s_map:
            strokes = s_map[tool_no]
        else:
            for k, v in s_map.items():
                if k.strip().lower() == tool_no.lower():
                    strokes = v
                    break
        if tool_no in p_map:
            pm_due = p_map[tool_no]
        else:
            for k, v in p_map.items():
                if k.strip().lower() == tool_no.lower():
                    pm_due = v
                    break

    return {
        "toolNo": tool_no,
        "tools": tools,
        "rmCode": rm_code,
        "strokesConsumed": strokes,
        "rmIssued": rm_issued,
        "rmAvailable": rm_avail,
        "rmCoverageNos": rm_coverage_nos,
        "rmAllocated": rm_allocated,
        "pmDue": pm_due,
    }


def get_dpr_derived_preview(
    part_no: str,
    planned_qty: Optional[float] = None,
    review_date: Optional[str] = None,
    selected_tool_no: Optional[str] = None,
) -> Dict[str, Any]:
    """Tool, RM, strokes and PM due preview for part/date."""
    p = str(part_no or "").strip()
    pq = float(planned_qty or 0)
    d = str(review_date or "").strip() or None
    tool = str(selected_tool_no or "").strip() or None
    return _dpr_derived_fields(p, pq, d, selected_tool_no=tool)


def _dpr_part_name_map(part_nos: Sequence[str]) -> Dict[str, str]:
    if not part_nos:
        return {}
    uniq = sorted({str(p).strip() for p in part_nos if str(p).strip()})
    if not uniq:
        return {}
    placeholders = ",".join(["%s"] * len(uniq))
    sql = f"""
        SELECT TRIM(co_partNo) AS part_no, MIN(CO_PARTNAME) AS part_name
        FROM components
        WHERE co_activeyn = 'Y' AND TRIM(co_partNo) IN ({placeholders})
        GROUP BY TRIM(co_partNo)
    """
    rows = fetch_all(sql, tuple(uniq))
    out = {str(r["part_no"]).strip(): str(r["part_name"] or "").strip() for r in rows}
    for part_no, part_name in _DPR_NPD_PARTS:
        out.setdefault(part_no, part_name)
    for part_no, part_name in _DPR_NPD_LEGACY_PART_NAMES.items():
        out.setdefault(part_no, part_name)
    return out


def _dpr_produced_percent(planned: float, produced: Optional[float]) -> Optional[float]:
    """100 * produced / planned when planned > 0."""
    try:
        p = float(planned or 0)
    except (TypeError, ValueError):
        p = 0.0
    if p <= 0:
        return None
    if produced is None:
        return None
    try:
        q = float(produced)
    except (TypeError, ValueError):
        return None
    return round(100.0 * q / p, 2)


def _dpr_iso_datetime(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.isoformat(sep=" ", timespec="seconds")
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value).strip()


def _dpr_row_created_sort_key(created_at: Any, row_id: Any) -> Tuple[int, int]:
    """Sort key for DPR lines: earliest created first; stable tie-break by id."""
    ts = 0
    if created_at is not None:
        if isinstance(created_at, datetime):
            ts = int(created_at.timestamp())
        elif hasattr(created_at, "timestamp"):
            ts = int(created_at.timestamp())
        else:
            raw = str(created_at).strip().replace("Z", "+00:00")
            if raw:
                try:
                    ts = int(datetime.fromisoformat(raw[:26]).timestamp())
                except (TypeError, ValueError):
                    ts = 0
    try:
        rid = int(row_id or 0)
    except (TypeError, ValueError):
        rid = 0
    if ts <= 0 and rid <= 0:
        return (2_147_483_647, 0)
    if ts <= 0:
        return (rid, rid)
    return (ts, rid)


DPR_SHIFT_CODES = ("1", "2", "3", "G")

DPR_SHIFTS: Tuple[Dict[str, Any], ...] = (
    {"code": "1", "label": "1st Shift", "window": "6:00–14:00"},
    {"code": "2", "label": "2nd Shift", "window": "14:00–22:00"},
    {"code": "3", "label": "3rd Shift", "window": "22:00–06:00"},
    {"code": "G", "label": "General", "window": "09:00–17:30"},
)


def normalize_shift_code(raw: Any, *, required: bool = False) -> str:
    """Return a catalog shift code. Missing values become 1st unless required."""
    code = str(raw or "").strip().upper()
    if code in DPR_SHIFT_CODES:
        return code
    if not code and not required:
        return "1"
    raise ValueError("Invalid shift")


def shift_label(code: str) -> str:
    for item in DPR_SHIFTS:
        if item["code"] == code:
            return str(item["label"])
    return code


def current_shift_context(now: Optional[datetime] = None) -> Dict[str, str]:
    """Live shift and the review date that owns it.

    3rd shift after midnight still belongs to the previous calendar date
    (the shift start date). General (09:00–17:30) wins over 1st/2nd whenever
    those windows overlap.
    """
    moment = now or datetime.now()
    minutes = moment.hour * 60 + moment.minute
    gen_start = 9 * 60
    gen_end = 17 * 60 + 30

    if minutes < 6 * 60:
        owned = moment.date() - timedelta(days=1)
        code = "3"
    elif gen_start <= minutes < gen_end:
        # Overlaps 1st (–14:00) and 2nd (14:00–); Gen takes preference.
        owned = moment.date()
        code = "G"
    elif minutes < 14 * 60:
        # 06:00–09:00 — 1st only (before Gen starts)
        owned = moment.date()
        code = "1"
    elif minutes < 22 * 60:
        # 17:30–22:00 — 2nd only (after Gen ends)
        owned = moment.date()
        code = "2"
    else:
        owned = moment.date()
        code = "3"
    return {"reviewDate": owned.isoformat(), "shiftCode": code}


def ensure_dpr_shift_code() -> None:
    """Add shift_code and unique (date, machine, part, shift). Legacy rows → 1st."""
    row = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_review'
          AND COLUMN_NAME = 'shift_code'
        """
    )
    if not row or int(row.get("c") or 0) == 0:
        execute(
            "ALTER TABLE dpr_daily_review ADD COLUMN shift_code CHAR(1) NULL AFTER part_no"
        )
    execute(
        "UPDATE dpr_daily_review SET shift_code = '1' WHERE shift_code IS NULL OR shift_code = ''"
    )
    execute(
        "ALTER TABLE dpr_daily_review MODIFY shift_code CHAR(1) NOT NULL DEFAULT '1'"
    )

    stats = fetch_all(
        """
        SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_review'
        """
    )
    grouped: Dict[str, Dict[str, Any]] = {}
    for stat in stats:
        name = str(stat.get("INDEX_NAME") or "")
        bucket = grouped.setdefault(
            name, {"unique": int(stat.get("NON_UNIQUE") or 0) == 0, "cols": []}
        )
        bucket["cols"].append((int(stat.get("SEQ_IN_INDEX") or 0), str(stat.get("COLUMN_NAME") or "")))

    target = ["review_date", "machine_id", "part_no", "shift_code"]
    has_target = False
    for name, info in grouped.items():
        cols = [col for _, col in sorted(info["cols"], key=lambda pair: pair[0])]
        if info["unique"] and cols == target:
            has_target = True
        if name == "PRIMARY" or not info["unique"] or "shift_code" in cols:
            continue
        if {"review_date", "machine_id", "part_no"}.issubset(set(cols)):
            execute(f"ALTER TABLE dpr_daily_review DROP INDEX `{name}`")
    if not has_target:
        execute(
            "ALTER TABLE dpr_daily_review "
            "ADD UNIQUE KEY uq_dpr_date_machine_part_shift "
            "(review_date, machine_id, part_no, shift_code)"
        )


def ensure_dpr_row_unique_key() -> None:
    """Unique (date, machine, part, shift, ot_flag) — regular and OT lines may coexist."""
    execute(
        "UPDATE dpr_daily_review SET ot_flag = 'N' "
        "WHERE ot_flag IS NULL OR ot_flag = ''"
    )
    stats = fetch_all(
        """
        SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_review'
        """
    )
    grouped: Dict[str, Dict[str, Any]] = {}
    for stat in stats:
        name = str(stat.get("INDEX_NAME") or "")
        bucket = grouped.setdefault(
            name, {"unique": int(stat.get("NON_UNIQUE") or 0) == 0, "cols": []}
        )
        bucket["cols"].append((int(stat.get("SEQ_IN_INDEX") or 0), str(stat.get("COLUMN_NAME") or "")))

    target = ["review_date", "machine_id", "part_no", "shift_code", "ot_flag"]
    has_target = False
    for name, info in grouped.items():
        cols = [col for _, col in sorted(info["cols"], key=lambda pair: pair[0])]
        if info["unique"] and cols == target:
            has_target = True
        if name == "PRIMARY" or not info["unique"]:
            continue
        if cols == ["review_date", "machine_id", "part_no", "shift_code"]:
            execute(f"ALTER TABLE dpr_daily_review DROP INDEX `{name}`")
        elif cols == target and name != "uq_dpr_date_machine_part_shift_ot":
            execute(f"ALTER TABLE dpr_daily_review DROP INDEX `{name}`")
    if not has_target:
        execute(
            "ALTER TABLE dpr_daily_review "
            "ADD UNIQUE KEY uq_dpr_date_machine_part_shift_ot "
            "(review_date, machine_id, part_no, shift_code, ot_flag)"
        )


def ensure_dpr_snapshot_shift() -> None:
    """Add shift_code to dpr_daily_snapshot. Legacy day rows → Gen (G)."""
    row = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_snapshot'
          AND COLUMN_NAME = 'shift_code'
        """
    )
    if not row or int(row.get("c") or 0) == 0:
        execute(
            "ALTER TABLE dpr_daily_snapshot "
            "ADD COLUMN shift_code CHAR(1) NULL AFTER review_date"
        )
    execute(
        "UPDATE dpr_daily_snapshot "
        "SET shift_code = 'G' WHERE shift_code IS NULL OR shift_code = ''"
    )
    execute(
        "ALTER TABLE dpr_daily_snapshot "
        "MODIFY shift_code CHAR(1) NOT NULL DEFAULT 'G'"
    )

    stats = fetch_all(
        """
        SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
        FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_snapshot'
        """
    )
    grouped: Dict[str, Dict[str, Any]] = {}
    for stat in stats:
        name = str(stat.get("INDEX_NAME") or "")
        bucket = grouped.setdefault(
            name, {"unique": int(stat.get("NON_UNIQUE") or 0) == 0, "cols": []}
        )
        bucket["cols"].append(
            (int(stat.get("SEQ_IN_INDEX") or 0), str(stat.get("COLUMN_NAME") or ""))
        )

    target = ["review_date", "shift_code"]
    has_target = False
    for name, info in grouped.items():
        cols = [col for _, col in sorted(info["cols"], key=lambda pair: pair[0])]
        if info["unique"] and cols == target:
            has_target = True
        if name == "PRIMARY":
            # Primary on review_date alone must become composite or be replaced.
            if cols == ["review_date"]:
                execute(
                    "ALTER TABLE dpr_daily_snapshot "
                    "DROP PRIMARY KEY, "
                    "ADD PRIMARY KEY (review_date, shift_code)"
                )
                has_target = True
            continue
        if not info["unique"]:
            continue
        if cols == ["review_date"]:
            execute(f"ALTER TABLE dpr_daily_snapshot DROP INDEX `{name}`")
    if not has_target:
        execute(
            "ALTER TABLE dpr_daily_snapshot "
            "ADD UNIQUE KEY uq_dpr_snapshot_date_shift (review_date, shift_code)"
        )


def ensure_dpr_tool_no_column() -> None:
    """Add tool_no to dpr_daily_review so selected tool survives reload/save."""
    row = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_review'
          AND COLUMN_NAME = 'tool_no'
        """
    )
    if row and int(row.get("c") or 0) > 0:
        return
    execute(
        "ALTER TABLE dpr_daily_review ADD COLUMN tool_no VARCHAR(64) NULL AFTER part_no"
    )


def ensure_dpr_machine_status_lookup() -> None:
    """Ensure dpr_machine_status exists; rows are managed in DB / SQL, not seeded here."""
    execute(
        """
        CREATE TABLE IF NOT EXISTS dpr_machine_status (
          status_code INT NOT NULL,
          status_label VARCHAR(32) NOT NULL,
          is_active CHAR(1) NOT NULL DEFAULT 'Y',
          PRIMARY KEY (status_code)
        )
        """
    )


def get_dpr_machine_status_options(*, active_only: bool = True) -> List[Dict[str, Any]]:
    """Active (or all) machine status codes from DB for DPR picklists."""
    ensure_dpr_machine_status_lookup()
    sql = """
        SELECT status_code AS code, status_label AS label, is_active
        FROM dpr_machine_status
    """
    if active_only:
        sql += " WHERE UPPER(TRIM(is_active)) = 'Y'"
    sql += " ORDER BY status_code ASC, status_label ASC"
    rows = fetch_all(sql) or []
    out: List[Dict[str, Any]] = []
    for r in rows:
        raw_code = r.get("code")
        try:
            code_i = int(raw_code)
        except (TypeError, ValueError):
            continue
        label = str(r.get("label") or "").strip() or str(code_i)
        active_raw = str(r.get("is_active") or "").strip().upper()
        out.append(
            {
                "code": code_i,
                "label": label,
                "active": active_raw in ("Y", "1", "TRUE", "YES"),
            }
        )
    return out


def normalize_dpr_machine_status(raw: Any) -> Optional[str]:
    """Return canonical status_code (as string) from DB, or None when blank."""
    s = str(raw or "").strip()
    if not s:
        return None
    for opt in get_dpr_machine_status_options(active_only=True):
        code = str(opt.get("code") if opt.get("code") is not None else "")
        label = str(opt.get("label") or "")
        if s == code or s.lower() == label.lower():
            return code
    raise ValueError("Invalid machine status")


def _dpr_safe_machine_status(raw: Any) -> Optional[str]:
    """Display helper: prefer canonical active code; keep unknown/legacy as-is."""
    s = str(raw or "").strip()
    if not s:
        return None
    try:
        return normalize_dpr_machine_status(s)
    except ValueError:
        return s


def normalize_dpr_ot_flag(raw: Any) -> str:
    """Normalize overtime flag to Y/N."""
    if raw is True:
        return "Y"
    s = str(raw or "").strip().upper()
    if s in ("Y", "1", "TRUE", "YES", "ON"):
        return "Y"
    return "N"


def normalize_dpr_ot_time(raw: Any) -> Optional[str]:
    """Accept HH:MM or HH:MM:SS; return HH:MM:SS or None."""
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    parts = s.split(":")
    if len(parts) not in (2, 3):
        raise ValueError("Invalid overtime time")
    try:
        h = int(parts[0])
        m = int(parts[1])
        sec = int(parts[2]) if len(parts) == 3 else 0
    except (TypeError, ValueError) as e:
        raise ValueError("Invalid overtime time") from e
    if not (0 <= h <= 23 and 0 <= m <= 59 and 0 <= sec <= 59):
        raise ValueError("Invalid overtime time")
    return f"{h:02d}:{m:02d}:{sec:02d}"


def _dpr_format_ot_time(raw: Any) -> Optional[str]:
    """Serialize DB TIME / timedelta / string to HH:MM for the API."""
    if raw is None:
        return None
    if hasattr(raw, "total_seconds"):
        total = int(raw.total_seconds())
        if total < 0:
            total = 0
        h, rem = divmod(total, 3600)
        m, s = divmod(rem, 60)
        return f"{h:02d}:{m:02d}" if s == 0 else f"{h:02d}:{m:02d}:{s:02d}"
    if hasattr(raw, "hour") and hasattr(raw, "minute"):
        h = int(raw.hour)
        m = int(raw.minute)
        sec = int(getattr(raw, "second", 0) or 0)
        return f"{h:02d}:{m:02d}" if sec == 0 else f"{h:02d}:{m:02d}:{sec:02d}"
    s = str(raw).strip()
    if not s:
        return None
    # MySQL may return "HH:MM:SS"
    parts = s.split(":")
    if len(parts) >= 2:
        try:
            h = int(parts[0])
            m = int(parts[1])
            sec = int(float(parts[2])) if len(parts) > 2 else 0
            return f"{h:02d}:{m:02d}" if sec == 0 else f"{h:02d}:{m:02d}:{sec:02d}"
        except (TypeError, ValueError):
            return s[:5] if len(s) >= 5 else s
    return s


def ensure_dpr_machine_status_ot_columns() -> None:
    """Add machine_status / ot_flag / ot_from / ot_to to dpr_daily_review."""
    row = fetch_one(
        """
        SELECT COUNT(*) AS c
        FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'dpr_daily_review'
          AND COLUMN_NAME = 'machine_status'
        """
    )
    if row and int(row.get("c") or 0) > 0:
        return
    execute(
        """
        ALTER TABLE dpr_daily_review
          ADD COLUMN machine_status VARCHAR(32) NULL AFTER remarks,
          ADD COLUMN ot_flag CHAR(1) NOT NULL DEFAULT 'N' AFTER machine_status,
          ADD COLUMN ot_from TIME NULL AFTER ot_flag,
          ADD COLUMN ot_to TIME NULL AFTER ot_from
        """
    )


def _dpr_resolve_stored_tool_no(part_no: str, stored_tool_no: Optional[str]) -> Optional[str]:
    """Return stored tool if still active for part, else latest active default."""
    tools = _dpr_active_tools_for_part(part_no)
    stored = str(stored_tool_no or "").strip()
    if stored:
        for candidate in tools:
            if str(candidate).strip().lower() == stored.lower():
                return str(candidate).strip()
    if tools:
        return str(tools[0]).strip()
    tool = _dpr_tool_row_for_part(part_no)
    if tool and tool.get("tool_no"):
        return str(tool.get("tool_no")).strip() or None
    return None


def list_dpr_rows(review_date: str, shift_code: Optional[str] = None) -> List[Dict[str, Any]]:
    """Load DPR rows for a date; tool/strokes/RM derived from part + planned qty."""
    sql = """
        SELECT id, review_date, machine_id, op_id, part_no, shift_code, tool_no, planned_qty, produced_qty, remarks,
               machine_status, ot_flag, ot_from, ot_to,
               created_by, updated_by, created_at, updated_at
        FROM dpr_daily_review
        WHERE review_date = %s
    """
    params: List[Any] = [review_date]
    if shift_code:
        sql += " AND shift_code = %s"
        params.append(normalize_shift_code(shift_code, required=True))
    rows = fetch_all(sql, tuple(params))
    part_nos = [str(r["part_no"]) for r in rows]
    names = _dpr_part_name_map(part_nos)
    machines = {m["id"]: m["label"] for m in get_dpr_machine_options()}
    operators = {str(o["id"]): o["label"] for o in get_dpr_operator_options()}
    rm_issued_by_rmid = _dpr_rm_issued_map(review_date)
    strokes_by_tool = _dpr_strokes_consumed_by_tool()
    pm_due_by_tool = _dpr_pm_due_by_tool()
    rm_coverage_by_part = _dpr_rm_coverage_by_part_map()
    rm_allocated_by_part = _dpr_rm_allocated_by_part_map()
    enriched: List[Dict[str, Any]] = []
    for r in rows:
        pid = str(r.get("machine_id") or "")
        op_raw = r.get("op_id")
        op_id = None if op_raw is None else int(op_raw)
        op_key = str(op_id) if op_id is not None else ""
        pno = str(r.get("part_no") or "").strip()
        shift = normalize_shift_code(r.get("shift_code"))
        rd = r.get("review_date")
        if hasattr(rd, "isoformat"):
            review_date_str = rd.isoformat()
        else:
            review_date_str = str(rd) if rd is not None else ""
        pq = float(r["planned_qty"] or 0)
        stored_tool = str(r.get("tool_no") or "").strip() or None
        resolved_tool = _dpr_resolve_stored_tool_no(pno, stored_tool) if pno else None
        derived = _dpr_derived_fields(
            pno,
            pq,
            review_date=review_date,
            rm_issued_by_rmid=rm_issued_by_rmid,
            strokes_by_tool=strokes_by_tool,
            pm_due_by_tool=pm_due_by_tool,
            rm_coverage_by_part=rm_coverage_by_part,
            rm_allocated_by_part=rm_allocated_by_part,
            selected_tool_no=resolved_tool,
        )
        produced_raw = r.get("produced_qty")
        produced_val = None if produced_raw is None else float(produced_raw)
        pct = _dpr_produced_percent(pq, produced_val)
        created_raw = r.get("created_at")
        enriched.append(
            {
                "id": r["id"],
                "reviewDate": review_date_str,
                "machineId": pid,
                "machineLabel": machines.get(pid, pid),
                "operatorId": op_id,
                "operatorLabel": operators.get(op_key, "") if op_id is not None else "",
                "partNo": pno,
                "shiftCode": shift,
                "shiftLabel": shift_label(shift),
                "partName": names.get(pno, ""),
                "plannedQty": pq,
                "producedQty": produced_val,
                "producedPct": pct,
                "rmIssued": derived.get("rmIssued"),
                "rmAvailable": derived.get("rmAvailable"),
                "rmCode": derived.get("rmCode"),
                "rmCoverageNos": derived.get("rmCoverageNos"),
                "rmAllocated": derived.get("rmAllocated"),
                "toolNo": derived.get("toolNo"),
                "tools": derived.get("tools") or [],
                "strokesConsumed": derived.get("strokesConsumed"),
                "pmDue": derived.get("pmDue"),
                "remarks": r.get("remarks") or "",
                "machineStatus": _dpr_safe_machine_status(r.get("machine_status")),
                "otFlag": normalize_dpr_ot_flag(r.get("ot_flag")),
                "otFrom": _dpr_format_ot_time(r.get("ot_from")),
                "otTo": _dpr_format_ot_time(r.get("ot_to")),
                "createdAt": _dpr_iso_datetime(created_raw),
            }
        )
    enriched.sort(
        key=lambda r: (
            str(r.get("machineLabel") or "").strip().lower(),
            str(r.get("machineId") or "").strip().lower(),
            str(r.get("shiftCode") or ""),
            _dpr_row_created_sort_key(r.get("createdAt"), r.get("id")),
        )
    )
    return enriched


def get_machine_dpr_payload(
    qr_token: str,
    review_date: str,
    shift_code: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Shop-floor Machine DPR JSON: rows for one machine on a date (from QR token)."""
    row = fetch_dpr_machine_by_qr_token(qr_token)
    if not row:
        return None
    mid = str(row.get("machine_id") or "").strip()
    machines = {m["id"]: m["label"] for m in get_dpr_machine_options()}
    label = machines.get(mid, mid)
    all_rows = list_dpr_rows(review_date)
    machine_rows = [r for r in all_rows if str(r.get("machineId") or "").strip() == mid]
    day_planned = sum(float(r.get("plannedQty") or 0) for r in machine_rows)
    day_produced = sum(
        0.0 if r.get("producedQty") is None else float(r.get("producedQty") or 0)
        for r in machine_rows
    )
    active_shift = normalize_shift_code(shift_code, required=True) if shift_code else ""
    if active_shift:
        machine_rows = [r for r in machine_rows if str(r.get("shiftCode") or "") == active_shift]
    machine_rows.sort(
        key=lambda r: _dpr_row_created_sort_key(r.get("createdAt"), r.get("id"))
    )
    latest_date = ""
    latest_date = ""
    if not machine_rows:
        latest = fetch_one(
            """
            SELECT MAX(review_date) AS review_date
            FROM dpr_daily_review
            WHERE machine_id = %s AND TRIM(COALESCE(part_no, '')) <> ''
            """,
            (mid,),
        )
        raw_latest = latest.get("review_date") if latest else None
        if hasattr(raw_latest, "isoformat"):
            latest_date = raw_latest.isoformat()[:10]
        elif raw_latest:
            latest_date = str(raw_latest)[:10]
    out_rows: List[Dict[str, Any]] = []
    for r in machine_rows:
        out_rows.append(
            {
                "id": r["id"],
                "partName": r.get("partName") or "",
                "partNo": r.get("partNo") or "",
                "shiftCode": r.get("shiftCode") or "1",
                "shiftLabel": r.get("shiftLabel") or "",
                "operatorId": r.get("operatorId"),
                "operatorLabel": r.get("operatorLabel") or "",
                "plannedQty": r.get("plannedQty"),
                "producedQty": r.get("producedQty"),
                "rmCode": r.get("rmCode"),
                "rmIssued": r.get("rmIssued"),
                "rmAvailable": r.get("rmAvailable"),
                "toolNo": r.get("toolNo"),
                "tools": r.get("tools") or [],
                "remarks": r.get("remarks") or "",
                "otFlag": r.get("otFlag") or "N",
                "otFrom": r.get("otFrom"),
                "otTo": r.get("otTo"),
            }
        )
    live = current_shift_context()
    return {
        "date": review_date,
        "machineId": mid,
        "machineLabel": label,
        "latestDate": latest_date,
        "shift": active_shift,
        "shifts": list(DPR_SHIFTS),
        "currentShift": live["shiftCode"],
        "currentReviewDate": live["reviewDate"],
        "dayPlanned": day_planned,
        "dayProduced": day_produced,
        "machines": list_dpr_machine_pages(),
        "rows": out_rows,
    }


def overwrite_dpr_ot_windows(
    row_ids: List[int],
    machine_id: str,
    ot_from: Any,
    ot_to: Any,
    updated_by: Optional[str],
) -> None:
    """Replace OT from/to on existing overtime DPR rows for this machine."""
    ot_from_val = normalize_dpr_ot_time(ot_from)
    ot_to_val = normalize_dpr_ot_time(ot_to)
    if not ot_from_val or not ot_to_val:
        raise ValueError("OT From and OT To are required")
    if ot_from_val >= ot_to_val:
        raise ValueError("OT From must be earlier than OT To")
    ids: List[int] = []
    for raw in row_ids or []:
        try:
            rid = int(raw)
        except (TypeError, ValueError) as exc:
            raise ValueError("Invalid DPR row") from exc
        if rid <= 0 or rid in ids:
            continue
        ids.append(rid)
    if not ids:
        raise ValueError("This overtime line is not saved on the DPR yet")
    mid = str(machine_id or "").strip()
    for rid in ids:
        existing = fetch_one(
            """
            SELECT id, machine_id, ot_flag
            FROM dpr_daily_review
            WHERE id = %s
            """,
            (rid,),
        )
        if not existing or str(existing.get("machine_id") or "").strip() != mid:
            raise ValueError("DPR line not found for this machine")
        if normalize_dpr_ot_flag(existing.get("ot_flag")) != "Y":
            raise ValueError("This line is not overtime")
    for rid in ids:
        execute(
            """
            UPDATE dpr_daily_review
            SET ot_from = %s,
                ot_to = %s,
                updated_by = COALESCE(%s, updated_by)
            WHERE id = %s
            """,
            (ot_from_val, ot_to_val, updated_by, rid),
        )


def _dpr_apply_status_ot(
    row_id: int,
    *,
    machine_status: Optional[str],
    ot_flag: str,
    ot_from: Optional[str],
    ot_to: Optional[str],
    updated_by: Optional[str],
) -> None:
    execute(
        """
        UPDATE dpr_daily_review
        SET machine_status = %s,
            ot_flag = %s,
            ot_from = %s,
            ot_to = %s,
            updated_by = COALESCE(%s, updated_by)
        WHERE id = %s
        """,
        (machine_status, ot_flag, ot_from, ot_to, updated_by, row_id),
    )


def upsert_dpr_row(
    review_date: str,
    machine_id: str,
    part_no: str,
    planned_qty: float,
    produced_qty: Optional[float],
    remarks: Optional[str],
    updated_by: Optional[str],
    row_id: Optional[int] = None,
    op_id: Optional[int] = None,
    tool_no: Optional[str] = None,
    update_tool_no: bool = False,
    shift_code: Optional[str] = None,
    machine_status: Optional[str] = None,
    ot_flag: Optional[str] = None,
    ot_from: Optional[str] = None,
    ot_to: Optional[str] = None,
    update_status_ot: bool = False,
) -> int:
    """Insert or update a DPR row. Returns row id."""
    machine_id = str(machine_id or "").strip()
    part_no = str(part_no or "").strip()
    shift = normalize_shift_code(shift_code, required=shift_code not in (None, ""))
    if not machine_id or not part_no:
        raise ValueError("machine_id and part_no are required")
    tool_no_val: Optional[str] = None
    if update_tool_no:
        tool_no_val = str(tool_no or "").strip() or None
        if tool_no_val:
            active_tools = _dpr_active_tools_for_part(part_no)
            tool_key = tool_no_val.lower()
            if not any(str(t).strip().lower() == tool_key for t in active_tools):
                raise ValueError("Selected tool is not active for this part")
    status_val: Optional[str] = None
    ot_flag_val = "N"
    ot_from_val: Optional[str] = None
    ot_to_val: Optional[str] = None
    if update_status_ot:
        status_val = normalize_dpr_machine_status(machine_status)
        ot_flag_val = normalize_dpr_ot_flag(ot_flag)
        if ot_flag_val == "Y":
            ot_from_val = normalize_dpr_ot_time(ot_from)
            ot_to_val = normalize_dpr_ot_time(ot_to)
            if not ot_from_val or not ot_to_val:
                raise ValueError("OT From and OT To are required when OT is selected")
            if ot_from_val >= ot_to_val:
                raise ValueError("OT From must be earlier than OT To")
        else:
            ot_from_val = None
            ot_to_val = None
    elif row_id:
        existing_ot = fetch_one(
            "SELECT ot_flag FROM dpr_daily_review WHERE id = %s",
            (row_id,),
        )
        if existing_ot:
            ot_flag_val = normalize_dpr_ot_flag(existing_ot.get("ot_flag"))

    if row_id:
        clash = fetch_one(
            """
            SELECT id FROM dpr_daily_review
            WHERE review_date = %s AND machine_id = %s AND part_no = %s AND shift_code = %s
              AND ot_flag = %s
              AND id <> %s
            LIMIT 1
            """,
            (review_date, machine_id, part_no, shift, ot_flag_val, row_id),
        )
        if clash:
            # Shift move landed on an orphan duplicate — keep the existing shift row, drop ours.
            keep_id = int(clash["id"])
            if update_tool_no:
                execute(
                    """
                    UPDATE dpr_daily_review
                    SET op_id = %s, tool_no = %s, planned_qty = %s, produced_qty = %s,
                        remarks = %s, updated_by = %s
                    WHERE id = %s
                    """,
                    (
                        op_id,
                        tool_no_val,
                        planned_qty,
                        produced_qty,
                        remarks or "",
                        updated_by,
                        keep_id,
                    ),
                )
            else:
                execute(
                    """
                    UPDATE dpr_daily_review
                    SET op_id = %s, planned_qty = %s, produced_qty = %s,
                        remarks = %s, updated_by = %s
                    WHERE id = %s
                    """,
                    (op_id, planned_qty, produced_qty, remarks or "", updated_by, keep_id),
                )
            execute("DELETE FROM dpr_daily_review WHERE id = %s", (row_id,))
            if update_status_ot:
                _dpr_apply_status_ot(
                    keep_id,
                    machine_status=status_val,
                    ot_flag=ot_flag_val,
                    ot_from=ot_from_val,
                    ot_to=ot_to_val,
                    updated_by=updated_by,
                )
            return keep_id

        if update_tool_no:
            sql = """
                UPDATE dpr_daily_review
                SET review_date = %s, machine_id = %s, op_id = %s, part_no = %s, shift_code = %s, tool_no = %s,
                    planned_qty = %s, produced_qty = %s, remarks = %s, updated_by = %s
                WHERE id = %s
            """
            execute(
                sql,
                (
                    review_date,
                    machine_id,
                    op_id,
                    part_no,
                    shift,
                    tool_no_val,
                    planned_qty,
                    produced_qty,
                    remarks or "",
                    updated_by,
                    row_id,
                ),
            )
        else:
            sql = """
                UPDATE dpr_daily_review
                SET review_date = %s, machine_id = %s, op_id = %s, part_no = %s, shift_code = %s,
                    planned_qty = %s, produced_qty = %s, remarks = %s, updated_by = %s
                WHERE id = %s
            """
            execute(
                sql,
                (
                    review_date,
                    machine_id,
                    op_id,
                    part_no,
                    shift,
                    planned_qty,
                    produced_qty,
                    remarks or "",
                    updated_by,
                    row_id,
                ),
            )
        one = fetch_one("SELECT id FROM dpr_daily_review WHERE id = %s", (row_id,))
        if one:
            final_id = int(row_id)
            if update_status_ot:
                _dpr_apply_status_ot(
                    final_id,
                    machine_status=status_val,
                    ot_flag=ot_flag_val,
                    ot_from=ot_from_val,
                    ot_to=ot_to_val,
                    updated_by=updated_by,
                )
            return final_id
        # Stale id after a shift switch — fall through to insert / upsert by unique key.

    sql = """
        INSERT INTO dpr_daily_review
            (review_date, machine_id, op_id, part_no, shift_code, ot_flag, tool_no,
             planned_qty, produced_qty, remarks, created_by, updated_by)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            op_id = VALUES(op_id),
            tool_no = COALESCE(VALUES(tool_no), tool_no),
            planned_qty = VALUES(planned_qty),
            produced_qty = VALUES(produced_qty),
            remarks = VALUES(remarks),
            updated_by = VALUES(updated_by)
    """
    execute(
        sql,
        (
            review_date,
            machine_id,
            op_id,
            part_no,
            shift,
            ot_flag_val,
            tool_no_val if update_tool_no else None,
            planned_qty,
            produced_qty,
            remarks or "",
            updated_by,
            updated_by,
        ),
    )
    found = fetch_one(
        """
        SELECT id FROM dpr_daily_review
        WHERE review_date = %s AND machine_id = %s AND part_no = %s AND shift_code = %s
          AND ot_flag = %s
        LIMIT 1
        """,
        (review_date, machine_id, part_no, shift, ot_flag_val),
    )
    if not found:
        raise RuntimeError("Failed to resolve row id after save")
    final_id = int(found["id"])
    if update_status_ot:
        _dpr_apply_status_ot(
            final_id,
            machine_status=status_val,
            ot_flag=ot_flag_val,
            ot_from=ot_from_val,
            ot_to=ot_to_val,
            updated_by=updated_by,
        )
    return final_id


def delete_dpr_row(row_id: int) -> bool:
    """Delete a DPR row by id. Returns True if a row was removed."""
    sql = "DELETE FROM dpr_daily_review WHERE id = %s"
    n = execute(sql, (row_id,))
    return n > 0


def get_dpr_summary(review_date: str) -> Dict[str, Any]:
    """Aggregates for the selected day and its calendar month."""
    from datetime import date
    from calendar import monthrange

    d = str(review_date or "").strip()
    if not d:
        raise ValueError("review_date is required")
    dt = date.fromisoformat(d)
    y, m = dt.year, dt.month
    last_mday = monthrange(y, m)[1]
    month_start = f"{y:04d}-{m:02d}-01"
    month_end = f"{y:04d}-{m:02d}-{last_mday:02d}"

    sql_day = """
        SELECT
            COALESCE(SUM(planned_qty), 0) AS planned,
            COALESCE(SUM(IFNULL(produced_qty, 0)), 0) AS produced
        FROM dpr_daily_review
        WHERE review_date = %s
    """
    sql_last_day = """
        SELECT
            COALESCE(SUM(planned_qty), 0) AS planned,
            COALESCE(SUM(IFNULL(produced_qty, 0)), 0) AS produced
        FROM dpr_daily_review
        WHERE review_date = (
            SELECT MAX(review_date) FROM dpr_daily_review WHERE review_date < %s
        )
    """
    sql_planned_machines = """
        SELECT COUNT(DISTINCT machine_id) AS planned_machines
        FROM dpr_daily_review
        WHERE review_date = %s
          AND COALESCE(planned_qty, 0) > 0
    """
    sql_by_shift = """
        SELECT
            shift_code,
            COALESCE(SUM(planned_qty), 0) AS planned,
            COALESCE(SUM(IFNULL(produced_qty, 0)), 0) AS produced,
            COUNT(*) AS line_count,
            COUNT(DISTINCT CASE WHEN COALESCE(planned_qty, 0) > 0 THEN machine_id END) AS machines
        FROM dpr_daily_review
        WHERE review_date = %s
        GROUP BY shift_code
    """

    day_row = fetch_one(sql_day, (d,))
    last_day_row = fetch_one(sql_last_day, (d,))
    planned_machines_row = fetch_one(sql_planned_machines, (d,))
    shift_rows = fetch_all(sql_by_shift, (d,))

    def pack(row):
        if not row:
            return {"planned": 0.0, "produced": 0.0, "variance": 0.0}
        pl = float(row.get("planned") or 0)
        pr = float(row.get("produced") or 0)
        return {"planned": pl, "produced": pr, "variance": round(pr - pl, 4)}

    daily = pack(day_row)

    monthly_planned = 0.0
    monthly_produced = 0.0
    monthly_balance = 0.0
    monthly_pct: Optional[float] = None
    monthly_actual_produced = 0.0
    monthly_excess_production = 0.0
    production_kpi: Dict[str, Any] = {
        "planned": 0.0,
        "openingStock": 0.0,
        "balance": 0.0,
        "produced": 0.0,
        "pct": None,
    }
    try:
        # Fast path: inventory_report_rows + month production aggregates.
        # Avoid get_production_kpi → build_dispatch_calendar_payload (~5s cold).
        production_kpi = get_fast_production_month_kpi(m, y)
        monthly_planned = float(production_kpi.get("planned") or 0)
        monthly_produced = float(production_kpi.get("produced") or 0)
        monthly_balance = float(production_kpi.get("balance") or 0)
        # Same formula as Overview Quantity Progress (mon-qty-pct):
        # (planned - balance_production_qty) / planned * 100
        if production_kpi.get("validActual") is not None:
            monthly_actual_produced = round(float(production_kpi.get("validActual") or 0), 4)
        else:
            monthly_actual_produced = round(monthly_planned - monthly_balance, 4)
        if production_kpi.get("excess") is not None:
            monthly_excess_production = round(float(production_kpi.get("excess") or 0), 4)
        else:
            monthly_excess_production = round(monthly_produced - monthly_actual_produced, 4)
        monthly_pct = (
            round((100.0 * monthly_actual_produced / monthly_planned), 2)
            if monthly_planned > 0
            else None
        )
    except Exception:
        pass

    monthly = {
        "planned": monthly_planned,
        "produced": monthly_produced,
        "variance": round(monthly_produced - monthly_planned, 4),
        "actualProduced": monthly_actual_produced,
        "excessProduction": monthly_excess_production,
    }

    daily_pct = round((100.0 * daily["produced"] / daily["planned"]), 2) if daily["planned"] > 0 else None
    total_machines = len(get_dpr_machine_options())
    planned_machines = int((planned_machines_row or {}).get("planned_machines") or 0)
    last_day_planned = float((last_day_row or {}).get("planned") or 0)
    last_day_produced = float((last_day_row or {}).get("produced") or 0)
    last_day_achievement_pct = (
        round((100.0 * last_day_produced / last_day_planned), 2) if last_day_planned > 0 else None
    )

    snapshots_by_shift = _empty_snapshots_by_shift()
    try:
        snap_rows = fetch_all(
            """
            SELECT shift_code, operator_planned, operator_actual, bottleneck_pending
            FROM dpr_daily_snapshot
            WHERE review_date = %s
            """,
            (d,),
        )
        for snap in snap_rows or []:
            code = normalize_shift_code(snap.get("shift_code"))
            snapshots_by_shift[code] = {
                "operatorPlanned": snap.get("operator_planned"),
                "operatorActual": snap.get("operator_actual"),
                "bottleneckPending": (snap.get("bottleneck_pending") or "") or "",
            }
    except Exception:
        # Pre-migration: fall back to a single day row as Gen.
        snap_row = fetch_one(
            """
            SELECT operator_planned, operator_actual, bottleneck_pending
            FROM dpr_daily_snapshot
            WHERE review_date = %s
            LIMIT 1
            """,
            (d,),
        ) or {}
        if snap_row:
            snapshots_by_shift["G"] = {
                "operatorPlanned": snap_row.get("operator_planned"),
                "operatorActual": snap_row.get("operator_actual"),
                "bottleneckPending": (snap_row.get("bottleneck_pending") or "") or "",
            }

    gen_snap = snapshots_by_shift.get("G") or _empty_snapshot_entry()
    tool_breakdowns_by_shift = _tool_breakdowns_by_shift(d)
    active_tool_breakdowns = sum(tool_breakdowns_by_shift.values())

    return {
        "date": d,
        "monthStart": month_start,
        "monthEnd": month_end,
        "dailyPlanned": daily["planned"],
        "dailyProduced": daily["produced"],
        "dailyVariance": daily["variance"],
        "monthlyPlanned": monthly["planned"],
        "monthlyProduced": monthly["produced"],
        "monthlyVariance": monthly["variance"],
        "monthlyActualProduced": monthly["actualProduced"],
        "monthlyExcessProduction": monthly["excessProduction"],
        "dailyProducedPct": daily_pct,
        "monthlyProducedPct": monthly_pct,
        "totalMachines": total_machines,
        "plannedMachines": planned_machines,
        "lastDayPlanned": last_day_planned,
        "lastDayProduced": last_day_produced,
        "lastDayAchievementPct": last_day_achievement_pct,
        "operatorPlanned": gen_snap.get("operatorPlanned"),
        "operatorActual": gen_snap.get("operatorActual"),
        "bottleneckPending": gen_snap.get("bottleneckPending") or "",
        "snapshotsByShift": snapshots_by_shift,
        "activeToolBreakdowns": active_tool_breakdowns,
        "toolBreakdownsByShift": tool_breakdowns_by_shift,
        "byShift": _dpr_by_shift(shift_rows),
        "shifts": list(DPR_SHIFTS),
        "currentShift": current_shift_context()["shiftCode"],
        "currentReviewDate": current_shift_context()["reviewDate"],
    }


def _dpr_by_shift(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    packed: Dict[str, Dict[str, Any]] = {
        code: {"planned": 0.0, "produced": 0.0, "lines": 0, "machines": 0}
        for code in DPR_SHIFT_CODES
    }
    for row in rows or []:
        code = normalize_shift_code(row.get("shift_code"))
        packed[code] = {
            "planned": float(row.get("planned") or 0),
            "produced": float(row.get("produced") or 0),
            "lines": int(row.get("line_count") if row.get("line_count") is not None else (row.get("lines") or 0)),
            "machines": int(row.get("machines") or 0),
        }
    return packed


def _empty_snapshot_entry() -> Dict[str, Any]:
    return {
        "operatorPlanned": None,
        "operatorActual": None,
        "bottleneckPending": "",
    }


def _empty_snapshots_by_shift() -> Dict[str, Dict[str, Any]]:
    return {code: _empty_snapshot_entry() for code in DPR_SHIFT_CODES}


def _tool_breakdowns_by_shift(review_date: str) -> Dict[str, int]:
    """Open tool downs for the day, bucketed by linked DPR shift (else downtime time)."""
    packed = {code: 0 for code in DPR_SHIFT_CODES}
    try:
        rows = fetch_all(
            """
            SELECT
                t.downtime_at,
                d.shift_code AS dpr_shift
            FROM tool_breakdowns t
            LEFT JOIN dpr_daily_review d ON d.id = t.dpr_row_id
            WHERE DATE(t.downtime_at) = %s
              AND t.completed_at IS NULL
            """,
            (review_date,),
        )
    except Exception:
        return packed

    for row in rows or []:
        raw_dpr = str(row.get("dpr_shift") or "").strip().upper()
        if raw_dpr in DPR_SHIFT_CODES:
            code = raw_dpr
        else:
            dt = row.get("downtime_at")
            if isinstance(dt, datetime):
                code = current_shift_context(dt)["shiftCode"]
            else:
                code = "G"
        packed[code] = packed.get(code, 0) + 1
    return packed


# ═══════════════════════════════════════════════════════════════════════
# DPR Version Tracking & Snapshot (ported from Original Dashboard)
# ═══════════════════════════════════════════════════════════════════════

def get_dpr_version(review_date: str) -> str:
    """Lightweight version token for a DPR date, used for polling-based realtime.

    Combines:
    - max(updated_at/created_at) from dpr_daily_review for that date
    - row count
    - per-shift snapshot values (operators + bottlenecks)
    """
    import hashlib

    d = str(review_date or "").strip()
    if not d:
        raise ValueError("review_date is required")

    row_meta = fetch_one(
        """
        SELECT
            COALESCE(UNIX_TIMESTAMP(MAX(COALESCE(updated_at, created_at))), 0) AS row_ts,
            COUNT(*) AS row_count
        FROM dpr_daily_review
        WHERE review_date = %s
        """,
        (d,),
    ) or {}
    row_ts = int(row_meta.get("row_ts") or 0)
    row_count = int(row_meta.get("row_count") or 0)

    snap_parts: List[str] = []
    try:
        snap_rows = fetch_all(
            """
            SELECT shift_code, operator_planned, operator_actual, bottleneck_pending
            FROM dpr_daily_snapshot
            WHERE review_date = %s
            ORDER BY shift_code
            """,
            (d,),
        )
        for snap in snap_rows or []:
            code = normalize_shift_code(snap.get("shift_code"))
            op_planned = snap.get("operator_planned")
            op_actual = snap.get("operator_actual")
            bottleneck = str(snap.get("bottleneck_pending") or "")
            bottleneck_hash = hashlib.md5(bottleneck.encode("utf-8")).hexdigest()[:8]
            snap_parts.extend(
                [
                    code,
                    "op",
                    "n" if op_planned is None else str(op_planned),
                    "oa",
                    "n" if op_actual is None else str(op_actual),
                    "b",
                    bottleneck_hash,
                ]
            )
    except Exception:
        snap_row = fetch_one(
            """
            SELECT operator_planned, operator_actual, bottleneck_pending
            FROM dpr_daily_snapshot
            WHERE review_date = %s
            LIMIT 1
            """,
            (d,),
        ) or {}
        op_planned = snap_row.get("operator_planned")
        op_actual = snap_row.get("operator_actual")
        bottleneck = str(snap_row.get("bottleneck_pending") or "")
        bottleneck_hash = hashlib.md5(bottleneck.encode("utf-8")).hexdigest()[:8]
        snap_parts = [
            "G",
            "op",
            "n" if op_planned is None else str(op_planned),
            "oa",
            "n" if op_actual is None else str(op_actual),
            "b",
            bottleneck_hash,
        ]

    tool_breakdowns_by_shift = _tool_breakdowns_by_shift(d)
    active_tool_breakdowns = sum(tool_breakdowns_by_shift.values())
    tb_parts = [f"{c}:{tool_breakdowns_by_shift.get(c, 0)}" for c in DPR_SHIFT_CODES]

    parts = [
        str(row_ts),
        str(row_count),
        *snap_parts,
        "tb",
        str(active_tool_breakdowns),
        *tb_parts,
    ]
    return "|".join(parts)


def upsert_dpr_snapshot(
    review_date: str,
    operator_planned: Optional[int],
    operator_actual: Optional[int],
    bottleneck_pending: Optional[str],
    updated_by: Optional[str],
    shift_code: str = "G",
) -> None:
    """Insert/update per-shift DPR board values (operator planned/actual, bottleneck)."""
    code = normalize_shift_code(shift_code, required=True)

    def _as_int(value: Optional[Any]) -> Optional[int]:
        if value is None or value == "":
            return None
        return int(round(float(value)))

    execute(
        """
        INSERT INTO dpr_daily_snapshot
            (review_date, shift_code, operator_planned, operator_actual,
             bottleneck_pending, updated_by)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON DUPLICATE KEY UPDATE
            operator_planned = VALUES(operator_planned),
            operator_actual = VALUES(operator_actual),
            bottleneck_pending = VALUES(bottleneck_pending),
            updated_by = VALUES(updated_by)
        """,
        (
            review_date,
            code,
            _as_int(operator_planned),
            _as_int(operator_actual),
            (bottleneck_pending or "").strip(),
            updated_by,
        ),
    )

