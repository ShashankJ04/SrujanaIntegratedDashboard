"""Shop-floor laser welding badge API (/api/lw-floor). Page: /lw."""

from __future__ import annotations

from io import BytesIO
from typing import Any

from flask import Blueprint, current_app, g, jsonify, request, send_file

from . import lw_floor
from .auth import api_login_required
from .rbac import require_access, require_plus_access

lw_floor_bp = Blueprint("lw_floor_bp", __name__, url_prefix="/api/lw-floor")


@lw_floor_bp.before_request
def _auth() -> Any:
    return api_login_required()


def _user_id() -> Any:
    return (g.get("current_user") or {}).get("userId")


def _err(exc: Exception) -> Any:
    if isinstance(exc, ValueError):
        return jsonify({"error": str(exc)}), 400
    current_app.logger.exception("lw-floor request failed")
    return jsonify({"error": str(exc) or "Request failed"}), 500


@lw_floor_bp.get("/badge/<string:code>")
@require_access("lw")
@require_plus_access("lw_plus")
def badge(code: str) -> Any:
    """Badge scan: the operator and their open activities (newest first)."""
    try:
        op = lw_floor.get_badge_operator(code)
        return jsonify({"operator": op, "open": lw_floor.open_activities(op["id"])})
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.get("/badge-qr/<int:operator_id>.png")
@require_access("lw")
@require_plus_access("lw_plus")
def badge_qr(operator_id: int) -> Any:
    """Printable badge QR. Only badge printers (lw_plus) can get one."""
    try:
        lw_floor.get_operator_for_badge_print(operator_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    return _qr_png(lw_floor.build_badge_scan_url(current_app.config, operator_id))


def _qr_png(data: str) -> Any:
    try:
        import qrcode
    except ImportError:
        return jsonify({"error": "QR library is not installed"}), 500
    qr = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=8, border=2)
    qr.add_data(data)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")
    buf = BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    return send_file(buf, mimetype="image/png")


@lw_floor_bp.get("/bin-qr/<string:code>.png")
@require_access("lw")
def bin_qr(code: str) -> Any:
    """QR image for an output bin label (the code is checked, not trusted)."""
    try:
        lw_floor.verify_bin_code(code)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    return _qr_png(lw_floor.build_bin_scan_url(current_app.config, code))


@lw_floor_bp.get("/activity/<int:activity_id>/bins")
@require_access("lw")
@require_plus_access("lw_plus")
def activity_bins(activity_id: int) -> Any:
    try:
        return jsonify({"bins": lw_floor.activity_bins(activity_id)})
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.get("/tasks")
@require_access("lw")
@require_plus_access("lw_plus")
def tasks() -> Any:
    """Lot QR → the tasks it can take right now."""
    try:
        return jsonify(lw_floor.lot_tasks(request.args.get("code")))
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.post("/start")
@require_access("lw")
@require_plus_access("lw_plus")
def start() -> Any:
    body = request.get_json(silent=True) or {}
    try:
        act = lw_floor.start_activity(
            badge=str(body.get("badge") or ""),
            code=str(body.get("code") or ""),
            task=str(body.get("task") or ""),
            supplier_id=body.get("supplierId"),
            target_lot_id=body.get("targetLotId"),
            bom_id=body.get("bomId"),
            sub_assembly_part_no=body.get("subAssemblyPartNo"),
            machine_id=body.get("machineId"),
            created_by=_user_id(),
            scans=body.get("scans"),
        )
        return jsonify({"activity": act})
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.get("/activity/<int:activity_id>")
@require_access("lw")
@require_plus_access("lw_plus")
def activity(activity_id: int) -> Any:
    try:
        return jsonify(lw_floor.activity_form(activity_id))
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.post("/activity/<int:activity_id>/finish")
@require_access("lw")
@require_plus_access("lw_plus")
def finish(activity_id: int) -> Any:
    body = request.get_json(silent=True) or {}
    try:
        return jsonify(lw_floor.finish_activity(activity_id, body, _user_id()))
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.post("/activity/<int:activity_id>/cancel")
@require_access("lw")
@require_plus_access("lw_plus")
def cancel(activity_id: int) -> Any:
    try:
        return jsonify({"activity": lw_floor.cancel_activity(activity_id, _user_id())})
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.get("/consume-bin")
@require_access("lw")
@require_plus_access("lw_plus")
def consume_bin() -> Any:
    """An OK bin scanned for a Sub-Assembly / Laser Welding kit, at Start or Finish."""
    try:
        info = lw_floor.resolve_bin(request.args.get("code"))
        if info.get("binKind") != lw_floor.BIN_OK:
            return jsonify({"error": "Scan an OK bin for that child part"}), 400
        return jsonify(info)
    except Exception as exc:  # noqa: BLE001
        return _err(exc)


@lw_floor_bp.get("/recent")
@require_access("lw")
@require_plus_access("lw_plus")
def recent() -> Any:
    try:
        day = (request.args.get("date") or "").strip() or None
        month = (request.args.get("range") or "").strip().lower() == "month"
        return jsonify({"activities": lw_floor.recent_activities(day, month)})
    except Exception as exc:  # noqa: BLE001
        return _err(exc)
