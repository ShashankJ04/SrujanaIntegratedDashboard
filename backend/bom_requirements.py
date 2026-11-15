"""BOM child-part rollup for RM Calculator.

Child parts follow laser welding: direct SS parts on the assembly (including
intermediate SS parts), and the individual parts inside each sub-assembly.
"""

from __future__ import annotations

import io
import re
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


def _normalize_bom_category(raw: Any) -> str:
    code = str(raw or "").strip().upper()
    return code if code in ("SS", "BO") else ""


def _direct_bom_ss_bo_children(bom_id: str) -> List[Dict[str, Any]]:
    """SS and BO lines on the BOM that are not under a sub-assembly header."""
    bid = str(bom_id or "").strip()
    if not bid:
        return []
    sa_rows = fetch_all(
        """
        SELECT ITEM_ID
        FROM bom_lin_item
        WHERE bom_id = %s AND UPPER(TRIM(CATEGORY_CODE)) = 'SA'
        """,
        (bid,),
    )
    sa_item_ids = [
        int(r["ITEM_ID"]) for r in sa_rows if r.get("ITEM_ID") is not None
    ]
    if sa_item_ids:
        id_placeholders = ", ".join(["%s"] * len(sa_item_ids))
        rows = fetch_all(
            f"""
            SELECT PART_NO, PART_NAME, qty, CATEGORY_CODE
            FROM bom_lin_item
            WHERE bom_id = %s
              AND UPPER(TRIM(CATEGORY_CODE)) IN ('SS', 'BO')
              AND PARENT_ITEM_ID != 0
              AND PARENT_ITEM_ID NOT IN ({id_placeholders})
            ORDER BY PART_NO
            """,
            (bid, *sa_item_ids),
        )
    else:
        rows = fetch_all(
            """
            SELECT PART_NO, PART_NAME, qty, CATEGORY_CODE
            FROM bom_lin_item
            WHERE bom_id = %s
              AND UPPER(TRIM(CATEGORY_CODE)) IN ('SS', 'BO')
              AND PARENT_ITEM_ID != 0
            ORDER BY PART_NO
            """,
            (bid,),
        )
    return [
        {
            "partNo": str(r.get("PART_NO") or "").strip(),
            "partName": str(r.get("PART_NAME") or "").strip(),
            "qty": float(r.get("qty") or 0),
            "category": _normalize_bom_category(r.get("CATEGORY_CODE")),
        }
        for r in rows
        if str(r.get("PART_NO") or "").strip()
    ]


