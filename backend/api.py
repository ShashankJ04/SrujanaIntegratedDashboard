from __future__ import annotations

import os
from datetime import date
from io import BytesIO
from typing import Any, Dict, List, Optional

from flask import Blueprint, current_app, g, jsonify, request, send_file, url_for

from .auth import api_login_required, is_dpr_editor, is_machine_qr_manager
from .dispatch_calendar import build_dispatch_calendar_payload
from .production_calendar import build_production_calendar_payload
from .component_stock import build_component_stock_payload, get_plant_options, search_parts
from .nr_dc_stock import build_nr_dc_payload, search_nr_parts
from .rbac import require_access
from .export import generate_excel_response
from .db import execute, fetch_all, fetch_one
from .models import (
    get_dashboard_base_rows,
    get_dashboard_rows_with_buffer,
    get_buffer_config_for_all_parts,
    get_buffer_config_for_part,
    get_completion_buckets,
    get_pending_treemap,
    get_production_vs_requirement,
    get_rm_chart_data,
    get_report_summary,
    get_top_shortfalls,
    refresh_dashboard_base_cache,
    upsert_buffer_config,
    DPR_SHIFTS,
    current_shift_context,
    normalize_shift_code,
    get_dpr_machine_options,
    get_dpr_machine_status_options,
    get_dpr_operator_options,
    fetch_dpr_machine_qr_row,
    fetch_dpr_machine_by_qr_token,
    get_dpr_qr_storage_dir,
    repair_dpr_machine_qr_png,
    preview_dpr_machine_qr,
    create_dpr_machine_qr,
    get_dpr_part_options,
    list_dpr_rows,
    list_dpr_machine_pages,
    get_machine_dpr_payload,
    upsert_dpr_row,
    overwrite_dpr_ot_windows,
    delete_dpr_row,
    get_dpr_derived_preview,
    get_dpr_summary,
    get_dpr_version,
    upsert_dpr_snapshot,
)
# Load with this module, before the server accepts requests. Weighing asks
# for pending and posted cards at the same time; importing bin_cards inside
# those views races in the frozen exe and leaves the module half-initialized.
from .bin_cards import (
    create_bin_card,
    get_bin_card_by_token,
    get_bin_card_form,
    get_rejection_types,
    list_machine_bin_cards,
    list_pending_bin_cards,
    list_posted_bin_cards,
    list_rm_batches_for_bin,
    post_bin_card,
)


api_bp = Blueprint("api", __name__)


@api_bp.before_request
def _require_auth():
    """Allow anonymous Machine DPR reads, options, floor bin create, and floor field edits."""
    path = request.path or ""
    if request.method == "GET" and (
        (path.startswith("/api/dpr/machine/") and path.endswith("/today"))
        or (path.startswith("/api/dpr/machine/") and path.endswith("/bin-cards"))
        or (path.startswith("/api/dpr/machine/") and path.endswith("/rm-batches"))
        or (path.startswith("/api/dpr/bin/") and path.endswith("/qr.png"))
        or (path.startswith("/api/outward/dc/") and path.endswith("/qr.png"))
        or (path.startswith("/api/inward/return/") and path.endswith("/qr.png"))
        or (path.startswith("/api/dispatch/") and path.endswith("/qr.png"))
        or path.startswith("/api/dpr/version")
        or path == "/api/dpr/options"
    ):
        return None
    if (
        request.method == "POST"
        and path.startswith("/api/dpr/machine/")
        and path.endswith("/bin-cards")
    ):
        return None
    if (
        request.method == "PUT"
        and path.startswith("/api/dpr/machine/")
        and path.endswith("/produced")
    ):
        # Handler validates machine QR token; guests may only change floor fields.
        return None
    if request.method == "POST" and path == "/api/dpr/bin/scan":
        # Phone photo decode for login, Machine DPR, hub, and weighing.
        # The response is only the text printed in the QR.
        return None
    denied = api_login_required()
    if denied:
        return denied
    return _shop_floor_api_gate(path, request.method)


def _shop_floor_need(path: str, method: str) -> Optional[str]:
    """Shop-floor permission flag an API path needs, or None if not shop-floor."""
    if path.startswith("/api/lots/"):
        return "track"
    if path.startswith("/api/outward/"):
        if method == "GET" and path.startswith("/api/outward/dc/"):
            return "track"
        return "outward"
    if path.startswith("/api/inward/"):
        if method == "GET" and (
            (path.startswith("/api/inward/dc/") and path.endswith("/receipts"))
            or path.startswith("/api/inward/return/")
        ):
            return "track"
        return "inward"
    if path.startswith("/api/dispatch/"):
        return "dispatch"
    return None


def _shop_floor_api_gate(path: str, method: str):
    need = _shop_floor_need(path, method)
    if not need:
        return None
    from .auth import shop_floor_perms

    if shop_floor_perms(g.current_user).get(need):
        return None
    labels = {
        "track": "Shop-floor tracking",
        "outward": "Outward (outward_plus)",
        "inward": "Inward (inward_plus)",
        "dispatch": "Dispatch (dispatch_plus)",
    }
    return jsonify({"error": f"You don't have access to {labels[need]}."}), 403


def _parse_int(name: str, default: int) -> int:
    value = request.args.get(name, default)
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _parse_iso_date(name: str) -> str:
    raw = (request.args.get(name) or "").strip()
    if not raw:
        raise ValueError("missing date")
    date.fromisoformat(raw)
    return raw


@api_bp.get("/dashboard-metrics")
def dashboard_metrics() -> Any:
    page = _parse_int("page", 1)
    page_size = _parse_int("pageSize", 25)
    search = request.args.get("search") or None
    sort_by = request.args.get("sortBy") or None
    sort_dir = request.args.get("sortDir") or None

    result = get_dashboard_base_rows(
        page=page,
        page_size=page_size,
        global_search=search,
        sort_by=sort_by,
        sort_dir=sort_dir,
    )
    return jsonify(result)


@api_bp.get("/dashboard-rows")
def dashboard_rows() -> Any:
    from .inventory_snapshot import parse_period_args

    page = _parse_int("page", 1)
    page_size = _parse_int("pageSize", 25)
    search = request.args.get("search") or None
    sort_by = request.args.get("sortBy") or None
    sort_dir = request.args.get("sortDir") or None
    row_filter = request.args.get("rowFilter") or None
    year, month, err = parse_period_args(
        request.args.get("year"),
        request.args.get("month"),
    )
    if err:
        return jsonify(err[0]), err[1]

    result = get_dashboard_rows_with_buffer(
        page=page,
        page_size=page_size,
        global_search=search,
        sort_by=sort_by,
        sort_dir=sort_dir,
        row_filter=row_filter,
        snapshot_year=year,
        snapshot_month=month,
    )
    return jsonify(result)


@api_bp.get("/inventory-snapshots")
def inventory_snapshots() -> Any:
    from .inventory_snapshot import list_snapshot_periods

    return jsonify({"periods": list_snapshot_periods()})


@api_bp.post("/dashboard-refresh")
def dashboard_refresh() -> Any:
    cache = refresh_dashboard_base_cache()
    rows = cache.get("rows") or []
    last_refreshed = cache.get("last_refreshed")
    return jsonify(
        {
            "count": len(rows),
            "lastRefreshed": last_refreshed.isoformat() if last_refreshed else None,
        }
    )


@api_bp.get("/buffer-config")
def buffer_config_list() -> Any:
    configs = get_buffer_config_for_all_parts()
    return jsonify(configs)


@api_bp.get("/buffer-config/<part_no>")
def buffer_config_detail(part_no: str) -> Any:
    qty = get_buffer_config_for_part(part_no)
    if qty is None:
        return jsonify({"part_no": part_no, "buffer_qty": 0.0})
    return jsonify({"part_no": part_no, "buffer_qty": qty})


@api_bp.put("/buffer-config/<part_no>")
def buffer_config_update(part_no: str) -> Any:
    user = g.current_user
    from .auth import is_buffer_editor
    if not is_buffer_editor(user):
        return jsonify({"error": "You are not allowed to edit buffer configuration"}), 403

    payload = request.get_json(silent=True) or {}
    try:
        buffer_qty = float(payload.get("buffer_qty", 0.0))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid buffer_qty"}), 400

    if buffer_qty > 999999 or buffer_qty < -999999:
        return jsonify({"error": "buffer_qty must be between -999999 and 999999"}), 400

    updated_by = user.get("login")
    upsert_buffer_config(part_no, buffer_qty, updated_by)
    return jsonify({"part_no": part_no, "buffer_qty": buffer_qty})


