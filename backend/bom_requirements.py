"""BOM leaf explosion and multi-BOM child-part rollup for RM Calculator."""

from __future__ import annotations

import io
from collections import defaultdict
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from flask import Response
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from .db import fetch_all, fetch_one

_FILL_HEADER = PatternFill(start_color="E2E8F0", end_color="E2E8F0", fill_type="solid")
_FONT_HEADER = Font(bold=True, size=12, color="0E2039")
_FONT_DEFAULT = Font(color="0E2039")
_FONT_TOTAL = Font(bold=True, size=12, color="0E2039")
_EXCEL_QTY_FORMAT = "#,##0.####"
_EXCEL_KG_FORMAT = "#,##0.0000"


def fetch_bom_line_items(bom_id: str) -> List[Dict[str, Any]]:
    bid = str(bom_id or "").strip()
    if not bid:
        return []
    return fetch_all(
        """
        SELECT
            ITEM_ID,
            PARENT_ITEM_ID,
            TRIM(PART_NO) AS PART_NO,
            TRIM(PART_NAME) AS PART_NAME,
            qty,
            TRIM(CATEGORY_CODE) AS CATEGORY_CODE
        FROM bom_lin_item
        WHERE bom_id = %s
        ORDER BY ITEM_ID
        """,
        (bid,),
    )


def _parent_key(parent_item_id: Any) -> Optional[int]:
    if parent_item_id is None:
        return None
    try:
        pid = int(parent_item_id)
    except (TypeError, ValueError):
        return None
    return None if pid == 0 else pid


def explode_bom_per_unit(bom_id: str) -> List[Dict[str, Any]]:
    """Full leaf explosion: SA headers are not counted; children use parent_mult × qty."""
    rows = fetch_bom_line_items(bom_id)
    if not rows:
        return []

    by_id: Dict[int, Dict[str, Any]] = {}
    children: Dict[Optional[int], List[Dict[str, Any]]] = defaultdict(list)

    for r in rows:
        item_id = r.get("ITEM_ID")
        if item_id is None:
            continue
        try:
            iid = int(item_id)
        except (TypeError, ValueError):
            continue
        by_id[iid] = r
        children[_parent_key(r.get("PARENT_ITEM_ID"))].append(r)

    leaf_qty: Dict[str, float] = defaultdict(float)
    leaf_name: Dict[str, str] = {}

    def walk(node: Dict[str, Any], parent_mult: float) -> None:
        try:
            node_qty = float(node.get("qty") or 0)
        except (TypeError, ValueError):
            node_qty = 0.0
        mult = parent_mult * node_qty
        try:
            iid = int(node["ITEM_ID"])
        except (TypeError, ValueError, KeyError):
            return
        kids = children.get(iid) or []
        if kids:
            for child in kids:
                walk(child, mult)
            return
        part_no = str(node.get("PART_NO") or "").strip()
        if not part_no:
            return
        leaf_qty[part_no] += mult
        name = str(node.get("PART_NAME") or "").strip()
        if name and part_no not in leaf_name:
            leaf_name[part_no] = name

    for root in children.get(None) or []:
        walk(root, 1.0)

    # Orphan nodes whose parent id is missing from this BOM still explode as roots
    known_ids = set(by_id.keys())
    for r in rows:
        parent = _parent_key(r.get("PARENT_ITEM_ID"))
        if parent is not None and parent not in known_ids:
            walk(r, 1.0)

    return [
        {
            "partNo": pn,
            "partName": leaf_name.get(pn, ""),
            "qtyPerUnit": float(qty),
        }
        for pn, qty in sorted(leaf_qty.items(), key=lambda x: x[0])
        if qty != 0
    ]


def fetch_latest_bom(bom_id: str) -> Optional[Dict[str, Any]]:
    bid = str(bom_id or "").strip()
    if not bid:
        return None
    row = fetch_one(
        """
        SELECT
            b.bom_id,
            b.bom_no,
            b.product_name,
            b.cust_id,
            COALESCE(c.CU_Name, '') AS customer_name
        FROM bom b
        LEFT JOIN customer c ON c.CU_Id = b.cust_id
        WHERE b.bom_id = %s AND b.is_latest_version = 'Y'
        LIMIT 1
        """,
        (bid,),
    )
    if not row:
        return None
    return {
        "bomId": str(row["bom_id"]),
        "bomNo": row.get("bom_no") or "",
        "productName": row.get("product_name") or "",
        "custId": int(row["cust_id"]) if row.get("cust_id") is not None else None,
        "customerName": row.get("customer_name") or "",
    }