def explode_bom_per_unit(bom_id: str) -> List[Dict[str, Any]]:
    """Direct SS/BO parts, with each sub-assembly replaced by its own child parts.

    Direct parts are SS and BO lines on the assembly, except the sub-assembly header.
    Parts inside a sub-assembly keep their BOM category (SS or BO), multiplied
    by how many of the sub-assembly the BOM uses.
    """
    from .laser_welding import (
        get_sub_assembly_children,
        get_sub_assembly_parts,
    )

    sa_qty: Dict[str, float] = {}
    for sa in get_sub_assembly_parts(bom_id):
        part_no = str(sa.get("partNo") or "").strip()
        if part_no and part_no not in sa_qty:
            sa_qty[part_no] = float(sa.get("qty") or 0)

    totals: Dict[str, float] = defaultdict(float)
    names: Dict[str, str] = {}
    categories: Dict[str, set] = defaultdict(set)

    def add(part_no: str, part_name: str, qty: float, category: str = "") -> None:
        pn = str(part_no or "").strip()
        if not pn:
            return
        totals[pn] += qty
        name = str(part_name or "").strip()
        if name and pn not in names:
            names[pn] = name
        cat = _normalize_bom_category(category)
        if cat:
            categories[pn].add(cat)

    for child in _direct_bom_ss_bo_children(bom_id):
        part_no = str(child.get("partNo") or "").strip()
        if part_no in sa_qty:
            continue
        add(
            part_no,
            str(child.get("partName") or ""),
            float(child.get("qty") or 0),
            str(child.get("category") or ""),
        )

    for part_no, per_assembly in sa_qty.items():
        for child in get_sub_assembly_children(bom_id, part_no):
            add(
                str(child.get("partNo") or ""),
                str(child.get("partName") or ""),
                per_assembly * float(child.get("qty") or 0),
                str(child.get("categoryCode") or ""),
            )

    return [
        {
            "partNo": pn,
            "partName": names.get(pn, ""),
            "category": "/".join(sorted(categories.get(pn) or [])),
            "qtyPerUnit": qty,
        }
        for pn, qty in sorted(totals.items())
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
        set_raw = item.get("setId")
        if set_raw not in (None, ""):
            try:
                set_id = int(set_raw)
            except (TypeError, ValueError):
                return [], f"lines[{idx}].setId is invalid"
            normalized.append({"setId": set_id, "quantity": quantity})
            continue
        bom_id = str(item.get("bomId") or "").strip()
        if not bom_id:
            return [], f"lines[{idx}].bomId is required"
        normalized.append({"bomId": bom_id, "quantity": quantity})
    if not normalized:
        return [], "at least one line must have quantity > 0"
    return normalized, None


def _part_rm_meta_map(part_nos: List[str]) -> Dict[str, Dict[str, str]]:
    """Part name and RM code for parts that have no conval row."""
    cleaned = sorted({str(p or "").strip() for p in part_nos if str(p or "").strip()})
    if not cleaned:
        return {}
    placeholders = ", ".join(["%s"] * len(cleaned))
    rows = fetch_all(
        f"""
        SELECT
            TRIM(c.CO_PARTNO) AS partNo,
            MIN(TRIM(c.CO_PARTNAME)) AS partName
        FROM components c
        WHERE c.CO_ACTIVEYN = 'Y'
          AND TRIM(c.CO_PARTNO) IN ({placeholders})
        GROUP BY TRIM(c.CO_PARTNO)
        """,
        tuple(cleaned),
    )
    from .bom_sets import part_rm_map

    rm = part_rm_map(cleaned)
    out: Dict[str, Dict[str, str]] = {}
    for row in rows:
        part_no = str(row.get("partNo") or "").strip()
        if not part_no:
            continue
        out[part_no] = {
            "partName": str(row.get("partName") or "").strip(),
            "rmCode": rm.get(part_no, ""),
        }
    for part_no, code in rm.items():
        out.setdefault(part_no, {"partName": "", "rmCode": code})
        if code and not out[part_no].get("rmCode"):
            out[part_no]["rmCode"] = code
    return out


def _bom_category_map(part_nos: List[str]) -> Dict[str, str]:
    """Most common SS/BO category code for each part across latest BOM lines."""
    cleaned = sorted({str(p or "").strip() for p in part_nos if str(p or "").strip()})
    if not cleaned:
        return {}
    placeholders = ", ".join(["%s"] * len(cleaned))
    rows = fetch_all(
        f"""
        SELECT TRIM(l.PART_NO) AS partNo, UPPER(TRIM(l.CATEGORY_CODE)) AS category, COUNT(*) AS n
        FROM bom_lin_item l
        INNER JOIN bom b ON b.bom_id = l.bom_id AND b.is_latest_version = 'Y'
        WHERE TRIM(l.PART_NO) IN ({placeholders})
          AND UPPER(TRIM(l.CATEGORY_CODE)) IN ('SS', 'BO')
        GROUP BY TRIM(l.PART_NO), UPPER(TRIM(l.CATEGORY_CODE))
        ORDER BY partNo, n DESC
        """,
        tuple(cleaned),
    )
    out: Dict[str, str] = {}
    for row in rows:
        part_no = str(row.get("partNo") or "").strip()
        cat = _normalize_bom_category(row.get("category"))
        if part_no and cat and part_no not in out:
            out[part_no] = cat
    return out


def expand_rollup_entries(
    lines: List[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Turn set quantities into BOM lines and direct child-part lines."""
    from .bom_sets import get_bom_set

    bom_entries: List[Dict[str, Any]] = []
    direct_parts: List[Dict[str, Any]] = []
    for line in lines:
        if line.get("setId") is None:
            bom_entries.append(line)
            continue
        payload = get_bom_set(int(line["setId"]))
        if not payload:
            raise LookupError(f"BOM set not found: {line['setId']}")
        components = payload.get("lines") or []
        if not components:
            raise ValueError(f"{payload.get('name') or 'Set'} has no components")
        multiplier = float(line.get("quantity") or 0)
        added = False
        for component in components:
            qty = float(component.get("qtyPerSet") or 0) * multiplier
            if qty <= 0:
                continue
            if component.get("lineType") == "CP":
                part_no = str(component.get("partNo") or "").strip()
                if not part_no:
                    continue
                direct_parts.append(
                    {
                        "partNo": part_no,
                        "partName": component.get("partName") or "",
                        "quantity": qty,
                        "sourceName": payload.get("name") or "Set",
                    }
                )
                added = True
                continue
            bom_id = str(component.get("bomId") or "").strip()
            if not bom_id:
                continue
            bom_entries.append({"bomId": bom_id, "quantity": qty})
            added = True
        if not added:
            raise ValueError(f"{payload.get('name') or 'Set'} has no components")
    return bom_entries, direct_parts


def rollup_bom_quantities(
    entries: List[Dict[str, Any]],
    part_conval_lookup: Callable[[str], Optional[Dict[str, Any]]],
    direct_parts: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Roll up each BOM × quantity. Direct SS parts stay, and each sub-assembly is expanded to its child parts. Enrich with RM conval.

    part_conval_lookup(part_no) should return a row with rmConvalGrams (or None).
    """
    bom_inputs: List[Dict[str, Any]] = []
    part_totals: Dict[str, float] = defaultdict(float)
    part_names: Dict[str, str] = {}
    part_categories: Dict[str, set] = defaultdict(set)
    contributors: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    seen_boms: Set[str] = set()

    for entry in entries:
        bom_id = str(entry.get("bomId") or "").strip()
        quantity = float(entry.get("quantity") or 0)
        if not bom_id or quantity <= 0:
            continue
        if bom_id in seen_boms:
            # Duplicate bomId rows are kept; their child qty is summed below.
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
            for cat in str(leaf.get("category") or "").split("/"):
                norm = _normalize_bom_category(cat)
                if norm:
                    part_categories[pn].add(norm)
            contributors[pn].append(
                {
                    "bomId": meta["bomId"],
                    "bomNo": meta["bomNo"],
                    "quantity": leaf_total,
                }
            )

    for extra in direct_parts or []:
        part_no = str(extra.get("partNo") or "").strip()
        quantity = float(extra.get("quantity") or 0)
        if not part_no or quantity <= 0:
            continue
        part_totals[part_no] += quantity
        if extra.get("partName") and part_no not in part_names:
            part_names[part_no] = str(extra.get("partName") or "")
        contributors[part_no].append(
            {
                "bomId": "",
                "bomNo": extra.get("sourceName") or "Child part",
                "quantity": quantity,
            }
        )

    missing_cats = [pn for pn in part_totals.keys() if not part_categories.get(pn)]
    for part_no, cat in _bom_category_map(missing_cats).items():
        part_categories[part_no].add(cat)

    conval_cache: Dict[str, Optional[Dict[str, Any]]] = {}

    def cached_conval(part_no: str) -> Optional[Dict[str, Any]]:
        if part_no not in conval_cache:
            conval_cache[part_no] = part_conval_lookup(part_no)
        return conval_cache[part_no]

    parts: List[Dict[str, Any]] = []
    parts_missing: List[str] = []
    grand_total_rm = 0.0
    missing_meta = _part_rm_meta_map(
        [pn for pn in part_totals.keys() if not cached_conval(pn)]
    )

    for pn in sorted(part_totals.keys()):
        total_qty = float(part_totals[pn])
        row = cached_conval(pn)
        rm_conval_kg: Optional[float] = None
        total_rm_kg: Optional[float] = None
        rm_code = ""
        if row:
            conval_g = float(row.get("rmConvalGrams") or 0)
            rm_conval_kg = round(conval_g / 1000, 10)
            total_rm_kg = round(total_qty * rm_conval_kg, 10)
            grand_total_rm += total_rm_kg
            rm_code = str(row.get("rmCode") or "").strip()
            if row.get("partName") and not part_names.get(pn):
                part_names[pn] = str(row.get("partName") or "")
        else:
            parts_missing.append(pn)
            meta = missing_meta.get(pn) or {}
            rm_code = str(meta.get("rmCode") or "").strip()
            if meta.get("partName") and not part_names.get(pn):
                part_names[pn] = str(meta.get("partName") or "")

        parts.append(
            {
                "partNo": pn,
                "partName": part_names.get(pn, ""),
                "category": "/".join(sorted(part_categories.get(pn) or [])),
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
    parts = payload.get("parts") or []
    ws_parts = wb.create_sheet("Child parts rollup")
    _write_child_parts_sheet(
        ws_parts,
        parts,
        float(payload.get("grandTotalInputRmKg") or 0),
    )

    # Sheet 3 — RM Rollup (weight by RM code)
    ws_rm = wb.create_sheet("RM Rollup")
    _write_rm_rollup_sheet(ws_rm, parts)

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


def _excel_download_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._ -]+", "", str(name or "")).strip()
    cleaned = re.sub(r"\s+", "_", cleaned)[:80] or "bom_set"
    return f"{cleaned}.xlsx"


def _style_header_row(ws, headers: List[str]) -> None:
    for col_idx, label in enumerate(headers, start=1):
        cell = ws.cell(row=1, column=col_idx, value=label)
        cell.font = _FONT_HEADER
        cell.fill = _FILL_HEADER
        cell.alignment = Alignment(horizontal="center", vertical="center")


def _autosize(ws, headers: List[str]) -> None:
    for col_idx, label in enumerate(headers, start=1):
        max_len = len(label)
        for row in ws.iter_rows(min_row=2, min_col=col_idx, max_col=col_idx):
            for cell in row:
                if cell.value is not None:
                    max_len = max(max_len, len(str(cell.value)))
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 2, 48)


def _write_child_parts_sheet(
    ws,
    parts: List[Dict[str, Any]],
    grand_total_rm: float,
) -> None:
    headers_parts = [
        "Part No",
        "Part Name",
        "Category",
        "RM Code",
        "Total Qty",
        "RM per component (Kg)",
        "Total input RM (Kg)",
    ]
    _style_header_row(ws, headers_parts)
    for row_idx, part in enumerate(parts, start=2):
        ws.cell(row=row_idx, column=1, value=part.get("partNo") or "").font = _FONT_DEFAULT
        ws.cell(row=row_idx, column=2, value=part.get("partName") or "").font = _FONT_DEFAULT
        ws.cell(row=row_idx, column=3, value=part.get("category") or "").font = _FONT_DEFAULT
        ws.cell(row=row_idx, column=4, value=part.get("rmCode") or "").font = _FONT_DEFAULT
        qty_cell = ws.cell(row=row_idx, column=5, value=float(part.get("totalQty") or 0))
        qty_cell.font = _FONT_DEFAULT
        qty_cell.number_format = _EXCEL_QTY_FORMAT
        conval = part.get("rmConvalKg")
        conval_cell = ws.cell(
            row=row_idx,
            column=6,
            value=float(conval) if conval is not None else None,
        )
        conval_cell.font = _FONT_DEFAULT
        if conval is not None:
            conval_cell.number_format = _EXCEL_KG_FORMAT
        total_rm = part.get("totalInputRmKg")
        rm_cell = ws.cell(
            row=row_idx,
            column=7,
            value=float(total_rm) if total_rm is not None else None,
        )
        rm_cell.font = _FONT_DEFAULT
        if total_rm is not None:
            rm_cell.number_format = _EXCEL_KG_FORMAT
    footer_row = len(parts) + 2
    ws.cell(row=footer_row, column=2, value="Grand total input RM (Kg)").font = _FONT_TOTAL
    grand_cell = ws.cell(row=footer_row, column=7, value=float(grand_total_rm or 0))
    grand_cell.font = _FONT_TOTAL
    grand_cell.number_format = _EXCEL_KG_FORMAT
    _autosize(ws, headers_parts)
    ws.freeze_panes = "A2"


def _aggregate_rm_rollup(parts: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    totals: Dict[str, float] = defaultdict(float)
    for part in parts or []:
        code = str(part.get("rmCode") or "").strip()
        if not code:
            continue
        total_rm = part.get("totalInputRmKg")
        if total_rm is None:
            continue
        try:
            kg = float(total_rm)
        except (TypeError, ValueError):
            continue
        if not kg == kg:  # NaN
            continue
        totals[code] += kg
    rows = [
        {"rmCode": code, "totalWeightKg": round(kg, 10)}
        for code, kg in totals.items()
    ]
    rows.sort(key=lambda r: str(r["rmCode"]).lower())
    return rows


def _write_rm_rollup_sheet(ws, parts: List[Dict[str, Any]]) -> None:
    headers = ["RM Code", "Total Weight (Kgs)"]
    _style_header_row(ws, headers)
    rows = _aggregate_rm_rollup(parts)
    for row_idx, row in enumerate(rows, start=2):
        ws.cell(row=row_idx, column=1, value=row.get("rmCode") or "").font = _FONT_DEFAULT
        kg_cell = ws.cell(row=row_idx, column=2, value=float(row.get("totalWeightKg") or 0))
        kg_cell.font = _FONT_DEFAULT
        kg_cell.number_format = _EXCEL_KG_FORMAT
    _autosize(ws, headers)
    ws.freeze_panes = "A2"


def build_bom_set_excel(set_payload: Dict[str, Any], rollup: Dict[str, Any]) -> Response:
    """Excel for one set: exploded components, then the child-part RM rollup."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Set"
    headers = ["Type", "Component", "Qty", "Part No", "Part Name", "Category", "RM"]
    _style_header_row(ws, headers)

    row_idx = 2
    for line in set_payload.get("lines") or []:
        is_cp = line.get("lineType") == "CP"
        kind = "Child part" if is_cp else "BOM"
        if is_cp:
            label = str(line.get("partNo") or "")
            if line.get("partName"):
                label = f"{label} — {line.get('partName')}"
        else:
            label = str(line.get("bomNo") or line.get("bomId") or "")
            if line.get("productName"):
                label = f"{label} — {line.get('productName')}"
        qty = float(line.get("qtyPerSet") or 0)
        parts = line.get("parts") or []
        if not parts:
            ws.cell(row=row_idx, column=1, value=kind).font = _FONT_DEFAULT
            ws.cell(row=row_idx, column=2, value=label).font = _FONT_DEFAULT
            qty_cell = ws.cell(row=row_idx, column=3, value=qty)
            qty_cell.font = _FONT_DEFAULT
            qty_cell.number_format = _EXCEL_QTY_FORMAT
            row_idx += 1
            continue
        for part in parts:
            ws.cell(row=row_idx, column=1, value=kind).font = _FONT_DEFAULT
            ws.cell(row=row_idx, column=2, value=label).font = _FONT_DEFAULT
            qty_cell = ws.cell(row=row_idx, column=3, value=qty)
            qty_cell.font = _FONT_DEFAULT
            qty_cell.number_format = _EXCEL_QTY_FORMAT
            ws.cell(row=row_idx, column=4, value=part.get("partNo") or "").font = _FONT_DEFAULT
            ws.cell(row=row_idx, column=5, value=part.get("partName") or "").font = _FONT_DEFAULT
            ws.cell(row=row_idx, column=6, value=part.get("category") or "").font = _FONT_DEFAULT
            ws.cell(row=row_idx, column=7, value=part.get("rmCode") or "").font = _FONT_DEFAULT
            row_idx += 1
    _autosize(ws, headers)
    ws.freeze_panes = "A2"
    title = set_payload.get("name") or "bom_set"
    ws.cell(row=row_idx + 1, column=1, value="Customer").font = _FONT_TOTAL
    ws.cell(row=row_idx + 1, column=2, value=set_payload.get("customerName") or "").font = _FONT_DEFAULT
    ws.cell(row=row_idx + 2, column=1, value="Set").font = _FONT_TOTAL
    ws.cell(row=row_idx + 2, column=2, value=set_payload.get("name") or "").font = _FONT_DEFAULT

    rollup_parts = rollup.get("parts") or []
    ws_parts = wb.create_sheet("Child parts rollup")
    _write_child_parts_sheet(
        ws_parts,
        rollup_parts,
        float(rollup.get("grandTotalInputRmKg") or 0),
    )
    ws_rm = wb.create_sheet("RM Rollup")
    _write_rm_rollup_sheet(ws_rm, rollup_parts)

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    response = Response(
        buffer.getvalue(),
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    response.headers["Content-Disposition"] = (
        f'attachment; filename="{_excel_download_name(title)}"'
    )
    return response