@api_bp.get("/export")
def export() -> Any:
    from .inventory_snapshot import parse_period_args

    search = request.args.get("search") or ""
    sort_by = request.args.get("sortBy") or ""
    sort_dir = request.args.get("sortDir") or ""
    row_filter = request.args.get("rowFilter") or None
    year, month, err = parse_period_args(
        request.args.get("year"),
        request.args.get("month"),
    )
    if err:
        return jsonify(err[0]), err[1]
    return generate_excel_response(
        global_search=search,
        sort_by=sort_by,
        sort_dir=sort_dir,
        row_filter=row_filter,
        snapshot_year=year,
        snapshot_month=month,
    )


@api_bp.get("/reports/summary")
def reports_summary() -> Any:
    from .inventory_snapshot import parse_period_args

    year, month, err = parse_period_args(
        request.args.get("year"),
        request.args.get("month"),
    )
    if err:
        return jsonify(err[0]), err[1]

    precise_raw = str(request.args.get("precise") or "0").strip().lower()
    precise = precise_raw in ("1", "true", "yes")
    summary = get_report_summary(month=month, year=year, precise=precise)
    return jsonify(summary)


@api_bp.get("/reports/production-vs-requirement")
def reports_production_vs_requirement() -> Any:
    limit = _parse_int("limit", 15)
    data = get_production_vs_requirement(limit=limit)
    return jsonify(data)


@api_bp.get("/reports/completion-buckets")
def reports_completion_buckets() -> Any:
    data = get_completion_buckets()
    return jsonify(data)


@api_bp.get("/reports/top-shortfalls")
def reports_top_shortfalls() -> Any:
    limit = _parse_int("limit", 20)
    items = get_top_shortfalls(limit=limit)
    return jsonify(items)


@api_bp.get("/reports/pending-treemap")
def reports_pending_treemap() -> Any:
    limit = _parse_int("limit", 40)
    data = get_pending_treemap(limit=limit)
    return jsonify(data)


@api_bp.get("/dashboard/rm-charts")
def dashboard_rm_charts() -> Any:
    limit = _parse_int("limit", 20)
    weeks_raw = str(request.args.get("weeks") or "1").strip().lower()
    include_weeks = weeks_raw not in ("0", "false", "no")
    data = get_rm_chart_data(limit=limit, include_weeks=include_weeks)
    return jsonify(data)


@api_bp.get("/dashboard/rm-shortage/export")
def dashboard_rm_shortage_export() -> Any:
    """Export all actual RM shortage items to Excel."""
    from io import BytesIO
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    data = get_rm_chart_data(limit=5000)
    items = data.get("rm_shortage_by_material") or []

    shortages = [r for r in items if float(r.get("rm_shortage_actual") or 0) < 0]
    shortages.sort(key=lambda r: float(r.get("rm_shortage_actual") or 0))

    wb = Workbook()
    ws = wb.active
    ws.title = "Actual RM Shortage"

    headers = [
        "S.No.",
        "RM Code / Material",
        "Accepted Stock (kgs)",
        "Production Requirement (kgs)",
        "Actual Shortage (kgs)",
    ]

    header_font = Font(bold=True, color="FFFFFF", size=11)
    header_fill = PatternFill(start_color="1F2937", end_color="1F2937", fill_type="solid")
    thin_border = Border(
        left=Side(style="thin", color="E5E7EB"),
        right=Side(style="thin", color="E5E7EB"),
        top=Side(style="thin", color="E5E7EB"),
        bottom=Side(style="thin", color="E5E7EB"),
    )

    for col_idx, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col_idx, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(
            horizontal="center" if col_idx == 1 else "left" if col_idx == 2 else "right",
            vertical="center",
        )
        cell.border = thin_border

    ws.row_dimensions[1].height = 24

    for row_idx, r in enumerate(shortages, 2):
        ca = float(r.get("current_acceptedqty") or 0)
        tpr = float(r.get("total_rm_production_requirement") or 0)
        shortage = abs(float(r.get("rm_shortage_actual") or 0))
        rm_code = str(r.get("rm_rawmt_part_no") or "").strip()

        row_vals = [row_idx - 1, rm_code, ca, tpr, shortage]

        for col_idx, val in enumerate(row_vals, 1):
            cell = ws.cell(row=row_idx, column=col_idx, value=val)
            cell.border = thin_border
            if col_idx == 1:
                cell.alignment = Alignment(horizontal="center")
            elif col_idx == 2:
                cell.alignment = Alignment(horizontal="left")
            else:
                cell.alignment = Alignment(horizontal="right")
                cell.number_format = "#,##0.00"

    for col in ws.columns:
        max_len = max(len(str(cell.value or "")) for cell in col)
        col_letter = col[0].column_letter
        ws.column_dimensions[col_letter].width = max(max_len + 4, 14)

    output = BytesIO()
    wb.save(output)
    output.seek(0)

    return send_file(
        output,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name="actual_rm_shortage_report.xlsx",
    )



@api_bp.get("/dashboard/daily-production-vs-target")
def dashboard_daily_production_vs_target() -> Any:
    from .production_calendar import get_daily_production_vs_target

    today = date.today()
    month = _parse_int("month", today.month)
    year = _parse_int("year", today.year)
    if month < 1 or month > 12:
        return jsonify({"error": "month must be 1-12"}), 400
    if year < 2000 or year > 2100:
        return jsonify({"error": "year out of range"}), 400
    return jsonify(get_daily_production_vs_target(month, year))


@api_bp.get("/hub/pulse")
def hub_pulse() -> Any:
    """Pulse ticker disabled — UI not shown; avoid heavy ERP polling."""
    return jsonify([])


# ── DPR — Daily Production Review ─────────────────────────────────────

@api_bp.get("/dpr/options")
def dpr_options() -> Any:
    return jsonify(
        {
            "machines": get_dpr_machine_options(),
            "operators": get_dpr_operator_options(),
            "parts": get_dpr_part_options(),
            "machineStatuses": get_dpr_machine_status_options(active_only=True),
            "shifts": list(DPR_SHIFTS),
            **current_shift_context(),
        }
    )


@api_bp.get("/dpr/machine-pages")
def dpr_machine_pages() -> Any:
    """Machine switcher list (label + QR token), same order as the Machine DPR dropdown."""
    return jsonify({"pages": list_dpr_machine_pages()})


@api_bp.get("/dpr/qr-list")
def dpr_qr_list() -> Any:
    """DPR machine QR: `dpr_machine_qr` table + `qr-codes/` files.

    If a token exists but the PNG is missing, regenerate the image automatically.
    """
    from .dpr_qr_util import build_dpr_machine_scan_url

    cfg = current_app.config
    qr_dir = get_dpr_qr_storage_dir()

    items: List[Dict[str, Any]] = []
    for m in get_dpr_machine_options():
        mid = str(m.get("id") or "").strip()
        if not mid:
            continue
        label = str(m.get("label") or mid)
        row = fetch_dpr_machine_qr_row(mid)
        if not row or not row.get("qr_token"):
            continue
        token = str(row["qr_token"])
        png_fn = str(row.get("png_filename") or "").strip()
        scan_url = build_dpr_machine_scan_url(cfg, token)
        safe_name = os.path.basename(png_fn) if png_fn else f"{token}.png"
        fp = qr_dir / safe_name
        if not fp.is_file():
            repaired = repair_dpr_machine_qr_png(mid, row=row, scan_url=scan_url)
            if repaired:
                safe_name = repaired["pngFilename"]
                fp = qr_dir / safe_name
            if not fp.is_file():
                continue
        # Same-origin URL so the Hub modal img loads regardless of MACHINE_IP / how the user opened the app.
        png_url = url_for("qr_codes_file", filename=safe_name)
        items.append(
            {
                "machineId": mid,
                "machineLabel": label,
                "pngUrl": png_url,
                "scanUrl": scan_url,
                "qrToken": token,
            }
        )
    return jsonify({"items": items, "canGenerate": is_machine_qr_manager(g.current_user)})


@api_bp.get("/dpr/qr-preview")
def dpr_qr_preview() -> Any:
    """Suggested scan URL for creating a machine QR (vivaan only)."""
    if not is_machine_qr_manager(g.current_user):
        return jsonify({"error": "Only vivaan can generate machine QR codes"}), 403
    machine_id = (request.args.get("machineId") or "").strip()
    try:
        return jsonify(preview_dpr_machine_qr(machine_id))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@api_bp.post("/dpr/qr-create")