def parse_rollup_lines(raw_lines: Any) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    """Validate request lines. Returns (normalized_lines, error_message)."""
    if not isinstance(raw_lines, list) or not raw_lines:
        return [], "lines must be a non-empty array"
    normalized: List[Dict[str, Any]] = []
    for idx, item in enumerate(raw_lines):
        if not isinstance(item, dict):
            return [], f"lines[{idx}] must be an object"
        bom_id = str(item.get("bomId") or "").strip()
        if not bom_id:
            return [], f"lines[{idx}].bomId is required"
        qty_raw = item.get("quantity")
        if qty_raw in (None, ""):
            return [], f"lines[{idx}].quantity is required"
        try:
            quantity = float(qty_raw)
        except (TypeError, ValueError):
            return [], f"lines[{idx}].quantity is invalid"
        if quantity < 0:
            return [], f"lines[{idx}].quantity cannot be negative"
        if quantity == 0:
            continue
        normalized.append({"bomId": bom_id, "quantity": quantity})
    if not normalized:
        return [], "at least one line must have quantity > 0"
    return normalized, None


def rollup_bom_quantities(
    entries: List[Dict[str, Any]],
    part_conval_lookup: Callable[[str], Optional[Dict[str, Any]]],
) -> Dict[str, Any]:
    """
    Explode each BOM × quantity, aggregate leaf parts, enrich with RM conval.

    part_conval_lookup(part_no) should return a row with rmConvalGrams (or None).
    """
    bom_inputs: List[Dict[str, Any]] = []
    part_totals: Dict[str, float] = defaultdict(float)
    part_names: Dict[str, str] = {}
    contributors: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    seen_boms: Set[str] = set()

    for entry in entries:
        bom_id = str(entry.get("bomId") or "").strip()
        quantity = float(entry.get("quantity") or 0)
        if not bom_id or quantity <= 0:
            continue
        if bom_id in seen_boms:
            # Merge duplicate bomId entries by summing qty earlier would be nicer;
            # here we allow multiple entries and sum contribution per leaf.
            pass
        seen_boms.add(bom_id)

        meta = fetch_latest_bom(bom_id)
        if not meta:
            raise LookupError(f"BOM not found or not latest version: {bom_id}")

        leaves = explode_bom_per_unit(bom_id)
        bom_inputs.append(
            {
                **meta,
                "quantity": quantity,
                "leafCount": len(leaves),
            }
        )
        for leaf in leaves:
            pn = leaf["partNo"]
            leaf_total = float(leaf["qtyPerUnit"]) * quantity
            part_totals[pn] += leaf_total
            if leaf.get("partName") and pn not in part_names:
                part_names[pn] = leaf["partName"]
            contributors[pn].append(
                {
                    "bomId": meta["bomId"],
                    "bomNo": meta["bomNo"],
                    "quantity": leaf_total,
                }
            )

    conval_cache: Dict[str, Optional[Dict[str, Any]]] = {}

    def cached_conval(part_no: str) -> Optional[Dict[str, Any]]:
        if part_no not in conval_cache:
            conval_cache[part_no] = part_conval_lookup(part_no)
        return conval_cache[part_no]

    parts: List[Dict[str, Any]] = []
    parts_missing: List[str] = []
    grand_total_rm = 0.0

    for pn in sorted(part_totals.keys()):
        total_qty = float(part_totals[pn])
        row = cached_conval(pn)
        rm_conval_kg: Optional[float] = None
        total_rm_kg: Optional[float] = None
        rm_code = None
        if row:
            conval_g = float(row.get("rmConvalGrams") or 0)
            rm_conval_kg = round(conval_g / 1000, 10)
            total_rm_kg = round(total_qty * rm_conval_kg, 10)
            grand_total_rm += total_rm_kg
            rm_code = row.get("rmCode")
            if row.get("partName") and not part_names.get(pn):
                part_names[pn] = str(row.get("partName") or "")
        else:
            parts_missing.append(pn)

        parts.append(
            {
                "partNo": pn,
                "partName": part_names.get(pn, ""),
                "totalQty": total_qty,
                "rmCode": rm_code,
                "rmConvalKg": rm_conval_kg,
                "totalInputRmKg": total_rm_kg,
                "sources": contributors.get(pn) or [],
            }
        )

    return {
        "bomInputs": bom_inputs,
        "parts": parts,
        "grandTotalInputRmKg": round(grand_total_rm, 10),
        "partsMissingConval": parts_missing,
        "partCount": len(parts),
    }


