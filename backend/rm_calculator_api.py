"""RM Calculator API — part lookup, Input RM, and BOM child-part rollup."""

from __future__ import annotations

from functools import wraps
from typing import Any, Dict, Optional

from flask import Blueprint, jsonify, request, g

from .auth import api_login_required, is_buffer_editor
from . import rbac
from .db import fetch_one
from .models import get_rm_calculator_part_options
from . import laser_welding as lw
from .bom_requirements import (
    build_bom_rollup_excel,
    build_bom_set_excel,
    expand_rollup_entries,
    parse_rollup_lines,
    rollup_bom_quantities,
)
from . import bom_sets as bom_sets_store

rm_calculator_bp = Blueprint("rm_calculator_bp", __name__, url_prefix="/api/rm-calculator")


@rm_calculator_bp.before_request
def _auth():
    result = api_login_required()
    if result is not None:
        return result


def _require_rept_access(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        user = g.get("current_user") or {}
        perms = rbac.get_effective_permissions(
            user.get("userId", 0),
            user.get("login", ""),
            user.get("userId") == 43,
        )
        if "rept" not in perms.get("access", []):
            return jsonify({"message": "Forbidden"}), 403
        return f(*args, **kwargs)

    return decorated


def _require_sets_edit(f):
    """BOM set create/update/delete requires Buf+ (edit_buffer)."""
    @wraps(f)
    def decorated(*args, **kwargs):
        if not is_buffer_editor(g.get("current_user")):
            return jsonify({"error": "Buf+ access is required to edit BOM sets"}), 403
        return f(*args, **kwargs)

    return decorated


def part_conval_row(part_no: str) -> Optional[Dict[str, Any]]:
    """Shared conval lookup used by single-part calculate and BOM rollup."""
    key = str(part_no or "").strip()
    if not key:
        return None
    return fetch_one(
        """
        SELECT
            TRIM(c.CO_PARTNO) AS partNo,
            TRIM(c.CO_PARTNAME) AS partName,
            TRIM(ct.CT_TOOLNO) AS toolNo,
            m.MM_RawMtPartNo AS rmCode,
            ROUND(
                1000 / (
                    (1 / ((mt.MT_Density * m.MM_Thickness) * m.MM_StripWidth))
                    * ((1000 * ct.CT_NO_OF_CAVITY) / ct.CT_Pitch)
                ),
                10
            ) AS rmConvalGrams
        FROM components c
        INNER JOIN components_tool ct ON ct.CT_COMPID = c.CO_ID
            AND ct.CT_ID = (
                SELECT MAX(ct2.CT_ID)
                FROM components_tool ct2
                WHERE ct2.CT_COMPID = c.CO_ID
                  AND ct2.CT_ActiveYN = 'Y'
                  AND ct2.CT_PPC = 'Y'
                  AND ct2.CT_PITCH > 0
                  AND ct2.CT_NO_OF_CAVITY > 0
            )
        INNER JOIN materialmaster m ON ct.CT_RMID = m.MM_Id
        INNER JOIN materialtypemaster mt ON m.MM_MTID = mt.MT_Id
        WHERE c.CO_ACTIVEYN = 'Y'
          AND TRIM(c.CO_PARTNO) = %s
        LIMIT 1
        """,
        (key,),
    )


def _part_conval_row(part_no: str) -> Optional[Dict[str, Any]]:
    return part_conval_row(part_no)


@rm_calculator_bp.get("/parts")
@_require_rept_access
def list_parts():
    """Same part list as DPR, excluding NPD-* new product development entries."""
    return jsonify(get_rm_calculator_part_options())


@rm_calculator_bp.get("/calculate")
@_require_rept_access
def calculate():
    part_no = str(request.args.get("partNo") or "").strip()
    if not part_no:
        return jsonify({"error": "partNo is required"}), 400

    row = part_conval_row(part_no)
    if not row:
        return jsonify({"error": "Part not found or missing active PPC tool data"}), 404

    conval = float(row.get("rmConvalGrams") or 0)
    rm_conval_kg = round(conval / 1000, 10)

    qty_raw = request.args.get("quantity", "")
    target_rm_kg_raw = request.args.get("targetRmKg", "")

    # Reverse calculation: Target RM in Kg is provided
    if target_rm_kg_raw not in (None, ""):
        try:
            target_rm_kg = float(target_rm_kg_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid weight"}), 400
        if target_rm_kg < 0:
            return jsonify({"error": "weight cannot be negative"}), 400

        if rm_conval_kg > 0:
            quantity = round(target_rm_kg / rm_conval_kg, 10)
        else:
            quantity = 0.0

        input_rm_kg = target_rm_kg
    else:
        # Standard flow: Quantity is provided
        if qty_raw in (None, ""):
            return jsonify({"error": "quantity or targetRmKg is required"}), 400
        try:
            quantity = float(qty_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid quantity"}), 400
        if quantity < 0:
            return jsonify({"error": "quantity cannot be negative"}), 400

        input_rm_grams = round(quantity * conval, 10)
        input_rm_kg = round(input_rm_grams / 1000, 10)

    return jsonify(
        {
            "partNo": row.get("partNo"),
            "partName": row.get("partName"),
            "toolNo": row.get("toolNo"),
            "rmCode": row.get("rmCode"),
            "quantity": quantity,
            "rmConvalKg": rm_conval_kg,
            "inputRmKg": input_rm_kg,
        }
    )


@rm_calculator_bp.get("/bom-customers")
@_require_rept_access
def bom_customers():
    try:
        rows = lw.get_bom_customers()
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({"count": len(rows), "customers": rows})


@rm_calculator_bp.get("/boms")
@_require_rept_access
def boms():
    cust_raw = str(request.args.get("custId") or "").strip()
    cust_id = int(cust_raw) if cust_raw else None
    try:
        rows = lw.get_boms(cust_id)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({"count": len(rows), "boms": rows})


def _compute_rollup_from_request():
    data = request.get_json(silent=True) or {}
    lines, err = parse_rollup_lines(data.get("lines"))
    if err:
        return None, (jsonify({"error": err}), 400)
    try:
        bom_lines, direct_parts = expand_rollup_entries(lines)
        payload = rollup_bom_quantities(
            bom_lines,
            part_conval_row,
            direct_parts=direct_parts,
        )
    except LookupError as exc:
        return None, (jsonify({"error": str(exc)}), 404)
    except ValueError as exc:
        return None, (jsonify({"error": str(exc)}), 400)
    except Exception as exc:
        return None, (jsonify({"error": str(exc)}), 500)
    return payload, None


@rm_calculator_bp.post("/bom-rollup")
@_require_rept_access
def bom_rollup():
    payload, err_response = _compute_rollup_from_request()
    if err_response is not None:
        return err_response
    return jsonify(payload)


@rm_calculator_bp.post("/bom-rollup/export")
@_require_rept_access
def bom_rollup_export():
    payload, err_response = _compute_rollup_from_request()
    if err_response is not None:
        return err_response
    try:
        return build_bom_rollup_excel(payload)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@rm_calculator_bp.get("/bom-sets")
@_require_rept_access
def bom_sets_list():
    try:
        rows = bom_sets_store.list_bom_sets()
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({"count": len(rows), "sets": rows})


@rm_calculator_bp.get("/bom-sets/<int:set_id>/export")
@_require_rept_access
def bom_sets_export(set_id: int):
    try:
        payload = bom_sets_store.get_bom_set(set_id)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if not payload:
        return jsonify({"error": "BOM set not found"}), 404
    if not payload.get("lines"):
        return jsonify({"error": "This set has no components to export"}), 400
    try:
        bom_lines, direct_parts = expand_rollup_entries(
            [{"setId": set_id, "quantity": 1}]
        )
        rollup = rollup_bom_quantities(
            bom_lines,
            part_conval_row,
            direct_parts=direct_parts,
        )
        return build_bom_set_excel(payload, rollup)
    except LookupError as exc:
        return jsonify({"error": str(exc)}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@rm_calculator_bp.get("/bom-sets/<int:set_id>")
@_require_rept_access
def bom_sets_get(set_id: int):
    try:
        payload = bom_sets_store.get_bom_set(set_id)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if not payload:
        return jsonify({"error": "BOM set not found"}), 404
    return jsonify(payload)


@rm_calculator_bp.get("/child-parts")
@_require_rept_access
def child_parts():
    query = str(request.args.get("q") or "").strip()
    if len(query) < 1:
        return jsonify({"count": 0, "parts": []})
    cust_raw = str(request.args.get("custId") or "").strip()
    cust_id = None
    if cust_raw:
        try:
            cust_id = int(cust_raw)
        except ValueError:
            return jsonify({"error": "custId is invalid"}), 400
    try:
        rows = bom_sets_store.search_child_parts(query, cust_id=cust_id)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({"count": len(rows), "parts": rows})


@rm_calculator_bp.get("/boms/<bom_id>/explosion")
@_require_rept_access
def bom_explosion(bom_id: str):
    from .bom_requirements import fetch_latest_bom

    meta = fetch_latest_bom(bom_id)
    if not meta:
        return jsonify({"error": "BOM not found or not latest version"}), 404
    try:
        parts = bom_sets_store.explode_bom_lines(bom_id, 1)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    return jsonify({**meta, "parts": parts})


@rm_calculator_bp.post("/bom-sets")
@_require_rept_access
@_require_sets_edit
def bom_sets_create():
    data = request.get_json(silent=True) or {}
    try:
        payload, err = bom_sets_store.create_bom_set(
            data.get("custId"),
            data.get("name"),
        )
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if err:
        status = 404 if "not found" in err.lower() else 400
        return jsonify({"error": err}), status
    return jsonify(payload), 201


@rm_calculator_bp.put("/bom-sets/<int:set_id>")
@_require_rept_access
@_require_sets_edit
def bom_sets_update(set_id: int):
    data = request.get_json(silent=True) or {}
    try:
        payload, err = bom_sets_store.update_bom_set(
            set_id,
            data.get("custId"),
            data.get("name"),
        )
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if err:
        status = 404 if "not found" in err.lower() else 400
        return jsonify({"error": err}), status
    return jsonify(payload)


@rm_calculator_bp.delete("/bom-sets/<int:set_id>")
@_require_rept_access
@_require_sets_edit
def bom_sets_delete(set_id: int):
    try:
        ok, err = bom_sets_store.delete_bom_set(set_id)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if not ok:
        return jsonify({"error": err or "BOM set not found"}), 404
    return jsonify({"ok": True})


@rm_calculator_bp.put("/bom-sets/<int:set_id>/lines")
@_require_rept_access
@_require_sets_edit
def bom_sets_replace_lines(set_id: int):
    data = request.get_json(silent=True) or {}
    try:
        payload, err = bom_sets_store.replace_bom_set_lines(set_id, data.get("lines"))
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500
    if err:
        status = 404 if "not found" in err.lower() else 400
        return jsonify({"error": err}), status
    return jsonify(payload)