def dpr_qr_create() -> Any:
    """Create one machine QR with an editable scan URL (vivaan only)."""
    if not is_machine_qr_manager(g.current_user):
        return jsonify({"error": "Only vivaan can generate machine QR codes"}), 403
    payload = request.get_json(silent=True) or {}
    machine_id = str(payload.get("machineId") or "").strip()
    scan_url = str(payload.get("scanUrl") or "").strip()
    try:
        created = create_dpr_machine_qr(machine_id, scan_url)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except Exception:
        current_app.logger.exception("dpr qr-create failed")
        return jsonify({"error": "Could not create machine QR code"}), 500
    safe_name = created["pngFilename"]
    return jsonify(
        {
            **created,
            "pngUrl": url_for("qr_codes_file", filename=safe_name),
        }
    )


@api_bp.get("/dpr/derived")
def dpr_derived() -> Any:
    part_no = (request.args.get("partNo") or "").strip()
    if not part_no:
        return jsonify({"error": "partNo is required"}), 400
    raw = request.args.get("plannedQty", "0")
    try:
        planned = float(raw) if raw not in ("", None) else 0.0
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid plannedQty"}), 400
    review_date = (request.args.get("date") or "").strip()
    if review_date:
        try:
            date.fromisoformat(review_date)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid date"}), 400
    selected_tool_no = (request.args.get("toolNo") or "").strip() or None
    data = get_dpr_derived_preview(
        part_no,
        planned,
        review_date or None,
        selected_tool_no=selected_tool_no,
    )
    return jsonify(data)


@api_bp.get("/dpr/summary")
def dpr_summary() -> Any:
    try:
        d = _parse_iso_date("date")
    except ValueError:
        return jsonify({"error": "Invalid or missing date (use YYYY-MM-DD)"}), 400
    try:
        data = get_dpr_summary(d)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify(data)


@api_bp.get("/dpr/rows")
def dpr_rows() -> Any:
    try:
        d = _parse_iso_date("date")
    except ValueError:
        return jsonify({"error": "Invalid or missing date (use YYYY-MM-DD)"}), 400
    shift_raw = (request.args.get("shift") or "").strip()
    try:
        shift = normalize_shift_code(shift_raw, required=True) if shift_raw else None
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    rows = list_dpr_rows(d, shift)
    return jsonify({"date": d, "shift": shift or "", "rows": rows})


@api_bp.put("/dpr/rows")
def dpr_rows_save() -> Any:
    if not is_dpr_editor(g.current_user):
        return jsonify({"error": "You are not allowed to edit Daily Production Review"}), 403

    payload = request.get_json(silent=True) or {}
    review_date = str(payload.get("reviewDate") or "").strip()
    try:
        date.fromisoformat(review_date)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid reviewDate"}), 400

    machine_id = str(payload.get("machineId") or "").strip()
    part_no = str(payload.get("partNo") or "").strip()
    try:
        planned_qty = float(payload.get("plannedQty", 0))
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid plannedQty"}), 400

    produced_raw = payload.get("producedQty")
    produced_qty: Any = None
    if produced_raw is not None and produced_raw != "":
        try:
            produced_qty = float(produced_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid producedQty"}), 400

    remarks = payload.get("remarks")
    if remarks is not None:
        remarks = str(remarks)
    row_id = payload.get("id")
    rid: Any = None
    if row_id is not None and row_id != "":
        try:
            rid = int(row_id)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid id"}), 400

    op_id_raw = payload.get("operatorId")
    op_id: Any = None
    if op_id_raw is not None and op_id_raw != "":
        try:
            op_id = int(op_id_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid operatorId"}), 400
        valid_ops = {o["id"] for o in get_dpr_operator_options()}
        if op_id not in valid_ops:
            return jsonify({"error": "Invalid operator"}), 400

    updated_by = str(g.current_user.get("login") or "")

    tool_no_raw = payload.get("toolNo")
    tool_no = str(tool_no_raw).strip() if tool_no_raw is not None else None
    if tool_no == "":
        tool_no = None

    try:
        shift_code = normalize_shift_code(payload.get("shiftCode"), required=True)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    machine_status = payload.get("machineStatus")
    ot_flag = payload.get("otFlag")
    ot_from = payload.get("otFrom")
    ot_to = payload.get("otTo")

    try:
        new_id = upsert_dpr_row(
            review_date=review_date,
            machine_id=machine_id,
            part_no=part_no,
            planned_qty=planned_qty,
            produced_qty=produced_qty,
            remarks=remarks,
            updated_by=updated_by,
            row_id=rid,
            op_id=op_id,
            tool_no=tool_no,
            update_tool_no=True,
            shift_code=shift_code,
            machine_status=machine_status,
            ot_flag=ot_flag,
            ot_from=ot_from,
            ot_to=ot_to,
            update_status_ot=True,
        )
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500

    rows = list_dpr_rows(review_date)
    saved = next((r for r in rows if r["id"] == new_id), None)
    return jsonify({"row": saved, "id": new_id})


@api_bp.delete("/dpr/rows/<int:row_id>")
def dpr_rows_delete(row_id: int) -> Any:
    if not is_dpr_editor(g.current_user):
        return jsonify({"error": "You are not allowed to edit Daily Production Review"}), 403
    ok = delete_dpr_row(row_id)
    if not ok:
        return jsonify({"error": "Row not found"}), 404
    return jsonify({"ok": True})


@api_bp.get("/dpr/version")
def dpr_version() -> Any:
    try:
        d = _parse_iso_date("date")
    except ValueError:
        return jsonify({"error": "Invalid or missing date (use YYYY-MM-DD)"}), 400
    try:
        version = get_dpr_version(d)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"date": d, "version": version})


@api_bp.put("/dpr/snapshot")
def dpr_snapshot_save() -> Any:
    if not is_dpr_editor(g.current_user):
        return jsonify({"error": "You are not allowed to edit DPR snapshot fields"}), 403
    payload = request.get_json(silent=True) or {}
    review_date = str(payload.get("reviewDate") or "").strip()
    try:
        date.fromisoformat(review_date)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid reviewDate"}), 400

    op_planned_raw = payload.get("operatorPlanned")
    op_actual_raw = payload.get("operatorActual")
    try:
        op_planned = (
            None if op_planned_raw in (None, "") else int(round(float(op_planned_raw)))
        )
        op_actual = (
            None if op_actual_raw in (None, "") else int(round(float(op_actual_raw)))
        )
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid operator values"}), 400
    bottleneck = str(payload.get("bottleneckPending") or "")
    try:
        shift_code = normalize_shift_code(payload.get("shiftCode"), required=True)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    upsert_dpr_snapshot(
        review_date=review_date,
        operator_planned=op_planned,
        operator_actual=op_actual,
        bottleneck_pending=bottleneck,
        updated_by=str(g.current_user.get("login") or ""),
        shift_code=shift_code,
    )
    return jsonify({"ok": True, "shiftCode": shift_code})


def _dpr_review_date_str(value: Any) -> str:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value or "").strip()


@api_bp.get("/dpr/machine/<path:token>/today")
def dpr_machine_today(token: str) -> Any:
    """Public read for printed machine QR — scoped by secret token."""
    tok = str(token or "").strip()
    if not tok or not fetch_dpr_machine_by_qr_token(tok):
        return jsonify({"error": "Unknown machine token"}), 404
    try:
        d = _parse_iso_date("date")
    except ValueError:
        return jsonify({"error": "Invalid or missing date (use YYYY-MM-DD)"}), 400
    shift_raw = (request.args.get("shift") or "").strip()
    try:
        shift = normalize_shift_code(shift_raw, required=True) if shift_raw else None
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    payload = get_machine_dpr_payload(tok, d, shift)
    if not payload:
        return jsonify({"error": "Unknown machine token"}), 404
    return jsonify(payload)