def build_bom_rollup_excel(payload: Dict[str, Any]) -> Response:
    """Build Excel response from a rollup_bom_quantities result (+ bomInputs)."""
    wb = Workbook()

    # Sheet 1 — BOM inputs
    ws_in = wb.active
    ws_in.title = "BOM inputs"
    headers_in = ["BOM No", "Product", "Customer", "Quantity"]
    for col_idx, label in enumerate(headers_in, start=1):
        cell = ws_in.cell(row=1, column=col_idx, value=label)
        cell.font = _FONT_HEADER
        cell.fill = _FILL_HEADER
        cell.alignment = Alignment(horizontal="center", vertical="center")

    for row_idx, bom in enumerate(payload.get("bomInputs") or [], start=2):
        ws_in.cell(row=row_idx, column=1, value=bom.get("bomNo") or "").font = _FONT_DEFAULT
        ws_in.cell(row=row_idx, column=2, value=bom.get("productName") or "").font = _FONT_DEFAULT
        ws_in.cell(row=row_idx, column=3, value=bom.get("customerName") or "").font = _FONT_DEFAULT
        qty_cell = ws_in.cell(row=row_idx, column=4, value=float(bom.get("quantity") or 0))
        qty_cell.font = _FONT_DEFAULT
        qty_cell.number_format = _EXCEL_QTY_FORMAT

    for col_idx in range(1, 5):
        max_len = len(headers_in[col_idx - 1])
        for row in ws_in.iter_rows(min_row=2, min_col=col_idx, max_col=col_idx):
            for cell in row:
                if cell.value is not None:
                    max_len = max(max_len, len(str(cell.value)))
        ws_in.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 2, 48)
    ws_in.freeze_panes = "A2"

    # Sheet 2 — Child parts rollup
    ws_parts = wb.create_sheet("Child parts rollup")
    headers_parts = [
        "Part No",
        "Part Name",
        "Total Qty",
        "RM per component (Kg)",
        "Total input RM (Kg)",
    ]
    for col_idx, label in enumerate(headers_parts, start=1):
        cell = ws_parts.cell(row=1, column=col_idx, value=label)
        cell.font = _FONT_HEADER
        cell.fill = _FILL_HEADER
        cell.alignment = Alignment(horizontal="center", vertical="center")

    parts = payload.get("parts") or []
    for row_idx, part in enumerate(parts, start=2):
        ws_parts.cell(row=row_idx, column=1, value=part.get("partNo") or "").font = _FONT_DEFAULT
        ws_parts.cell(row=row_idx, column=2, value=part.get("partName") or "").font = _FONT_DEFAULT
        qty_cell = ws_parts.cell(row=row_idx, column=3, value=float(part.get("totalQty") or 0))
        qty_cell.font = _FONT_DEFAULT
        qty_cell.number_format = _EXCEL_QTY_FORMAT

        conval = part.get("rmConvalKg")
        conval_cell = ws_parts.cell(
            row=row_idx,
            column=4,
            value=float(conval) if conval is not None else None,
        )
        conval_cell.font = _FONT_DEFAULT
        if conval is not None:
            conval_cell.number_format = _EXCEL_KG_FORMAT

        total_rm = part.get("totalInputRmKg")
        rm_cell = ws_parts.cell(
            row=row_idx,
            column=5,
            value=float(total_rm) if total_rm is not None else None,
        )
        rm_cell.font = _FONT_DEFAULT
        if total_rm is not None:
            rm_cell.number_format = _EXCEL_KG_FORMAT

    footer_row = len(parts) + 2
    ws_parts.cell(row=footer_row, column=1, value="").font = _FONT_TOTAL
    ws_parts.cell(row=footer_row, column=2, value="Grand total input RM (Kg)").font = _FONT_TOTAL
    ws_parts.cell(row=footer_row, column=3, value="").font = _FONT_TOTAL
    ws_parts.cell(row=footer_row, column=4, value="").font = _FONT_TOTAL
    grand_cell = ws_parts.cell(
        row=footer_row,
        column=5,
        value=float(payload.get("grandTotalInputRmKg") or 0),
    )
    grand_cell.font = _FONT_TOTAL
    grand_cell.number_format = _EXCEL_KG_FORMAT

    for col_idx in range(1, 6):
        max_len = len(headers_parts[col_idx - 1])
        for row in ws_parts.iter_rows(min_row=2, min_col=col_idx, max_col=col_idx):
            for cell in row:
                if cell.value is not None:
                    max_len = max(max_len, len(str(cell.value)))
        ws_parts.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 2, 48)
    ws_parts.freeze_panes = "A2"

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    response = Response(
        buffer.getvalue(),
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    response.headers["Content-Disposition"] = (
        'attachment; filename="rm_calculator_bom_rollup.xlsx"'
    )
    return response
