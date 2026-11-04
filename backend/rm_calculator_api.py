"""RM Calculator API — part lookup, Input RM, and BOM child-part rollup."""

from __future__ import annotations

from functools import wraps
from typing import Any, Dict, Optional

from flask import Blueprint, jsonify, request, g

from .auth import api_login_required
from . import rbac
from .db import fetch_one
from .models import get_rm_calculator_part_options
from . import laser_welding as lw
from .bom_requirements import (
    build_bom_rollup_excel,
    parse_rollup_lines,
    rollup_bom_quantities,
)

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
        payload = rollup_bom_quantities(lines, part_conval_row)
    except LookupError as exc:
        return None, (jsonify({"error": str(exc)}), 404)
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