@api_bp.put("/dpr/machine/<path:token>/produced")
def dpr_machine_produced(token: str) -> Any:
    """Update a DPR row for this machine QR.

    Editors may change the full row. Guests (valid machine token, no edit_dpr)
    may only change operator, tool, and machine status.
    """
    from .auth import get_current_user
    from .models import normalize_dpr_machine_status

    user = getattr(g, "current_user", None) or get_current_user() or {}
    if user:
        g.current_user = user
    editor = bool(user) and is_dpr_editor(user)

    tok = str(token or "").strip()
    qr_row = fetch_dpr_machine_by_qr_token(tok)
    if not qr_row:
        return jsonify({"error": "Unknown machine token"}), 404
    mid = str(qr_row.get("machine_id") or "").strip()

    payload = request.get_json(silent=True) or {}
    review_date = str(payload.get("reviewDate") or "").strip()
    try:
        date.fromisoformat(review_date)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid reviewDate"}), 400

    row_id_raw = payload.get("rowId")
    try:
        row_id = int(row_id_raw)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid rowId"}), 400

    existing = fetch_one(
        """
        SELECT id, review_date, machine_id, part_no, shift_code, planned_qty, produced_qty,
               remarks, op_id, tool_no, machine_status, ot_flag, ot_from, ot_to
        FROM dpr_daily_review
        WHERE id = %s
        """,
        (row_id,),
    )
    if not existing:
        return jsonify({"error": "Row not found"}), 404
    if str(existing.get("machine_id") or "").strip() != mid:
        return jsonify({"error": "Row does not belong to this machine"}), 403
    if _dpr_review_date_str(existing.get("review_date")) != review_date:
        return jsonify({"error": "Row date does not match reviewDate"}), 400

    if not editor:
        # Floor-only fields: keep qty / part / shift / remarks / OT from the row.
        if "operatorId" in payload and payload.get("operatorId") not in (None, ""):
            try:
                op_id = int(payload.get("operatorId"))
            except (TypeError, ValueError):
                return jsonify({"error": "Invalid operatorId"}), 400
            valid_ops = {o["id"] for o in get_dpr_operator_options()}
            if op_id not in valid_ops:
                return jsonify({"error": "Invalid operator"}), 400
        elif "operatorId" in payload:
            op_id = None
        else:
            raw_op = existing.get("op_id")
            op_id = None if raw_op is None else int(raw_op)

        tool_no = (
            str(payload.get("toolNo") or "").strip() or None
            if "toolNo" in payload or payload.get("updateToolNo")
            else (str(existing.get("tool_no") or "").strip() or None)
        )
        if "machineStatus" in payload:
            try:
                machine_status = normalize_dpr_machine_status(payload.get("machineStatus"))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
        else:
            machine_status = existing.get("machine_status")

        try:
            planned_qty = float(existing.get("planned_qty") or 0)
        except (TypeError, ValueError):
            planned_qty = 0.0
        produced_raw = existing.get("produced_qty")
        produced_qty = None if produced_raw is None else float(produced_raw)
        part_no = str(existing.get("part_no") or "").strip()
        remarks = str(existing.get("remarks") or "")
        shift_code = normalize_shift_code(existing.get("shift_code"))
        updated_by = str(user.get("login") or "") or "floor"
        try:
            upsert_dpr_row(
                review_date=review_date,
                machine_id=mid,
                part_no=part_no,
                planned_qty=planned_qty,
                produced_qty=produced_qty,
                remarks=remarks,
                updated_by=updated_by,
                row_id=row_id,
                op_id=op_id,
                tool_no=tool_no,
                update_tool_no=True,
                shift_code=shift_code,
                machine_status=machine_status,
                ot_flag=existing.get("ot_flag"),
                ot_from=existing.get("ot_from"),
                ot_to=existing.get("ot_to"),
                update_status_ot=True,
            )
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
        except RuntimeError as e:
            return jsonify({"error": str(e)}), 500

        rows = list_dpr_rows(review_date)
        saved = next((r for r in rows if r["id"] == row_id), None)
        return jsonify({"row": saved, "ok": True})

    if "plannedQty" in payload and payload.get("plannedQty") not in (None, ""):
        try:
            planned_qty = float(payload.get("plannedQty"))
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid plannedQty"}), 400
    else:
        try:
            planned_qty = float(existing.get("planned_qty") or 0)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid planned quantity on row"}), 400

    if "producedQty" in payload:
        produced_raw = payload.get("producedQty")
        if produced_raw in (None, ""):
            produced_qty = None
        else:
            try:
                produced_qty = float(produced_raw)
            except (TypeError, ValueError):
                return jsonify({"error": "Invalid producedQty"}), 400
    else:
        produced_raw = existing.get("produced_qty")
        produced_qty = None if produced_raw is None else float(produced_raw)

    remarks = str(payload.get("remarks") if "remarks" in payload else (existing.get("remarks") or ""))
    part_no = str(payload.get("partNo") or existing.get("part_no") or "").strip()
    if not part_no:
        return jsonify({"error": "Part number is required"}), 400

    if "operatorId" in payload and payload.get("operatorId") not in (None, ""):
        try:
            op_id = int(payload.get("operatorId"))
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid operatorId"}), 400
        valid_ops = {o["id"] for o in get_dpr_operator_options()}
        if op_id not in valid_ops:
            return jsonify({"error": "Invalid operator"}), 400
    elif "operatorId" in payload:
        op_id = None
    else:
        raw_op = existing.get("op_id")
        op_id = None if raw_op is None else int(raw_op)

    update_tool = bool(payload.get("updateToolNo"))
    tool_no = str(payload.get("toolNo") or "").strip() or None
    updated_by = str(user.get("login") or "")
    if "shiftCode" in payload and payload.get("shiftCode") not in (None, ""):
        try:
            shift_code = normalize_shift_code(payload.get("shiftCode"), required=True)
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
    else:
        shift_code = normalize_shift_code(existing.get("shift_code"))

    if "machineStatus" in payload:
        try:
            machine_status = normalize_dpr_machine_status(payload.get("machineStatus"))
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
    else:
        machine_status = existing.get("machine_status")

    try:
        upsert_dpr_row(
            review_date=review_date,
            machine_id=mid,
            part_no=part_no,
            planned_qty=planned_qty,
            produced_qty=produced_qty,
            remarks=remarks,
            updated_by=updated_by,
            row_id=row_id,
            op_id=op_id,
            tool_no=tool_no,
            update_tool_no=update_tool,
            shift_code=shift_code,
            machine_status=machine_status,
            ot_flag=existing.get("ot_flag"),
            ot_from=existing.get("ot_from"),
            ot_to=existing.get("ot_to"),
            update_status_ot=True,
        )
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500

    rows = list_dpr_rows(review_date)
    saved = next((r for r in rows if r["id"] == row_id), None)
    return jsonify({"row": saved, "ok": True})


def _weighing_editor_or_403():
    from .auth import is_weighing_editor

    if not is_weighing_editor(g.current_user):
        return jsonify({"error": "You don't have access to Weighing (weighing_plus)."}), 403
    return None


@api_bp.get("/dpr/machine/<path:token>/bin-cards")
def dpr_machine_bin_cards(token: str) -> Any:
    """Pending and posted bin cards for the scanned machine. Public read, like today's DPR."""
    tok = str(token or "").strip()
    qr_row = fetch_dpr_machine_by_qr_token(tok)
    if not qr_row:
        return jsonify({"error": "Unknown machine token"}), 404
    try:
        d = _parse_iso_date("date")
    except ValueError:
        return jsonify({"error": "Invalid or missing date (use YYYY-MM-DD)"}), 400
    mid = str(qr_row.get("machine_id") or "").strip()
    shift_raw = (request.args.get("shift") or "").strip()
    try:
        shift = normalize_shift_code(shift_raw, required=True) if shift_raw else None
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    try:
        cards = list_machine_bin_cards(mid, d, shift)
        rejection_types = get_rejection_types()
    except Exception:
        current_app.logger.exception("bin card list failed")
        return jsonify({"error": "Could not load bin cards"}), 500
    return jsonify(
        {
            "date": d,
            "machineId": mid,
            "cards": cards,
            "rejectionTypes": rejection_types,
        }
    )


@api_bp.get("/dpr/machine/<path:token>/rm-batches")
def dpr_machine_rm_batches(token: str) -> Any:
    """RM batches issued for a part on this machine's released schedule."""
    tok = str(token or "").strip()
    qr_row = fetch_dpr_machine_by_qr_token(tok)
    if not qr_row:
        return jsonify({"error": "Unknown machine token"}), 404
    part_no = str(request.args.get("partNo") or "").strip()
    production_date = str(request.args.get("date") or "").strip()
    if not part_no or not production_date:
        return jsonify({"error": "partNo and date are required"}), 400
    try:
        payload = list_rm_batches_for_bin(
            str(qr_row.get("machine_id") or ""), part_no, production_date
        )
    except ValueError as exc:
        return jsonify({"error": str(exc), "heats": []}), 400
    except Exception:
        current_app.logger.exception("rm batches lookup failed")
        return jsonify({"error": "Could not load RM batches"}), 500
    return jsonify(payload)


@api_bp.post("/dpr/machine/<path:token>/bin-cards")
def dpr_machine_bin_card_create(token: str) -> Any:
    from .auth import get_current_user, is_dpr_editor
    # Floor scan: valid machine QR token is enough (no login / edit_dpr).
    tok = str(token or "").strip()
    qr_row = fetch_dpr_machine_by_qr_token(tok)
    if not qr_row:
        return jsonify({"error": "Unknown machine token"}), 404
    payload = request.get_json(silent=True) or {}
    user = getattr(g, "current_user", None) or get_current_user() or {}
    try:
        user_id = int(user.get("userId") or 0)
    except (TypeError, ValueError):
        user_id = 0
    ot_row_ids = payload.get("otRowIds")
    if ot_row_ids or payload.get("otFrom") or payload.get("otTo"):
        try:
            overwrite_dpr_ot_windows(
                ot_row_ids if isinstance(ot_row_ids, list) else [],
                str(qr_row.get("machine_id") or ""),
                payload.get("otFrom"),
                payload.get("otTo"),
                str(user.get("login") or "") or None,
            )
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
    try:
        operator_id = int(payload.get("operatorId"))
    except (TypeError, ValueError):
        return jsonify({"error": "Select an operator"}), 400
    try:
        ot_from = payload.get("otFrom")
        ot_to = payload.get("otTo")
        # OT window on Add to bin ⇒ mark the card overtime for production_details.
        ot_flag = "Y" if (ot_from or ot_to or ot_row_ids) else payload.get("otFlag")
        card = create_bin_card(
            machine_id=str(qr_row.get("machine_id") or ""),
            production_date=str(payload.get("productionDate") or "").strip(),
            operator_id=operator_id,
            part_no=str(payload.get("partNo") or ""),
            machine_qty=payload.get("machineQty"),
            created_by=user_id if user_id > 0 else 0,
            shift_code=payload.get("shiftCode"),
            heat_no=payload.get("heatNo"),
            rd_id=payload.get("rdId"),
            ot_flag=ot_flag,
            ot_from=ot_from,
            ot_to=ot_to,
            ecs_id=payload.get("ecsId")
            if payload.get("ecsId") not in (None, "")
            else payload.get("category"),
            review_id=payload.get("reviewId"),
            qr_token=payload.get("qrToken"),
            allow_previous_day=bool(user) and is_dpr_editor(user),
            losses={
                "sfRejectKg": payload.get("sfRejectKg"),
                "wastageNos": payload.get("wastageNos"),
                "wastageKg": payload.get("wastageKg"),
                "scrapQty": payload.get("scrapQty"),
                "reasons": payload.get("reasons"),
            },
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("bin card create failed")
        return jsonify({"error": "Could not start the bin card"}), 500
    return jsonify({"card": card, "ok": True})


@api_bp.get("/dpr/bin-cards")
def dpr_bin_cards_pending() -> Any:
    denied = _weighing_editor_or_403()
    if denied:
        return denied
    raw_date = (request.args.get("date") or "").strip()
    if raw_date:
        try:
            date.fromisoformat(raw_date)
        except ValueError:
            return jsonify({"error": "Invalid date (use YYYY-MM-DD)"}), 400
    posted = (request.args.get("scope") or "").strip().lower() == "posted"
    month_scope = (request.args.get("range") or "").strip().lower() == "month"
    try:
        cards = (
            list_posted_bin_cards(raw_date or None, month_scope=month_scope)
            if posted
            else list_pending_bin_cards(raw_date or None, month_scope=month_scope)
        )
    except Exception:
        current_app.logger.exception("pending bin card list failed")
        return jsonify({"error": "Could not load bin cards"}), 500
    return jsonify({"cards": cards})


@api_bp.get("/dpr/bin-cards/<int:card_id>")
def dpr_bin_card_form(card_id: int) -> Any:
    denied = _weighing_editor_or_403()
    if denied:
        return denied
    try:
        payload = get_bin_card_form(card_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("bin card form failed")
        return jsonify({"error": "Could not open this bin card"}), 500
    return jsonify(payload)


@api_bp.post("/dpr/bin-cards/<int:card_id>/post")
def dpr_bin_card_post(card_id: int) -> Any:
    denied = _weighing_editor_or_403()
    if denied:
        return denied
    payload = request.get_json(silent=True) or {}
    user_id = int(g.current_user.get("userId") or 0)
    if user_id <= 0:
        return jsonify({"error": "Sign in again before posting"}), 401
    try:
        result = post_bin_card(
            card_id,
            payload,
            user_id=user_id,
            updated_by=str(g.current_user.get("login") or ""),
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("production entry post failed")
        return jsonify({"error": "Could not post the production entry"}), 500
    return jsonify(result)


@api_bp.post("/dpr/bin/scan")
def dpr_bin_scan() -> Any:
    """Read a tag QR from a phone photo. Used while the page is plain HTTP.

    Open to the shop floor, including the login screen, because the photo
    already contains the code and the response is only that text.
    """
    from .dpr_qr_util import decode_qr_text

    upload = request.files.get("photo")
    if upload is None:
        return jsonify({"error": "Choose a photo of the tag."}), 400
    data = upload.read(12 * 1024 * 1024 + 1)
    if len(data) > 12 * 1024 * 1024:
        return jsonify({"error": "That photo is too large. Move closer and take it again."}), 400
    if not data:
        return jsonify({"error": "That photo is empty."}), 400
    try:
        text = decode_qr_text(data)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("qr photo decode failed")
        return jsonify({"error": "Could not read that photo."}), 500
    if not text:
        return jsonify(
            {"error": "No QR in that photo. Move closer so the code is in the picture, then try again."}
        ), 422
    return jsonify({"text": text})


@api_bp.get("/dpr/bin/<token>")
def dpr_bin_by_token(token: str) -> Any:
    """Open a scanned tag: the weighing form while pending, the posted card after."""
    denied = _weighing_editor_or_403()
    if denied:
        return denied
    card = get_bin_card_by_token(token)
    if not card:
        return jsonify({"error": "Tag not found"}), 404
    if card["status"] != "pending":
        reasons = []
        if card.get("pdId"):
            reasons = fetch_all(
                """
                SELECT r.Rejres_Qty AS quantity, COALESCE(t.Rej_type, '') AS label
                FROM rejection_reason_details r
                LEFT JOIN rejectedtype t ON t.Rej_Id = r.Rejtype_ID
                WHERE r.Rej_PD_ID = %s
                ORDER BY r.Rejtype_ID
                """,
                (int(card["pdId"]),),
            )
        trail = None
        lot_no = str(card.get("lotNo") or "").strip()
        if lot_no:
            try:
                from .lot_trail import lot_trail

                trail = lot_trail(
                    lot_no,
                    plant_id=card.get("plantId"),
                    comp_id=card.get("compId"),
                )
            except Exception:
                current_app.logger.exception("lot trail failed for %s", lot_no)
                trail = {"lotNo": lot_no, "events": [], "stages": []}
        return jsonify(
            {
                "card": card,
                "posted": True,
                "reasons": [
                    {"label": str(row.get("label") or ""), "quantity": row.get("quantity")}
                    for row in reasons
                ],
                "trail": trail,
            }
        )
    try:
        payload = get_bin_card_form(int(card["id"]))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("bin tag lookup failed")
        return jsonify({"error": "Could not open this tag"}), 500
    payload["posted"] = False
    return jsonify(payload)


@api_bp.get("/dpr/bin/<token>/qr.png")
def dpr_bin_qr_png(token: str) -> Any:
    from .dpr_qr_util import build_bin_scan_url

    card = get_bin_card_by_token(token)
    if not card:
        return jsonify({"error": "Tag not found"}), 404
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    # H + quiet zone: thermal heads smear modules; bin tags print small on 80 mm.
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_H, box_size=12, border=4)
    qr.add_data(build_bin_scan_url(current_app.config, card["qrToken"]))
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@api_bp.get("/dispatch-calendar")
@require_access("rept")
def api_dispatch_calendar() -> Any:
    """Monthly Order + stock merge for Dispatch Calendar Hub section."""
    t = date.today()
    month = _parse_int("month", t.month)
    year = _parse_int("year", t.year)
    if month < 1 or month > 12:
        month = t.month
    if year < 1900 or year > 2100:
        year = t.year
    row_filter = request.args.get("rowFilter") or None
    try:
        payload = build_dispatch_calendar_payload(month, year, row_filter=row_filter)
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    return jsonify(payload)


@api_bp.get("/production-calendar")
@require_access("rept")
def api_production_calendar() -> Any:
    """Monthly production readiness calendar for the Hub section."""
    t = date.today()
    month = _parse_int("month", t.month)
    year = _parse_int("year", t.year)
    if month < 1 or month > 12:
        month = t.month
    if year < 1900 or year > 2100:
        year = t.year
    try:
        payload = build_production_calendar_payload(month, year)
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    return jsonify(payload)


@api_bp.get("/dispatch-calendar/export")
@require_access("rept")
def api_dispatch_calendar_export() -> Any:
    """Export dispatch calendar month rows to Excel."""
    from io import BytesIO
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    t = date.today()
    month = _parse_int("month", t.month)
    year = _parse_int("year", t.year)
    if month < 1 or month > 12:
        month = t.month
    if year < 1900 or year > 2100:
        year = t.year

    row_filter = request.args.get("rowFilter") or None

    payload = build_dispatch_calendar_payload(month, year, row_filter=row_filter)
    columns = payload.get("columns") or []
    rows = payload.get("rows") or []

    wb = Workbook()
    ws = wb.active
    ws.title = "Dispatch Calendar"

    header_font = Font(bold=True, color="FFFFFF", size=11)
    header_fill = PatternFill(start_color="1565C0", end_color="1565C0", fill_type="solid")
    thin_border = Border(
        left=Side(style="thin"),
        right=Side(style="thin"),
        top=Side(style="thin"),
        bottom=Side(style="thin"),
    )

    for col_idx, col_name in enumerate(columns, 1):
        cell = ws.cell(row=1, column=col_idx, value=col_name)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center")
        cell.border = thin_border

    for row_idx, row in enumerate(rows, 2):
        for col_idx, col_name in enumerate(columns, 1):
            val = row.get(col_name, "")
            cell = ws.cell(row=row_idx, column=col_idx, value=val)
            cell.border = thin_border

    output = BytesIO()
    wb.save(output)
    output.seek(0)

    return send_file(
        output,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        as_attachment=True,
        download_name=f"dispatch_calendar_{year}_{month:02d}.xlsx",
    )


@api_bp.get("/component-stock/meta")
@require_access("rept")
def api_component_stock_meta() -> Any:
    return jsonify({"plants": get_plant_options()})


@api_bp.get("/component-stock/parts")
@require_access("rept")
def api_component_stock_parts() -> Any:
    q = str(request.args.get("q") or "").strip()
    limit = _parse_int("limit", 30)
    if limit < 1:
        limit = 30
    if limit > 100:
        limit = 100
    return jsonify({"parts": search_parts(q, limit=limit)})


@api_bp.get("/component-stock")
@require_access("rept")
def api_component_stock() -> Any:
    plant_id = _parse_int("plantId", 0)
    part_no = str(request.args.get("partNo") or "").strip()
    if not part_no:
        return jsonify({"message": "partNo is required"}), 400
    try:
        payload = build_component_stock_payload(plant_id, part_no)
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    return jsonify(payload)


# ── Outward DC (shop-floor) ─────────────────────────────────────────

@api_bp.get("/outward/options")
def api_outward_options() -> Any:
    from .outward_dc import list_outward_options

    kind = str(request.args.get("kind") or "").strip().lower()
    try:
        return jsonify(list_outward_options(include_fg=kind == "internal"))
    except Exception:
        current_app.logger.exception("outward options failed")
        return jsonify({"error": "Could not load outward options"}), 500


@api_bp.post("/outward/resolve-lot")
def api_outward_resolve_lot() -> Any:
    from .outward_dc import resolve_lot

    payload = request.get_json(silent=True) or {}
    scan = str(payload.get("scan") or payload.get("lotNo") or "").strip()
    stage_id = payload.get("stageId")
    plant_id = payload.get("plantId")
    try:
        allow_fg = str(payload.get("kind") or "").strip().lower() == "internal"
        return jsonify(
            resolve_lot(
                scan, stage_id=stage_id, plant_id=plant_id, allow_fg=allow_fg
            )
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward resolve-lot failed")
        return jsonify({"error": "Could not resolve that lot"}), 500


@api_bp.get("/outward/stock/stages")
def api_outward_stock_stages() -> Any:
    from .outward_dc import list_stock_stages

    plant_id = request.args.get("plantId")
    try:
        allow_fg = str(request.args.get("kind") or "").strip().lower() == "internal"
        return jsonify({"stages": list_stock_stages(plant_id, allow_fg=allow_fg)})
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward stock stages failed")
        return jsonify({"error": "Could not load stages with stock"}), 500


@api_bp.get("/outward/stock/parts")
def api_outward_stock_parts() -> Any:
    from .outward_dc import list_stock_parts

    try:
        return jsonify(
            {
                "parts": list_stock_parts(
                    request.args.get("plantId"),
                    request.args.get("stageId"),
                    q=str(request.args.get("q") or ""),
                    allow_fg=str(request.args.get("kind") or "").strip().lower()
                    == "internal",
                )
            }
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward stock parts failed")
        return jsonify({"error": "Could not load parts with stock"}), 500


@api_bp.get("/outward/stock/lots")
def api_outward_stock_lots() -> Any:
    from .outward_dc import list_stock_lots

    try:
        return jsonify(
            {
                "lots": list_stock_lots(
                    request.args.get("plantId"),
                    request.args.get("stageId"),
                    request.args.get("compId"),
                    allow_fg=str(request.args.get("kind") or "").strip().lower()
                    == "internal",
                )
            }
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward stock lots failed")
        return jsonify({"error": "Could not load lots with stock"}), 500


@api_bp.post("/outward/dc")
def api_outward_create_dc() -> Any:
    from .auth import get_current_user
    from .outward_dc import create_internal_outward, create_outward_dc

    payload = request.get_json(silent=True) or {}
    user = getattr(g, "current_user", None) or get_current_user() or {}
    try:
        user_id = int(user.get("userId") or 0)
    except (TypeError, ValueError):
        user_id = 0
    kind = str(payload.get("kind") or "").strip().lower()
    internal = kind == "internal" or int(payload.get("supplierId") or 0) == 0
    try:
        if internal:
            result = create_internal_outward(
                plant_id=payload.get("plantId"),
                receive_plant_id=payload.get("receivePlantId")
                or payload.get("deliverPlantId"),
                lines=payload.get("lines") or [],
                user_id=user_id,
                cm_date=payload.get("date"),
            )
        else:
            result = create_outward_dc(
                plant_id=payload.get("plantId"),
                supplier_id=payload.get("supplierId"),
                deliver_plant_id=payload.get("deliverPlantId"),
                lines=payload.get("lines") or [],
                user_id=user_id,
                cm_date=payload.get("date"),
            )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward create DC failed")
        return jsonify({"error": "Could not create the DC"}), 500
    return jsonify(result), 201


def _outward_user_id() -> int:
    from .auth import get_current_user

    user = getattr(g, "current_user", None) or get_current_user() or {}
    try:
        return int(user.get("userId") or 0)
    except (TypeError, ValueError):
        return 0


@api_bp.get("/outward/drafts")
def api_outward_list_drafts() -> Any:
    from .outward_dc import list_outward_drafts

    date_s = str(request.args.get("date") or "").strip() or None
    month_scope = str(request.args.get("range") or "").strip().lower() == "month"
    kind = str(request.args.get("kind") or "supplier").strip().lower() or "supplier"
    try:
        return jsonify(
            list_outward_drafts(date_s, month_scope=month_scope, kind=kind)
        )
    except Exception:
        current_app.logger.exception("outward list drafts failed")
        return jsonify({"error": "Could not load drafts"}), 500


@api_bp.post("/outward/drafts")
def api_outward_create_draft() -> Any:
    from .outward_dc import create_outward_draft

    payload = request.get_json(silent=True) or {}
    try:
        kind = str(payload.get("kind") or "").strip().lower()
        supplier_id = payload.get("supplierId")
        if kind == "internal":
            supplier_id = 0
        draft = create_outward_draft(
            plant_id=payload.get("plantId"),
            supplier_id=supplier_id,
            deliver_plant_id=payload.get("deliverPlantId")
            or payload.get("receivePlantId"),
            user_id=_outward_user_id(),
            dc_date=payload.get("date"),
            lines=payload.get("lines") or [],
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward create draft failed")
        return jsonify({"error": "Could not create draft"}), 500
    return jsonify(draft), 201


@api_bp.get("/outward/drafts/<int:draft_id>")
def api_outward_get_draft(draft_id: int) -> Any:
    from .outward_dc import get_outward_draft

    try:
        return jsonify(get_outward_draft(draft_id))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("outward get draft failed")
        return jsonify({"error": "Could not load draft"}), 500


@api_bp.patch("/outward/drafts/<int:draft_id>")
def api_outward_patch_draft(draft_id: int) -> Any:
    from .outward_dc import update_outward_draft

    payload = request.get_json(silent=True) or {}
    try:
        draft = update_outward_draft(
            draft_id,
            plant_id=payload.get("plantId"),
            supplier_id=payload.get("supplierId"),
            deliver_plant_id=payload.get("deliverPlantId"),
            dc_date=payload.get("date"),
            lines=payload["lines"] if "lines" in payload else None,
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward patch draft failed")
        return jsonify({"error": "Could not update draft"}), 500
    return jsonify(draft)


@api_bp.delete("/outward/drafts/<int:draft_id>")
def api_outward_delete_draft(draft_id: int) -> Any:
    from .outward_dc import delete_outward_draft

    try:
        delete_outward_draft(draft_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("outward delete draft failed")
        return jsonify({"error": "Could not delete draft"}), 500
    return jsonify({"ok": True})


@api_bp.post("/outward/drafts/<int:draft_id>/create")
def api_outward_create_from_draft(draft_id: int) -> Any:
    from .outward_dc import create_dc_from_draft

    try:
        result = create_dc_from_draft(draft_id, user_id=_outward_user_id())
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("outward create from draft failed")
        return jsonify({"error": "Could not create the DC"}), 500
    return jsonify(result), 201


@api_bp.get("/outward/posted")
def api_outward_list_posted() -> Any:
    from .outward_dc import list_posted_outward_dcs

    date_s = str(request.args.get("date") or "").strip() or None
    month_scope = str(request.args.get("range") or "").strip().lower() == "month"
    kind = str(request.args.get("kind") or "supplier").strip().lower() or "supplier"
    try:
        return jsonify(
            list_posted_outward_dcs(date_s, month_scope=month_scope, kind=kind)
        )
    except Exception:
        current_app.logger.exception("outward list posted failed")
        return jsonify({"error": "Could not load posted DCs"}), 500


@api_bp.get("/outward/dc/<path:report_no>/qr.png")
def api_outward_dc_qr_png(report_no: str) -> Any:
    from .outward_dc import build_dc_scan_url, get_dc_report, normalize_dc_report_no

    rn = normalize_dc_report_no(report_no)
    try:
        get_dc_report(rn)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=2)
    qr.add_data(build_dc_scan_url(current_app.config, rn))
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@api_bp.get("/outward/dc/<path:report_no>")
def api_outward_get_dc(report_no: str) -> Any:
    from .outward_dc import get_dc_report, normalize_dc_report_no

    try:
        return jsonify(get_dc_report(normalize_dc_report_no(report_no)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("outward get DC failed")
        return jsonify({"error": "Could not load the DC"}), 500


# ── Supplier inward (receive against outward DC) ───────────────────


@api_bp.get("/inward/pending")
def api_inward_pending() -> Any:
    from .inward_dc import list_pending_internal_lines, list_pending_inward_lines

    date_s = str(request.args.get("date") or "").strip() or None
    month_scope = str(request.args.get("range") or "").strip().lower() == "month"
    report_no = str(request.args.get("dc") or "").strip() or None
    kind = str(request.args.get("kind") or "supplier").strip().lower() or "supplier"
    try:
        if kind == "internal":
            return jsonify(
                list_pending_internal_lines(
                    date_s,
                    month_scope=month_scope,
                    report_no=report_no,
                    plant_id=request.args.get("plantId", type=int),
                )
            )
        return jsonify(
            list_pending_inward_lines(
                date_s, month_scope=month_scope, report_no=report_no
            )
        )
    except Exception:
        current_app.logger.exception("inward pending failed")
        return jsonify({"error": "Could not load pending inward lines"}), 500


@api_bp.get("/inward/posted")
def api_inward_posted() -> Any:
    from .inward_dc import list_posted_internal_receipts, list_posted_inward_receipts

    date_s = str(request.args.get("date") or "").strip() or None
    month_scope = str(request.args.get("range") or "").strip().lower() == "month"
    kind = str(request.args.get("kind") or "supplier").strip().lower() or "supplier"
    try:
        if kind == "internal":
            return jsonify(
                list_posted_internal_receipts(date_s, month_scope=month_scope)
            )
        return jsonify(
            list_posted_inward_receipts(date_s, month_scope=month_scope)
        )
    except Exception:
        current_app.logger.exception("inward posted failed")
        return jsonify({"error": "Could not load posted receipts"}), 500


@api_bp.get("/inward/dc/<path:report_no>")
def api_inward_get_dc(report_no: str) -> Any:
    from .inward_dc import get_dc_open_lines
    from .outward_dc import normalize_dc_report_no

    try:
        return jsonify(get_dc_open_lines(normalize_dc_report_no(report_no)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("inward get DC failed")
        return jsonify({"error": "Could not load the DC"}), 500


@api_bp.get("/inward/dc/<path:report_no>/receipts")
def api_inward_dc_receipts(report_no: str) -> Any:
    from .inward_dc import list_receipts_for_dc
    from .outward_dc import normalize_dc_report_no

    try:
        return jsonify(list_receipts_for_dc(normalize_dc_report_no(report_no)))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("inward DC receipts failed")
        return jsonify({"error": "Could not load receipts"}), 500


@api_bp.get("/lots/<path:lot_no>/trail")
def api_lot_trail(lot_no: str) -> Any:
    from .lot_trail import lot_trail

    lot = str(lot_no or "").strip()
    if not lot:
        return jsonify({"error": "Lot number is required"}), 400
    plant_id = request.args.get("plantId", type=int)
    comp_id = request.args.get("compId", type=int)
    try:
        return jsonify(lot_trail(lot, plant_id=plant_id, comp_id=comp_id))
    except Exception:
        current_app.logger.exception("lot trail failed for %s", lot)
        return jsonify({"error": "Could not load lot trail"}), 500


@api_bp.post("/inward/receive")
def api_inward_receive() -> Any:
    from .inward_dc import receive_dc_line

    payload = request.get_json(silent=True) or {}
    try:
        result = receive_dc_line(
            cd_id=payload.get("cdId"),
            receive_qty=payload.get("receiveQty"),
            receive_kg=payload.get("receiveKg") or 0,
            sf_qty=payload.get("sfQty") or 0,
            sf_kg=payload.get("sfKg") or 0,
            scrap_qty=payload.get("scrapQty") or 0,
            scrap_kg=payload.get("scrapKg") or 0,
            remarks=payload.get("remarks") or "",
            qa_remarks=payload.get("qaRemarks") or "",
            qa_received_qty=payload.get("qaReceivedQty"),
            qa_received_kg=payload.get("qaReceivedKg"),
            qa_status=payload.get("qaStatus"),
            next_stage=payload.get("nextStage"),
            bins_count=payload.get("binsCount"),
            recv_date=payload.get("date"),
            supplier_dc_no=payload.get("supplierDcNo") or payload.get("cmReportNo"),
            user_id=_outward_user_id(),
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("inward receive failed")
        return jsonify({"error": "Could not book the receipt"}), 500
    return jsonify(result), 201


@api_bp.post("/inward/receive-batch")
def api_inward_receive_batch() -> Any:
    """Receive one or more open DC lines; one supplier report per part (component)."""
    import json

    from .inward_dc import receive_dc_batch

    payload = request.get_json(silent=True) if request.is_json else None
    if isinstance(payload, dict):
        lines = payload.get("lines") or []
        recv_date = payload.get("date")
        supplier_dc_no = payload.get("supplierDcNo") or payload.get("cmReportNo")
        part_reports: dict[int, tuple[bytes, str]] = {}
        legacy_bytes = None
        legacy_name = ""
    else:
        raw_lines = request.form.get("lines") or request.form.get("linesJson") or "[]"
        try:
            lines = json.loads(raw_lines)
        except json.JSONDecodeError:
            return jsonify({"error": "Invalid lines payload"}), 400
        recv_date = request.form.get("date")
        supplier_dc_no = request.form.get("supplierDcNo") or request.form.get(
            "cmReportNo"
        )
        part_reports = {}
        legacy_bytes = None
        legacy_name = ""
    if not isinstance(lines, list):
        return jsonify({"error": "lines must be a list"}), 400

    if not request.is_json:
        for key, upload in request.files.items():
            if not key.startswith("supplierReport_"):
                continue
            suffix = key[len("supplierReport_") :]
            try:
                comp_id = int(suffix)
            except ValueError:
                continue
            if comp_id <= 0 or not getattr(upload, "filename", None):
                continue
            part_reports[comp_id] = (upload.read(), str(upload.filename or ""))

        legacy = request.files.get("supplierReport") or request.files.get("custDrw1")
        if legacy is not None and getattr(legacy, "filename", None):
            legacy_bytes = legacy.read()
            legacy_name = str(legacy.filename or "")

    try:
        result = receive_dc_batch(
            lines=lines,
            recv_date=recv_date,
            supplier_dc_no=supplier_dc_no,
            user_id=_outward_user_id(),
            part_reports=part_reports or None,
            supplier_report_bytes=legacy_bytes,
            supplier_report_name=legacy_name,
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("inward receive-batch failed")
        return jsonify({"error": "Could not book the receipts"}), 500
    return jsonify(result), 201


@api_bp.get("/inward/return/<int:qd_id>")
def api_inward_return(qd_id: int) -> Any:
    from .inward_dc import get_return_receipt

    try:
        return jsonify(get_return_receipt(qd_id))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("inward return failed")
        return jsonify({"error": "Could not load the return"}), 500


@api_bp.post("/inward/return/<int:qd_id>/qa")
def api_inward_complete_qa(qd_id: int) -> Any:
    """Complete pending QA on an already-booked return receipt (P → A/R)."""
    from .inward_dc import complete_pending_qa

    payload = request.get_json(silent=True) or {}
    try:
        result = complete_pending_qa(
            qd_id,
            qa_status=payload.get("qaStatus") or payload.get("qdStatus"),
            next_stage=payload.get("nextStage") or payload.get("qdNextStage"),
            qa_remarks=payload.get("qaRemarks") or payload.get("qdRemarks") or "",
            user_id=_outward_user_id(),
            qa_received_qty=payload.get("qaReceivedQty", payload.get("qdReceivedQty")),
            qa_received_kg=payload.get("qaReceivedKg", payload.get("qdQtyKg")),
        )
    except ValueError as exc:
        msg = str(exc)
        code = 404 if "not found" in msg.lower() else 400
        return jsonify({"error": msg}), code
    except Exception:
        current_app.logger.exception("inward complete QA failed for %s", qd_id)
        return jsonify({"error": "Could not complete QA"}), 500
    return jsonify(result)


@api_bp.get("/inward/return/<int:qd_id>/qr.png")
def api_inward_return_qr_png(qd_id: int) -> Any:
    from .inward_dc import build_return_scan_url, return_receipt_exists

    # QR only encodes the scan URL — skip the heavy receipt join used for print HTML.
    if not return_receipt_exists(qd_id):
        return jsonify({"error": f"Return {qd_id} not found"}), 404
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    qr = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=2
    )
    qr.add_data(build_return_scan_url(current_app.config, qd_id))
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


# ── NR DC Stock ─────────────────────────────────────────────────────

@api_bp.get("/nr-dc-stock/parts")
@require_access("rept")
def api_nr_dc_stock_parts() -> Any:
    q = str(request.args.get("q") or "").strip()
    limit = _parse_int("limit", 30)
    if limit < 1:
        limit = 30
    if limit > 100:
        limit = 100
    return jsonify({"parts": search_nr_parts(q, limit=limit)})


@api_bp.get("/nr-dc-stock")
@require_access("rept")
def api_nr_dc_stock() -> Any:
    part_no = str(request.args.get("partNo") or "").strip()
    if not part_no:
        return jsonify({"message": "partNo is required"}), 400
    try:
        payload = build_nr_dc_payload(part_no)
    except ValueError as e:
        return jsonify({"message": str(e)}), 400
    return jsonify(payload)


# ── Schedule Dispatch (shop floor) ──────────────────────────────────


def _dispatch_user_id() -> int:
    from .auth import get_current_user

    user = getattr(g, "current_user", None) or get_current_user() or {}
    try:
        return int(user.get("userId") or 0)
    except (TypeError, ValueError):
        return 0


@api_bp.get("/dispatch/options")
def api_dispatch_options() -> Any:
    from .schedule_dispatch import list_dispatch_options

    try:
        return jsonify(list_dispatch_options())
    except Exception:
        current_app.logger.exception("dispatch options failed")
        return jsonify({"error": "Could not load dispatch options"}), 500


@api_bp.get("/dispatch/queue")
def api_dispatch_queue() -> Any:
    from .schedule_dispatch import list_pre_dispatch

    try:
        return jsonify(
            list_pre_dispatch(
                request.args.get("plant"),
                on_date=request.args.get("date"),
                range_kind=request.args.get("range") or "month",
            )
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch queue failed")
        return jsonify({"error": "Could not load schedule dispatch list"}), 500


@api_bp.get("/dispatch/posted")
def api_dispatch_posted() -> Any:
    from .schedule_dispatch import list_posted_dispatches

    try:
        return jsonify(
            list_posted_dispatches(
                request.args.get("plant"),
                on_date=request.args.get("date"),
                range_kind=request.args.get("range") or "month",
            )
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch posted failed")
        return jsonify({"error": "Could not load posted dispatches"}), 500


@api_bp.get("/dispatch/<int:sd_id>/qr.png")
def api_dispatch_qr_png(sd_id: int) -> Any:
    from .schedule_dispatch import build_dispatch_scan_url, dispatch_exists

    if not dispatch_exists(sd_id):
        return jsonify({"error": "Dispatch not found"}), 404
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    qr = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=2
    )
    qr.add_data(build_dispatch_scan_url(current_app.config, sd_id))
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@api_bp.get("/dispatch/schedule/<int:cs_id>/qr.png")
def api_dispatch_schedule_qr_png(cs_id: int) -> Any:
    from .schedule_dispatch import build_schedule_scan_url, schedule_exists

    if not schedule_exists(cs_id):
        return jsonify({"error": "Schedule not found"}), 404
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    qr = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=2
    )
    qr.add_data(build_schedule_scan_url(current_app.config, cs_id))
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@api_bp.get("/dispatch/schedule/<int:cs_id>")
def api_dispatch_schedule(cs_id: int) -> Any:
    from .schedule_dispatch import get_schedule_dispatches

    try:
        return jsonify(get_schedule_dispatches(cs_id))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch schedule failed")
        return jsonify({"error": "Could not load schedule"}), 500


@api_bp.get("/dispatch/posted/<int:sd_id>")
def api_dispatch_posted_one(sd_id: int) -> Any:
    from .schedule_dispatch import get_posted_dispatch

    try:
        return jsonify(get_posted_dispatch(sd_id))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch posted detail failed")
        return jsonify({"error": "Could not load dispatch"}), 500


@api_bp.get("/dispatch/fg-lots")
def api_dispatch_fg_lots() -> Any:
    from .schedule_dispatch import list_fg_lots

    try:
        return jsonify(
            list_fg_lots(
                request.args.get("compId"),
                request.args.get("plantId"),
            )
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch FG lots failed")
        return jsonify({"error": "Could not load FG lots"}), 500


@api_bp.post("/dispatch/resolve-lot")
def api_dispatch_resolve_lot() -> Any:
    from .schedule_dispatch import resolve_dispatch_lot

    payload = request.get_json(silent=True) or {}
    try:
        return jsonify(
            resolve_dispatch_lot(
                payload.get("scan"),
                plant_id=payload.get("plantId"),
                cs_id=payload.get("csId"),
            )
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch resolve-lot failed")
        return jsonify({"error": "Could not resolve that lot"}), 500


@api_bp.post("/dispatch/submit")
def api_dispatch_submit() -> Any:
    from .schedule_dispatch import submit_dispatch

    payload = request.get_json(silent=True) or {}
    try:
        result = submit_dispatch(
            cs_id=payload.get("csId"),
            no_cards=payload.get("noCards"),
            control_no=payload.get("controlNo"),
            unit_wt=payload.get("unitWt"),
            short_supply_id=payload.get("shortSupplyId"),
            lots=payload.get("lots") or [],
            user_id=_dispatch_user_id(),
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch submit failed")
        return jsonify({"error": "Could not submit dispatch"}), 500
    return jsonify(result), 201


@api_bp.post("/dispatch/short-supply")
def api_dispatch_short_supply() -> Any:
    from .schedule_dispatch import submit_short_supply

    payload = request.get_json(silent=True) or {}
    try:
        result = submit_short_supply(
            cs_id=payload.get("csId"),
            short_supply_id=payload.get("shortSupplyId"),
            user_id=_dispatch_user_id(),
        )
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception:
        current_app.logger.exception("dispatch short supply failed")
        return jsonify({"error": "Could not record short supply"}), 500
    return jsonify(result), 201

