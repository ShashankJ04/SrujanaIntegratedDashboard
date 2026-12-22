"""Laser welding badge flow (shop-floor /lw).

Start: badge (operator) + a scanned QR → the task is inferred from what was scanned → the
task screen's existing pending draft row, plus one open ``lw_activity`` row with the start time.
Finish: badge again → that operator's open activities → the same submit the hub screen
uses (``inspect_production`` / ``inspect_qa`` / ``inspect_packing``) with the lot, the
operator and the duration filled in, then the activity is closed and its output bins get QRs.

What the scan says → the task:
  supplier return QR (/return/<QD_ID>) or ERP LN lot → Inspection (first step)
  OK bin from Inspection / QA Disposition         → Packing for whitelist parts and FG lots;
                                                     other parts go on to Sub-Assembly /
                                                     Laser Welding through their BOM
  QA bin (QA pieces put aside)                    → QA Disposition
  ip / cl / rw lot bins                           → SA Inspection, LW Cleaning, LW Inspection,
                                                     SA Re-Work, LW Re-Work
  Packed bin (PCK lot)                            → finished goods, nothing to do here

Bin QRs need no table of their own: a bin code names the ``laser_welding_line`` row the step
wrote (or the SA / LW / PCK lot) and is signed like a badge. After Finish, ``lw_activity.line_id``
points at that written line so labels can be printed again.

This module never writes stock, lots or QA itself; those stay in ``laser_welding``.
"""

from __future__ import annotations

import contextlib
import functools
import json
import math
import re
from datetime import date, datetime
from typing import Any, Dict, Iterator, List, Optional, Tuple

import pymysql

from . import laser_welding as lw
from . import lw_floor_steps as steps
from .db import _connect_from_config, _load_db_config, execute, execute_insert, fetch_all, fetch_one

TASK_INSPECTION = "inspection"
TASK_QA = "qa_disposition"
TASK_PACKING = "packing"

TASK_LABELS = {
    TASK_INSPECTION: "Inspection",
    TASK_QA: "QA Disposition",
    TASK_PACKING: "Packing",
    **steps.STEP_LABELS,
}

TASK_LINE_TYPES = {
    TASK_INSPECTION: lw.LINE_PART_INSPECTION,
    TASK_QA: lw.LINE_QA_DISPOSITION,
    TASK_PACKING: lw.LINE_PACKING,
    **steps.STEP_LINE_TYPES,
}

_RETURN_RE = re.compile(r"(?:^|/)return/(\d+)/?$", re.I)
_LOT_PATH_RE = re.compile(r"(?:^|/)lot/(.+?)/?$", re.I)
_BADGE_RE = re.compile(r"(?:^|/)badge/([^/?#\s]+)/?$", re.I)
_BADGE_CODE_RE = re.compile(r"^(\d+)-([A-Z2-7]{10})$", re.I)
_LN_BARE_RE = re.compile(r"^LN/[^/\s]+/[^/\s]+/[^/\s]+$", re.I)
_BIN_RE = re.compile(r"(?:^|/)lwbin/([^/?#\s]+)/?$", re.I)
_BIN_CODE_RE = re.compile(r"^(ok|qa|pk|ip|cl|rw)-(\d+)-([A-Z2-7]{10})$", re.I)

BIN_OK = "ok"
BIN_QA = "qa"
BIN_PACKED = "pk"
BIN_INSPECT = steps.BIN_INSPECT
BIN_CLEAN = steps.BIN_CLEAN
BIN_REWORK = steps.BIN_REWORK
LOT_BIN_KINDS = {BIN_PACKED, BIN_INSPECT, BIN_CLEAN, BIN_REWORK}

# Activities whose stock write has committed count toward bin and QA-tag quantities,
# even if the activity row has not been closed yet.
_POSTED_ACTIVITY = (
    "(a.status = 'done' OR (a.status = 'open' AND a.finish_state IN ('welded', 'inspecting', 'posted')))"
)
_LOCK_WAIT_SECONDS = 20
_INTERRUPTED = (
    "This finish was interrupted while it was being saved. "
    "Check the laser welding records for this lot before doing anything else with this task."
)


@contextlib.contextmanager
def lw_floor_lock() -> Iterator[None]:
    """Serialize /lw Start, Finish and Cancel across threads and server processes.

    The lock lives on its own connection, so the pooled connections used by the
    stock writes are free and row updates on lw_activity are not blocked by it.
    MySQL releases the lock if that connection drops.
    """
    cfg = _load_db_config()
    name = f"lw_floor_mutations:{cfg.db}"[:64]
    conn = _connect_from_config(cfg)
    acquired = False
    try:
        conn.autocommit(True)
        with conn.cursor() as cursor:
            cursor.execute("SELECT GET_LOCK(%s, %s) AS got", (name, _LOCK_WAIT_SECONDS))
            row = cursor.fetchone() or {}
            acquired = row.get("got") == 1
        if not acquired:
            raise ValueError("Another laser welding entry is still being saved. Try again in a moment.")
        yield
    finally:
        try:
            if acquired:
                with conn.cursor() as cursor:
                    cursor.execute("SELECT RELEASE_LOCK(%s)", (name,))
        except Exception:  # noqa: BLE001 - closing the connection releases the lock
            pass
        finally:
            conn.close()


def _serialized(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with lw_floor_lock():
            return fn(*args, **kwargs)

    return wrapper


def _json_default(value: Any) -> Any:
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", "replace")
    try:
        return float(value)
    except (TypeError, ValueError):
        return str(value)


def _save_finish_progress(activity_id: int, state: Optional[str], payload: Optional[Dict[str, Any]] = None) -> None:
    execute(
        "UPDATE lw_activity SET finish_state = %s, finish_payload = %s WHERE activity_id = %s",
        (
            state,
            json.dumps(payload, default=_json_default) if payload is not None else None,
            int(activity_id),
        ),
    )


def _load_finish_progress(row: Dict[str, Any]) -> Dict[str, Any]:
    raw = row.get("finish_payload")
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


# ── Badges ──────────────────────────────────────────────────────────────────
#
# A badge QR carries "<OP_ID>-<signature>". The signature is an HMAC of the operator id
# with a server-side secret, so a badge cannot be made up by typing another operator's id.
# Who may use a badge stays on the ERP ``operators`` table (OP_ACTIVEYN, OP_OTID = 3);
# nothing is stored for badges. Changing LW_BADGE_SECRET invalidates every printed badge.


def _badge_secret() -> bytes:
    from flask import current_app, has_app_context

    secret = ""
    if has_app_context():
        cfg = current_app.config
        secret = str(cfg.get("LW_BADGE_SECRET") or cfg.get("JWT_SECRET") or "")
    if not secret:
        import os

        secret = os.environ.get("LW_BADGE_SECRET") or os.environ.get("JWT_SECRET") or ""
    if not secret:
        raise ValueError("Badge secret is not configured")
    return secret.encode("utf-8")


def _sign(message: str) -> str:
    import base64
    import hashlib
    import hmac

    digest = hmac.new(_badge_secret(), message.encode(), hashlib.sha256).digest()
    return base64.b32encode(digest).decode("ascii")[:10]


def _badge_signature(operator_id: int) -> str:
    return _sign(f"lw-badge:{int(operator_id)}")


def badge_code(operator_id: int) -> str:
    return f"{int(operator_id)}-{_badge_signature(operator_id)}"


def build_badge_path(operator_id: int) -> str:
    return f"/badge/{badge_code(operator_id)}"


def build_badge_scan_url(config: Any, operator_id: int) -> str:
    from .dpr_qr_util import get_app_port_for_qr, get_machine_ip_for_qr

    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    return f"http://{host}:{port}{build_badge_path(operator_id)}"


def _legacy_badges_allowed() -> bool:
    from flask import current_app, has_app_context

    if has_app_context():
        return bool(current_app.config.get("LW_BADGE_ALLOW_LEGACY"))
    return False


def verify_badge_code(raw: Any) -> int:
    """A badge code or scanned badge URL → the operator id, or ValueError if it is not genuine."""
    import hmac

    text = str(raw or "").strip()
    path = re.sub(r"^[a-z]+://[^/]+", "", text, flags=re.I).split("?", 1)[0].split("#", 1)[0]
    m = _BADGE_RE.search(path)
    code = m.group(1) if m else text
    cm = _BADGE_CODE_RE.match(code)
    if cm:
        oid = int(cm.group(1))
        if hmac.compare_digest(cm.group(2).upper(), _badge_signature(oid)):
            return oid
        raise ValueError("Badge not recognised — reprint it from Print operator badges")
    if code.isdigit() and _legacy_badges_allowed():
        return int(code)
    raise ValueError("Badge not recognised — reprint it from Print operator badges")


def parse_badge(raw: Any) -> Optional[str]:
    """The badge code in a scanned value, or None when it is not a badge (not verified here)."""
    text = str(raw or "").strip()
    if not text:
        return None
    path = re.sub(r"^[a-z]+://[^/]+", "", text, flags=re.I).split("?", 1)[0].split("#", 1)[0]
    m = _BADGE_RE.search(path)
    return m.group(1) if m else None


def get_badge_operator(badge: Any) -> Dict[str, Any]:
    """A badge code → the active laser welding operator it belongs to."""
    row = lw._fetch_operator(verify_badge_code(badge))
    if not row:
        raise ValueError("Badge not recognised — not an active laser welding operator")
    return _badge_operator_out(row)


def get_operator_for_badge_print(operator_id: Any) -> Dict[str, Any]:
    row = lw._fetch_operator(operator_id)
    if not row:
        raise ValueError("Not an active laser welding operator")
    return _badge_operator_out(row)


def _badge_operator_out(row: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": int(row["id"]),
        "ecno": str(row.get("ecno") or ""),
        "name": str(row.get("name") or ""),
        "label": lw._operator_label(row),
    }


def list_badge_operators() -> List[Dict[str, Any]]:
    out = []
    for op in lw.get_operators():
        oid = int(op["id"])
        out.append({**op, "badgePath": build_badge_path(oid)})
    return out


# ── Bin QRs ──────────────────────────────────────────────────────────────────
#
# "<kind>-<ref>-<signature>": kind ok / qa → ref is the laser_welding_line the step wrote;
# kind pk / ip / cl / rw → ref is the laser_welding_lot. The quantities on the label are
# what that step put in the bin; the task the scan opens always works on the lot's current
# quantities.

_BIN_KIND_LABEL = {
    BIN_OK: "OK",
    BIN_QA: "QA hold",
    BIN_PACKED: "Packed",
    BIN_INSPECT: "To inspect",
    BIN_CLEAN: "To clean",
    BIN_REWORK: "Rework",
}

_BIN_NEXT = {
    BIN_QA: "QA Disposition",
    BIN_PACKED: "Finished goods",
    BIN_INSPECT: "Inspection",
    BIN_CLEAN: "LW Cleaning",
    BIN_REWORK: "Re-Work",
}


def bin_code(kind: str, ref: int) -> str:
    kind = str(kind).lower()
    return f"{kind}-{int(ref)}-{_sign(f'lw-bin:{kind}:{int(ref)}')}"


def build_bin_path(code: str) -> str:
    return f"/lwbin/{code}"


def build_bin_scan_url(config: Any, code: str) -> str:
    from .dpr_qr_util import get_app_port_for_qr, get_machine_ip_for_qr

    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    return f"http://{host}:{port}{build_bin_path(code)}"


def parse_bin(raw: Any) -> Optional[str]:
    """The bin code in a scanned value (URL, path or bare code), or None (not verified here)."""
    text = str(raw or "").strip()
    if not text:
        return None
    path = _clean_path(text)
    m = _BIN_RE.search(path)
    code = m.group(1) if m else text
    return code if _BIN_CODE_RE.match(code) else None


def verify_bin_code(raw: Any) -> Tuple[str, int]:
    import hmac

    code = parse_bin(raw)
    cm = _BIN_CODE_RE.match(code or "")
    if not cm:
        raise ValueError("Not a laser welding bin QR")
    kind, ref, sig = cm.group(1).lower(), int(cm.group(2)), cm.group(3).upper()
    if not hmac.compare_digest(sig, _sign(f"lw-bin:{kind}:{ref}")):
        raise ValueError("Bin label not recognised — print it again from the activity")
    return kind, ref


def _ok_qty_of_line(line: Dict[str, Any]) -> int:
    lt = str(line.get("line_type") or "")
    if lt == lw.LINE_QA_DISPOSITION:
        return int(line.get("qa_qty") or 0)  # QA passed is stored in qa_qty on this line
    if lt in (lw.LINE_PART_INSPECTION, lw.LINE_ASSEMBLY_INSPECTION):
        return max(0, int(line.get("inspected_qty") or 0) - int(line.get("qa_qty") or 0) - int(line.get("scrap_qty") or 0))
    return 0


def _qa_qty_of_line(line: Dict[str, Any]) -> int:
    # Packing and SA / LW Inspection keep QA pieces in laser welding (lot total_qa).
    # Child-part Inspection's QA pieces go back to the ERP's QA segregation, so they get no LW bin.
    if str(line.get("line_type") or "") in (lw.LINE_PACKING, lw.LINE_ASSEMBLY_INSPECTION):
        return int(line.get("qa_qty") or 0)
    return 0


def _ok_bin_next(part: str, lot: Optional[Dict[str, Any]] = None) -> str:
    if lot and steps.is_fg_lot(lot):
        return "Packing"
    if lot and steps.is_sa_lot(lot):
        return "Laser Welding"
    return "Packing" if lw._is_part_inspection_part(part) else "Sub-Assembly / Laser Welding"


# The step that filled a bin, as printed in the tag's "Process" row.
_LINE_PROCESS = {
    lw.LINE_PART_INSPECTION: "Part Inspection",
    lw.LINE_ASSEMBLY_INSPECTION: "Assembly Inspection",
    lw.LINE_ASSEMBLY_CLEANING: "Assembly Cleaning",
    lw.LINE_WELDING_CONSUME: "Laser Welding",
    lw.LINE_WELDING_REWORK: "Laser Welding Rework",
    lw.LINE_REWORK: "Rework",
    lw.LINE_SUB_ASSEMBLY_CONSUME: "Sub-Assembly",
    lw.LINE_SUB_ASSEMBLY_REWORK: "Sub-Assembly Rework",
    lw.LINE_QA_DISPOSITION: "QA Disposition",
    lw.LINE_PACKING: "Packing",
}


def _process_of_line(line_type: Any, lot: Optional[Dict[str, Any]] = None) -> str:
    t = str(line_type or "").strip()
    if t == lw.LINE_ASSEMBLY_INSPECTION:
        return "SA Inspection" if lot and steps.is_sa_lot(lot) else "LW Inspection"
    return _LINE_PROCESS.get(t) or t.replace("_", " ")


def _display_part_name(part: str, lot: Optional[Dict[str, Any]] = None) -> str:
    """Component name, otherwise the BOM or sub-assembly name. A name that is only the part number is ignored."""
    part = str(part or "").strip()
    if not part:
        return ""
    name = lw._part_inspection_display_name(part) or ""
    if name and name != part:
        return name
    if lot:
        # An SA lot's BOM name is the finished assembly. The lot's own product name is the sub-assembly.
        keys = ("product_name",) if steps.is_sa_lot(lot) else ("bom_name", "product_name")
        for key in keys:
            lot_name = str(lot.get(key) or "").strip()
            if lot_name and lot_name != part:
                return lot_name
    bom = fetch_one(
        """
        SELECT TRIM(product_name) AS product_name
        FROM bom
        WHERE TRIM(bom_no) = %s AND is_latest_version = 'Y'
        ORDER BY bom_id DESC
        LIMIT 1
        """,
        (part,),
    )
    bom_name = str((bom or {}).get("product_name") or "").strip()
    if bom_name and bom_name != part:
        return bom_name
    sa = fetch_one(
        """
        SELECT TRIM(PART_NAME) AS part_name
        FROM bom_lin_item
        WHERE TRIM(PART_NO) = %s AND TRIM(COALESCE(PART_NAME, '')) <> ''
        LIMIT 1
        """,
        (part,),
    )
    return str((sa or {}).get("part_name") or "").strip()


def _bin_out(kind: str, ref: int, *, part: str, part_name: str, lot_no: str, lot_id: int,
             qty: int, work_date: Any, operator_names: str = "", tag_id: Optional[int] = None,
             process: str = "", next_step: str = "", lot: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    code = bin_code(kind, ref)
    return {
        "process": process,
        "tagId": tag_id,
        "code": code,
        "path": build_bin_path(code),
        "kind": kind,
        "kindLabel": _BIN_KIND_LABEL[kind],
        "next": next_step or (_ok_bin_next(part, lot) if kind == BIN_OK else _BIN_NEXT[kind]),
        "partNo": part,
        "partName": part_name,
        "lotNo": lot_no,
        "lotId": lot_id,
        "qty": int(qty),
        "workDate": _iso(work_date),
        "operators": operator_names,
    }


_LINE_WITH_LOT = """
    SELECT ln.line_id, ln.line_type, ln.lot_id, ln.part_number, ln.inspected_qty, ln.qa_qty,
           ln.scrap_qty, ln.rework_qty, ln.production_date, ln.operator_ids, l.new_lot_no, l.part_number AS lot_part
    FROM laser_welding_line ln
    JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
"""


def _tag_of_line(line_id: int) -> Optional[int]:
    row = fetch_one(
        "SELECT qd_id, task FROM lw_activity WHERE line_id = %s AND status = 'done' LIMIT 1",
        (int(line_id),),
    )
    if not row or not row.get("qd_id"):
        return None
    # Step bins trace to the assembly, not the child part's inspection tag copied onto the activity.
    if str(row.get("task") or "") not in (TASK_INSPECTION, TASK_QA, TASK_PACKING):
        return None
    return int(row["qd_id"])


def _bins_from_line(line: Dict[str, Any]) -> List[Dict[str, Any]]:
    part = str(line.get("lot_part") or line.get("part_number") or "").strip()
    lot = steps._lot(line.get("lot_id"))
    common = {
        "tag_id": _tag_of_line(int(line["line_id"])),
        "part": part,
        "part_name": _display_part_name(part, lot),
        "lot_no": str(line.get("new_lot_no") or ""),
        "lot_id": int(line["lot_id"]),
        "work_date": line.get("production_date"),
        "operator_names": lw._fetch_operators_csv(line.get("operator_ids") or ""),
        "process": _process_of_line(line.get("line_type"), lot),
        "lot": lot,
    }
    out = []
    ok = _ok_qty_of_line(line)
    if ok > 0:
        out.append(_bin_out(BIN_OK, int(line["line_id"]), qty=ok, **common))
    qa = _qa_qty_of_line(line)
    if qa > 0:
        out.append(_bin_out(BIN_QA, int(line["line_id"]), qty=qa, **common))
    return out


def _packed_bin(lot: Dict[str, Any], tag_id: Optional[int] = None,
                operator_names: str = "") -> Optional[Dict[str, Any]]:
    if not lot or not lot.get("lot_id"):
        return None
    part = str(lot.get("part_number") or "").strip()
    product_name = str(lot.get("product_name") or "").strip()
    return _bin_out(
        BIN_PACKED, int(lot["lot_id"]), part=part,
        part_name=(product_name if product_name and product_name != part else "") or _display_part_name(part, lot),
        lot_no=str(lot.get("new_lot_no") or ""), lot_id=int(lot["lot_id"]),
        qty=int(lot.get("total_okayed") or 0), work_date=lot.get("work_date"), tag_id=tag_id,
        operator_names=operator_names, process=_LINE_PROCESS[lw.LINE_PACKING],
    )


def _lot_kind_bin(kind: str, lot: Dict[str, Any], tag_id: Optional[int] = None,
                  process: str = "", next_step: str = "") -> Optional[Dict[str, Any]]:
    if not lot or not lot.get("lot_id"):
        return None
    qty = steps.lot_bin_qty(kind, lot)
    if qty <= 0:
        pending = {
            BIN_INSPECT: int(lot.get("inspection_pending") or 0),
            BIN_CLEAN: int(lot.get("cleaning_pending") or 0),
            BIN_REWORK: int(lot.get("rework_pending") or 0),
        }.get(kind, 0)
        qty = pending
    if qty <= 0:
        return None
    part = str(lot.get("part_number") or "").strip()
    if not next_step:
        if kind == BIN_INSPECT:
            next_step = "SA Inspection" if steps.is_sa_lot(lot) else "LW Inspection"
        elif kind == BIN_CLEAN:
            next_step = "LW Cleaning"
        elif kind == BIN_REWORK:
            next_step = "SA Re-Work" if steps.is_sa_lot(lot) else "LW Re-Work"
    product_name = str(lot.get("product_name") or "").strip()
    return _bin_out(
        kind, int(lot["lot_id"]), part=part,
        part_name=(product_name if product_name and product_name != part else "") or _display_part_name(part, lot),
        lot_no=str(lot.get("new_lot_no") or ""), lot_id=int(lot["lot_id"]),
        qty=qty, work_date=lot.get("work_date"), tag_id=tag_id,
        process=process, next_step=next_step,
    )


def _make_step_bin(kind: str, ref: int, *, qty: int, next_step: str = "", **common: Any) -> Dict[str, Any]:
    return _bin_out(kind, ref, qty=qty, next_step=next_step, **common)


def _step_output_qty(row: Dict[str, Any], line: Optional[Dict[str, Any]]) -> int:
    """Parent pieces this finished step put into its output bin."""
    saved = _load_finish_progress(row)
    task = str(row.get("task") or "")
    if task in steps.CONSUME_TASKS:
        qty = int(saved.get("inspectedQty") or saved.get("qty") or 0)
        return max(0, qty - int(saved.get("parentQa") or 0) - int(saved.get("parentScrap") or 0))
    if saved.get("inspectedQty") is not None:
        return max(0, int(saved.get("inspectedQty") or 0))
    if line:
        return max(0, int(line.get("inspected_qty") or 0))
    return 0


def _inspect_leftover(row: Dict[str, Any]) -> int:
    """Pieces left in the inspect bin this inspection scanned, as of this step."""
    task = str(row.get("task") or "")
    if task not in (steps.TASK_SA_INSPECTION, steps.TASK_LW_INSPECTION):
        return 0
    lot_id = int(row.get("target_lot_id") or 0)
    scan = str(row.get("scan_code") or "")
    ended = row.get("ended_at")
    if not lot_id or not scan.startswith("/lwbin/") or not ended:
        return 0
    fill_tasks = (
        (steps.TASK_SUB_ASSEMBLY, steps.TASK_SA_REWORK)
        if task == steps.TASK_SA_INSPECTION
        else (steps.TASK_LW_CLEANING,)
    )
    marks = ", ".join(["%s"] * len(fill_tasks))
    fillers = fetch_all(
        f"""
        SELECT line_id, finish_payload, task
        FROM lw_activity
        WHERE status = 'done' AND target_lot_id = %s AND task IN ({marks}) AND ended_at <= %s
        """,
        (lot_id, *fill_tasks, ended),
    ) or []
    filled = 0
    for filler in fillers:
        line = None
        if str(filler.get("task") or "") == steps.TASK_LW_CLEANING and filler.get("line_id"):
            line = fetch_one(
                "SELECT inspected_qty FROM laser_welding_line WHERE line_id = %s",
                (int(filler["line_id"]),),
            )
        filled += _step_output_qty(filler, line)
    consumed = 0
    for done in fetch_all(
        """
        SELECT finish_payload
        FROM lw_activity
        WHERE status = 'done' AND scan_code = %s AND task = %s AND ended_at <= %s
        """,
        (scan, task, ended),
    ) or []:
        consumed += int(_load_finish_progress(done).get("inspectedQty") or 0)
    return max(0, filled - consumed)


def bins_for_activity(row: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Output bins of a finished activity (empty while it is open)."""
    if row.get("status") != "done":
        return []
    task = str(row.get("task") or "")
    tag_id = int(row["qd_id"]) if row.get("qd_id") else None
    if task in steps.STEP_TASKS:
        lot_id = int(row.get("target_lot_id") or 0)
        line = fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (int(row["line_id"]),)) if row.get("line_id") else None
        if not lot_id and line:
            lot_id = int(line.get("lot_id") or 0)
        # Output bins of these steps are not the child inspection tag.
        return steps.bins_after_finish(
            task, lot_id, line, None, _make_step_bin,
            produced_qty=_step_output_qty(row, line),
            leftover_qty=_inspect_leftover(row),
        )
    if not row.get("line_id"):
        return []
    line = fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (int(row["line_id"]),))
    out = _bins_from_line(line) if line else []
    ref = str(row.get("result_ref") or "")
    operator_names = str(row.get("operator_name") or "")
    if not operator_names and line:
        operator_names = lw._fetch_operators_csv(line.get("operator_ids") or "")
    if task == TASK_PACKING and ref.upper().startswith("PCK/"):
        pk = _packed_bin(
            fetch_one("SELECT * FROM laser_welding_lot WHERE new_lot_no = %s", (ref,)) or {},
            tag_id,
            operator_names,
        )
        if pk:
            out.append(pk)
    if task == TASK_QA and line:
        lot = steps._lot(line.get("lot_id"))
        rework = int(line.get("rework_qty") or 0)
        if lot and rework > 0 and (steps.is_sa_lot(lot) or steps.is_fg_lot(lot)):
            part = str(lot.get("part_number") or "").strip()
            out.append(_bin_out(
                BIN_REWORK, int(lot["lot_id"]), part=part,
                part_name=_display_part_name(part, lot),
                lot_no=str(lot.get("new_lot_no") or ""), lot_id=int(lot["lot_id"]),
                qty=rework, work_date=line.get("production_date") or lot.get("work_date"),
                operator_names=lw._fetch_operators_csv(line.get("operator_ids") or "") or operator_names,
                tag_id=tag_id, process="QA Disposition",
                next_step="SA Re-Work" if steps.is_sa_lot(lot) else "LW Re-Work",
                lot=lot,
            ))
    return out


_CONSUME_LINE_TYPES = (
    lw.LINE_SUB_ASSEMBLY_CONSUME,
    lw.LINE_SUB_ASSEMBLY_REWORK,
    lw.LINE_WELDING_CONSUME,
    lw.LINE_WELDING_REWORK,
)


def _consume_parent_qa_scrap(line: Dict[str, Any]) -> Tuple[int, int]:
    """Parent QA / scrap written just after a Sub-Assembly or Laser Welding consume line."""
    lot_id = int(line.get("lot_id") or 0)
    line_id = int(line.get("line_id") or 0)
    if not lot_id or not line_id:
        return 0, 0
    row = fetch_one(
        """
        SELECT inspected_qty, qa_qty, scrap_qty
        FROM laser_welding_line
        WHERE lot_id = %s AND line_type = %s AND line_id > %s
        ORDER BY line_id ASC
        LIMIT 1
        """,
        (lot_id, lw.LINE_ASSEMBLY_INSPECTION, line_id),
    )
    if not row:
        return 0, 0
    qa = int(row.get("qa_qty") or 0)
    scrap = int(row.get("scrap_qty") or 0)
    # apply_weld_inspection records only the rejected pieces: inspected = QA + scrap.
    if int(row.get("inspected_qty") or 0) != qa + scrap:
        return 0, 0
    return qa, scrap


def _print_qtys(line: Optional[Dict[str, Any]]) -> Dict[str, int]:
    """Inspected / OK / QA / scrap of the step that filled a bin, for the printed tag."""
    empty = {"inspectedQty": 0, "okQty": 0, "qaQty": 0, "scrapQty": 0, "reworkQty": 0}
    if not line:
        return empty
    insp = int(line.get("inspected_qty") or 0)
    qa = int(line.get("qa_qty") or 0)
    scrap = int(line.get("scrap_qty") or 0)
    lt = str(line.get("line_type") or "")
    if lt == lw.LINE_QA_DISPOSITION:
        # On this line qa_qty holds the pieces that passed.
        return {
            "inspectedQty": insp, "okQty": qa, "qaQty": 0, "scrapQty": scrap,
            "reworkQty": int(line.get("rework_qty") or 0),
        }
    if lt in _CONSUME_LINE_TYPES:
        qa, scrap = _consume_parent_qa_scrap(line)
    return {
        "inspectedQty": insp,
        "okQty": max(0, insp - qa - scrap),
        "qaQty": qa,
        "scrapQty": scrap,
        "reworkQty": 0,
    }


def _activity_print_qtys(row: Dict[str, Any], line: Optional[Dict[str, Any]]) -> Dict[str, int]:
    """Tag quantities for the step that filled the bin. Consume steps use the parent quantity."""
    if str(row.get("task") or "") in steps.CONSUME_TASKS:
        q = _event_qty(str(row["task"]), line, row)
        return {
            "inspectedQty": int(q.get("in") or 0),
            "okQty": int(q.get("ok") or 0),
            "qaQty": int(q.get("qa") or 0),
            "scrapQty": int(q.get("scrap") or 0),
            "reworkQty": 0,
        }
    return _print_qtys(line)


def _source_line_for_print(b: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    kind, ref = verify_bin_code(b.get("code"))
    if kind in (BIN_OK, BIN_QA):
        return fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (int(ref),))
    if kind == BIN_PACKED:
        src = fetch_one(
            "SELECT line_id FROM lw_activity WHERE task = %s AND result_ref = %s AND status = 'done'"
            " ORDER BY activity_id DESC LIMIT 1",
            (TASK_PACKING, str(b.get("lotNo") or "")),
        )
    else:
        src = _activity_that_made_lot_bin(b)
    if not src or not src.get("line_id"):
        return None
    return fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (int(src["line_id"]),))


def _with_print_qtys(b: Dict[str, Any], line: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {**b, **_print_qtys(line if line is not None else _source_line_for_print(b))}


def get_bin_for_print(code: str) -> Dict[str, Any]:
    kind, ref = verify_bin_code(code)
    line = None
    src = None
    if kind == BIN_PACKED:
        lot = fetch_one("SELECT * FROM laser_welding_lot WHERE lot_id = %s", (ref,)) or {}
        src = fetch_one(
            _ACTIVITY_SELECT + " WHERE a.task = %s AND a.result_ref = %s AND a.status = 'done'"
            " ORDER BY a.activity_id DESC LIMIT 1",
            (TASK_PACKING, lot.get("new_lot_no") or ""),
        ) if lot else None
        b = _packed_bin(
            lot,
            int(src["qd_id"]) if src and src.get("qd_id") else None,
            str((src or {}).get("operator_name") or ""),
        )
    elif kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK):
        lot = steps._lot(ref) or {}
        b = _lot_kind_bin(kind, lot)
        if b:
            src = _activity_that_made_lot_bin(b)
    else:
        line = fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (ref,))
        b = next((x for x in (_bins_from_line(line) if line else []) if x["kind"] == kind), None)
        if not b and line and kind == BIN_QA:
            # Parent QA written by apply_weld_inspection sits on an Assembly_Inspection line.
            b = next((x for x in _bins_from_line(line) if x["kind"] == kind), None)
    if not b:
        raise ValueError("That bin no longer exists")
    if src:
        if not b.get("operators"):
            b = {**b, "operators": str(src.get("operator_name") or "")}
        if kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK) and not b.get("process"):
            b = {**b, "process": TASK_LABELS.get(str(src.get("task") or ""), str(src.get("task") or ""))}
        src_line = _lines_by_id([src.get("line_id")]).get(int(src.get("line_id") or 0))
        return {**b, **_activity_print_qtys(src, src_line or line)}
    return _with_print_qtys(b, line)


def resolve_bin(raw: Any) -> Dict[str, Any]:
    """A scanned bin QR → the lot it holds, in the same shape as ``resolve_lot_code``."""
    kind, ref = verify_bin_code(raw)
    b = get_bin_for_print(bin_code(kind, ref))
    return {
        "code": b["path"],
        "kind": "bin",
        "binKind": kind,
        "binLabel": b["kindLabel"],
        "binQty": b["qty"],
        "binRemaining": bin_remaining(b["path"], kind, b["qty"]),
        "lotId": b["lotId"],
        "qdId": b.get("tagId"),
        "lotNo": b["lotNo"],
        "partNo": b["partNo"],
        "partName": b["partName"],
        "supplierId": None,
        "supplierName": "",
        "plantId": None,
    }


# ── Lot codes → part + lot ───────────────────────────────────────────────────


def _clean_path(text: str) -> str:
    path = re.sub(r"^[a-z]+://[^/]+", "", text, flags=re.I)
    return path.split("?", 1)[0].split("#", 1)[0]


def resolve_lot_code(raw: Any) -> Dict[str, Any]:
    """A scanned QA tag (/return/<QD_ID>, or its number typed) or an LW bin tag → the lot it holds.

    Lot numbers are not accepted: work is always booked against the bin's tag, so the tag
    can carry its history and what is left in it.
    """
    from urllib.parse import unquote

    text = unquote(str(raw or "").strip())
    if not text:
        raise ValueError("Scan the bin's QA tag")
    if parse_badge(text) is not None:
        raise ValueError("That is a badge. Scan the bin's QA tag next.")
    if parse_bin(text) is not None:
        return resolve_bin(text)
    path = _clean_path(text)

    m = _RETURN_RE.search(path)
    if m or text.isdigit():
        qd_id = int(m.group(1)) if m else int(text)
        from .inward_dc import get_return_receipt

        rec = get_return_receipt(qd_id)
        lot_no = str(rec.get("lotNo") or "").strip()
        if not lot_no:
            raise ValueError(f"QA tag {qd_id} has no lot number")
        return {
            "code": f"/return/{qd_id}",
            "kind": "return",
            "qdId": qd_id,
            "tagQty": int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0),
            "lotNo": lot_no,
            "partNo": str(rec.get("partNo") or "").strip(),
            "partName": str(rec.get("partName") or "").strip(),
            "supplierId": int(rec.get("supplierId") or 0) or None,
            "supplierName": str(rec.get("supplierName") or "").strip(),
            "plantId": int(rec.get("deliverPlantId") or rec.get("plantId") or 0) or None,
        }

    if _LOT_PATH_RE.search(path) or _LN_BARE_RE.match(text) or re.match(r"^(LN|SA|LW|PCK)/", text, re.I):
        raise ValueError("Lot numbers are not used here. Scan the QA tag on the bin.")
    raise ValueError("That is not a QA tag. Scan the QA tag on the bin.")


# ── QA tag log ───────────────────────────────────────────────────────────────
#
# Every activity started from a QA tag, or from a bin that came out of it, keeps that tag's
# id in lw_activity.qd_id. The tag's log and what is left on it are read from there.


def _lines_by_id(line_ids: List[int]) -> Dict[int, Dict[str, Any]]:
    ids = sorted({int(i) for i in line_ids if i})
    if not ids:
        return {}
    marks = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"SELECT line_id, lot_id, line_type, inspected_qty, qa_qty, scrap_qty, rework_qty"
        f" FROM laser_welding_line WHERE line_id IN ({marks})",
        tuple(ids),
    )
    return {int(r["line_id"]): r for r in rows}


def _event_qty(task: str, line: Optional[Dict[str, Any]], row: Optional[Dict[str, Any]] = None) -> Dict[str, int]:
    if task in steps.CONSUME_TASKS and row:
        saved = _load_finish_progress(row)
        qty = int(saved.get("inspectedQty") or saved.get("qty") or 0)
        if qty:
            qa = int(saved.get("parentQa") or 0)
            scrap = int(saved.get("parentScrap") or 0)
            return {"in": qty, "ok": max(0, qty - qa - scrap), "qa": qa, "scrap": scrap}
    if not line:
        return {}
    insp = int(line.get("inspected_qty") or 0)
    qa = int(line.get("qa_qty") or 0)
    scrap = int(line.get("scrap_qty") or 0)
    if task == TASK_QA:  # qa_qty holds the passed pieces on this line
        return {"in": insp, "ok": qa, "scrap": scrap, "rework": int(line.get("rework_qty") or 0)}
    if task in steps.CONSUME_TASKS:
        return {"in": insp, "ok": max(0, insp - qa - scrap), "qa": qa, "scrap": scrap}
    return {"in": insp, "ok": max(0, insp - qa - scrap), "qa": qa, "scrap": scrap}


def tag_log(qd_id: int, tag_qty: int) -> Dict[str, Any]:
    """What happened to a QA tag in laser welding, oldest first, and what is left to inspect."""
    rows = fetch_all(
        _ACTIVITY_SELECT + " WHERE a.qd_id = %s ORDER BY a.started_at, a.activity_id",
        (int(qd_id),),
    )
    lines = _lines_by_id([
        r.get("line_id") for r in rows
        if r.get("status") == "done" or r.get("finish_state") in ("welded", "inspecting", "posted")
    ])
    events = []
    inspected = 0
    in_progress = 0
    for r in rows:
        if r.get("status") == "cancelled":
            continue
        posted = r.get("status") == "done" or (
            r.get("status") == "open" and r.get("finish_state") in ("welded", "inspecting", "posted")
        )
        line = lines.get(int(r.get("line_id") or 0)) if posted else None
        if posted and (not line or line.get("lot_id") is None):
            saved = _load_finish_progress(r)
            if saved.get("inspectedQty") is not None:
                line = {"inspected_qty": int(saved.get("inspectedQty") or 0), "qa_qty": 0, "scrap_qty": 0, "lot_id": 1}
        q = _event_qty(str(r["task"]), line, r)
        if r["task"] == TASK_INSPECTION:
            if posted:
                inspected += q.get("in", 0)
            else:
                in_progress += 1
        events.append({
            "activityId": int(r["activity_id"]),
            "task": r["task"],
            "taskLabel": TASK_LABELS.get(str(r["task"]), str(r["task"])),
            "status": r.get("status"),
            "operatorName": str(r.get("operator_name") or ""),
            "startedAt": _iso(r.get("started_at")),
            "endedAt": _iso(r.get("ended_at")),
            "minutes": r.get("duration_minutes"),
            "fromBin": str(r.get("scan_code") or "").startswith("/lwbin/"),
            "resultRef": r.get("result_ref") or "",
            **q,
        })
    return {
        "qdId": int(qd_id),
        "qty": int(tag_qty),
        "inspected": inspected,
        "remaining": max(0, int(tag_qty) - inspected),
        "inspecting": in_progress,
        "events": events,
    }


def tag_track(qd_id: int, tag_qty: int) -> Optional[Dict[str, Any]]:
    """For /track: a QA tag's laser welding log plus the bins its pieces went into.

    None when laser welding never touched the tag (one indexed query, so /track stays fast).
    """
    if not fetch_one("SELECT 1 AS x FROM lw_activity WHERE qd_id = %s LIMIT 1", (int(qd_id),)):
        return None
    log = tag_log(int(qd_id), int(tag_qty))
    bins = []
    for e in log["events"]:
        if e["status"] != "done":
            continue
        for b in activity_bins(int(e["activityId"])):
            left = int(b["qty"]) if b["kind"] == BIN_PACKED else bin_remaining(b["path"], b["kind"], int(b["qty"]))
            bins.append({**b, "remaining": left, "fromTask": e["taskLabel"]})
    log["bins"] = bins
    return log


def bin_remaining(bin_path: str, kind: str, qty: int) -> int:
    """Pieces still in a bin: its label qty less what finished tasks took out of it."""
    consumed = steps.consumed_from_bin(bin_path)
    if consumed:
        if kind == BIN_QA:
            return 0
        return max(0, int(qty) - consumed)
    rows = fetch_all(
        "SELECT task, line_id, finish_payload FROM lw_activity a WHERE scan_code = %s AND " + _POSTED_ACTIVITY,
        (bin_path,),
    )
    if not rows:
        if kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK):
            try:
                kind2, ref = verify_bin_code(bin_path)
                lot = steps._lot(ref) or {}
                pending = {
                    BIN_INSPECT: int(lot.get("inspection_pending") or 0),
                    BIN_CLEAN: int(lot.get("cleaning_pending") or 0),
                    BIN_REWORK: int(lot.get("rework_pending") or 0),
                }.get(kind2, int(qty))
                return max(0, pending)
            except ValueError:
                return int(qty)
        return int(qty)
    if kind == BIN_QA:  # QA Disposition decides the lot's whole QA quantity at once
        return 0
    lines = _lines_by_id([r.get("line_id") for r in rows])
    used = 0
    for r in rows:
        line = lines.get(int(r.get("line_id") or 0)) or {}
        if line.get("lot_id") is None:
            saved = _load_finish_progress(r)
            used += int(saved.get("inspectedQty") or 0)
        else:
            used += int(line.get("inspected_qty") or 0)
    left = max(0, int(qty) - used)
    if kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK):
        try:
            _k, ref = verify_bin_code(bin_path)
            lot = steps._lot(ref) or {}
            pending = {
                BIN_INSPECT: int(lot.get("inspection_pending") or 0),
                BIN_CLEAN: int(lot.get("cleaning_pending") or 0),
                BIN_REWORK: int(lot.get("rework_pending") or 0),
            }.get(kind, left)
            return max(0, min(left, pending) if left else pending)
        except ValueError:
            return left
    return left


# ── Task dropdown ────────────────────────────────────────────────────────────


def _same_lot(a: Any, b: Any) -> bool:
    return str(a or "").strip().upper() == str(b or "").strip().upper()


# Supplier bucket on a stock move, same split the hub Inspection screen uses.
_SUPPLIER_BUCKET_SQL = """
    CASE
        WHEN ct.CT_MOVEMENT = 'I' THEN
            COALESCE(NULLIF(om.CM_SUPPLIERID, 0), COALESCE(ct.ct_lot_supplier_id, 0), 0)
        ELSE
            COALESCE(ct.ct_lot_supplier_id, 0)
    END
"""


def _fold_stage(stage_id: Any) -> int:
    """106 / 206 / 306 are the same operation as 6, and the same for every other stage."""
    sid = int(stage_id or 0)
    if sid >= 300:
        return sid - 300
    if sid >= 200:
        return sid - 200
    if sid >= 100:
        return sid - 100
    return sid


def _plants_for_part(part: str) -> Tuple[int, ...]:
    if lw._is_part_inspection_part(part):
        return tuple(int(p) for p in lw._whitelist_erp_plant_ids())
    return (int(lw._erp_plant_for_part(part)),)


def _stage_label(stage_id: int) -> str:
    row = fetch_one(
        "SELECT TRIM(OS_Name) AS name FROM comp_opstages WHERE OS_Id = %s",
        (int(stage_id),),
    )
    name = str((row or {}).get("name") or "").strip()
    return name or f"stage {int(stage_id)}"


def _inspection_block_text(lot_no: str, where: List[str], allowed: str) -> str:
    """Why this tag cannot be inspected. ``where`` is the stages that still hold it."""
    if where:
        return (
            f"Lot {lot_no} is at {' and '.join(where)}. "
            f"Inspection can only take it from {allowed}."
        )
    return (
        f"Lot {lot_no} has no stock left to inspect. "
        f"Inspection can only take it from {allowed}."
    )


def _lot_stage_rows(comp_id: int, plants: Tuple[int, ...], lot_no: str) -> List[Dict[str, Any]]:
    """On-hand of one lot at every stage, split by the supplier bucket. One query."""
    if not plants:
        return []
    plant_ph = ", ".join(["%s"] * len(plants))
    rows = fetch_all(
        f"""
        SELECT
            ct.CT_NEXTSTAGE AS stage_id,
            TRIM(COALESCE(os.OS_Name, '')) AS stage_name,
            {_SUPPLIER_BUCKET_SQL} AS supplier_id,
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
        LEFT JOIN comp_opstages os ON os.OS_Id = ct.CT_NEXTSTAGE
        WHERE ct.CT_COMPID = %s
          AND ct.CT_PLANTID IN ({plant_ph})
          AND ct.CT_LOT_DC = %s
        GROUP BY ct.CT_NEXTSTAGE, stage_name, supplier_id
        HAVING qty > 0
        """,
        (comp_id, *plants, lot_no),
    )
    return list(rows or [])


def _stage_names_from_rows(rows: List[Dict[str, Any]], *, supplier_id: Optional[int] = None) -> List[str]:
    """Positive stages, folded (6 and 106 are one name), optionally one supplier."""
    totals: Dict[int, float] = {}
    labels: Dict[int, str] = {}
    for r in rows:
        if supplier_id is not None and int(r.get("supplier_id") or 0) != int(supplier_id):
            continue
        folded = _fold_stage(r.get("stage_id"))
        if folded <= 0:
            continue
        totals[folded] = totals.get(folded, 0.0) + float(r.get("qty") or 0)
        if folded not in labels or int(r.get("stage_id") or 0) == folded:
            labels[folded] = str(r.get("stage_name") or "").strip()
    names = []
    for folded in sorted(totals):
        if totals[folded] <= 0:
            continue
        names.append(labels.get(folded) or f"stage {folded}")
    return names


def _inspection_block_note(part: str, lot_no: str, supplier_id: int) -> str:
    """The tag's supplier has nothing at the part's allowed stage. Say where the qty is."""
    lot_no = str(lot_no or "").strip()
    if lw.bo_inventory.is_bo_sub_assembly_part(part):
        return f"Lot {lot_no} has no stock left to inspect."
    stage_id, _next = lw._erp_stages_for_part(part)
    allowed = _stage_label(stage_id)
    allowed_folded = _fold_stage(stage_id)
    try:
        from . import erp_component_stock as erp_stock

        comp_id = erp_stock.resolve_comp_id(part)
        rows = _lot_stage_rows(comp_id, _plants_for_part(part), lot_no)
    except Exception:  # noqa: BLE001 - the note is only shown
        rows = []
    own = _stage_names_from_rows(rows, supplier_id=int(supplier_id or 0))
    if not own and int(supplier_id or 0) > 0:
        # Qty that was never tagged to this supplier: still name the stage, but not the
        # allowed stage another supplier happens to hold.
        folded_qty: Dict[int, float] = {}
        folded_name: Dict[int, str] = {}
        for r in rows:
            folded = _fold_stage(r.get("stage_id"))
            if folded <= 0 or folded == allowed_folded:
                continue
            folded_qty[folded] = folded_qty.get(folded, 0.0) + float(r.get("qty") or 0)
            if folded not in folded_name or int(r.get("stage_id") or 0) == folded:
                folded_name[folded] = str(r.get("stage_name") or "").strip()
        own = [
            folded_name.get(folded) or f"stage {folded}"
            for folded in sorted(folded_qty)
            if folded_qty[folded] > 0
        ]
    return _inspection_block_text(lot_no, own, allowed)


def _eligible_buckets(
    comp_id: int,
    plants: Tuple[int, ...],
    stages: Tuple[int, ...],
    lot_no: str,
) -> List[Dict[str, Any]]:
    """This lot only, at the allowed stages, per plant and supplier.

    A plant is left out when the lot has an outward there with no supplier
    (the same "ineligible lot" rule as ``fetch_lot_inventory_for_supplier``).
    """
    if not plants or not stages:
        return []
    plant_ph = ", ".join(["%s"] * len(plants))
    stage_ph = ", ".join(["%s"] * len(stages))
    rows = fetch_all(
        f"""
        SELECT
            ct.CT_PLANTID AS plant_id,
            {_SUPPLIER_BUCKET_SQL} AS supplier_id,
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
          AND ct.CT_PLANTID IN ({plant_ph})
          AND ct.CT_NEXTSTAGE IN ({stage_ph})
          AND ct.CT_LOT_DC = %s
          AND NOT EXISTS (
            SELECT 1
            FROM comp_transaction o
            WHERE o.CT_COMPID = ct.CT_COMPID
              AND o.CT_PLANTID = ct.CT_PLANTID
              AND o.CT_LOT_DC = ct.CT_LOT_DC
              AND o.CT_NEXTSTAGE IN ({stage_ph})
              AND o.CT_MOVEMENT = 'O'
              AND COALESCE(o.ct_lot_supplier_id, 0) = 0
          )
        GROUP BY ct.CT_PLANTID, supplier_id
        HAVING qty > 0
        """,
        (comp_id, *plants, *stages, lot_no, *stages),
    )
    return list(rows or [])


def _unsplit_by_plant(
    comp_id: int,
    plants: Tuple[int, ...],
    stages: Tuple[int, ...],
    lot_no: str,
) -> Dict[int, int]:
    if not plants or not stages:
        return {}
    plant_ph = ", ".join(["%s"] * len(plants))
    stage_ph = ", ".join(["%s"] * len(stages))
    rows = fetch_all(
        f"""
        SELECT
            CT_PLANTID AS plant_id,
            COALESCE(SUM(
                CASE
                    WHEN CT_MOVEMENT = 'I' THEN CT_QTY
                    WHEN CT_MOVEMENT = 'O' THEN -CT_QTY
                END
            ), 0) AS qty
        FROM comp_transaction
        WHERE CT_COMPID = %s
          AND CT_PLANTID IN ({plant_ph})
          AND CT_NEXTSTAGE IN ({stage_ph})
          AND CT_LOT_DC = %s
        GROUP BY CT_PLANTID
        HAVING qty > 0
        """,
        (comp_id, *plants, *stages, lot_no),
    )
    return {
        int(r["plant_id"]): int(float(r.get("qty") or 0))
        for r in rows or []
        if int(r.get("plant_id") or 0) > 0 and float(r.get("qty") or 0) > 0
    }


def _inspection_pool(part: str, lot_no: str, supplier_id: int) -> Optional[Dict[str, Any]]:
    """Qty of this lot this supplier can inspect, at the part's allowed stages.

    One or two queries for this lot number. No other supplier, and no pending
    outward balance. None when that supplier has nothing there.
    """
    part = str(part or "").strip()
    lot_no = str(lot_no or "").strip()
    sid = int(supplier_id or 0)
    if not part or not lot_no or lw.bo_inventory.is_bo_sub_assembly_part(part):
        return None
    from . import erp_component_stock as erp_stock

    _stage_id, next_stages = lw._erp_stages_for_part(part)
    plants = _plants_for_part(part)
    comp_id = erp_stock.resolve_comp_id(part)
    buckets = _eligible_buckets(comp_id, plants, tuple(next_stages), lot_no)
    held: List[Tuple[int, int]] = []
    eligible_plants = {int(r.get("plant_id") or 0) for r in buckets}
    for r in buckets:
        if int(r.get("supplier_id") or 0) != sid:
            continue
        plant_id = int(r.get("plant_id") or 0)
        qty = int(float(r.get("qty") or 0))
        if plant_id > 0 and qty > 0:
            held.append((plant_id, qty))
    # In-house only: a lot with an untagged outward is not in the buckets above.
    # The hub gives that plant's whole quantity to supplier 0.
    if sid == 0:
        missing = tuple(p for p in plants if p not in eligible_plants)
        for plant_id, qty in _unsplit_by_plant(comp_id, missing, tuple(next_stages), lot_no).items():
            if qty > 0:
                held.append((int(plant_id), int(qty)))
    if not held:
        return None
    plant_id, qty = max(held, key=lambda item: (item[1], -item[0]))
    return {
        "supplierId": sid,
        "supplierName": "",
        "lotNo": lot_no,
        "availableQty": qty,
        "balanceQty": 0,
        "plantId": plant_id,
        "productionDate": "",
    }


def _qa_lots(part: str, lot_no: str) -> List[Dict[str, Any]]:
    return [
        l for l in lw.get_qa_source_lots(part)
        if _same_lot(l.get("newLotNo"), lot_no) and int(l.get("totalQa") or 0) > 0
    ]


def _packing_lots(part: str, lot_no: str) -> List[Dict[str, Any]]:
    return [
        l for l in lw.get_packing_source_lots(part)
        if _same_lot(l.get("newLotNo"), lot_no) and int(l.get("totalOkayed") or 0) > 0
    ]


def _qa_task(l: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "task": TASK_QA,
        "label": TASK_LABELS[TASK_QA],
        "qty": int(l.get("totalQa") or 0),
        "targetLotId": int(l["lotId"]),
        "plantId": l.get("plantId"),
    }


def _packing_task(l: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "task": TASK_PACKING,
        "label": TASK_LABELS[TASK_PACKING],
        "qty": int(l.get("totalOkayed") or 0),
        "targetLotId": int(l["lotId"]),
        "plantId": l.get("plantId"),
    }


def _bin_tasks(lot: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], str]:
    """The tasks a bin tag can take right now, or a note saying why there is none here."""
    part, lot_no, lot_id, kind = lot["partNo"], lot["lotNo"], int(lot["lotId"]), lot["binKind"]
    left = int(lot.get("binRemaining") or 0)
    if kind == BIN_PACKED:
        return [], "Packed — finished goods. Nothing to do here."
    if left <= 0:
        return [], "This bin is empty: everything in it has been processed."
    if kind == BIN_QA:
        match = [l for l in _qa_lots(part, lot_no) if int(l["lotId"]) == lot_id]
        if not match:
            return [], "QA Disposition is already done for this lot."
        return [_qa_task(match[0])], ""
    row = steps._lot(lot_id) or {}
    if kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK):
        return steps.tasks_for_lot_bin(kind, row, left)
    # OK bin: whitelist parts and FG lots pack; child and SA lots go on through their BOM.
    if lw._is_part_inspection_part(part) or steps.is_fg_lot(row):
        pack_part = part if lw._is_part_inspection_part(part) else (steps._bom_no(row) or part)
        match = [l for l in _packing_lots(pack_part, lot_no) if int(l["lotId"]) == lot_id]
        if not match:
            match = [l for l in _packing_lots(part, lot_no) if int(l["lotId"]) == lot_id]
        if not match:
            return [], "Nothing left to pack in this lot."
        task = _packing_task(match[0])
        task["qty"] = min(int(task["qty"]), left)
        return [task], ""
    return steps.tasks_for_ok_bin(row, left)


def lot_tasks(raw_code: Any) -> Dict[str, Any]:
    """The task the scanned tag leads to, plus the tag's log. Empty list → ``note`` says why.

    A QA tag is the first step: Inspection, up to what is left on the tag. A bin tag printed
    at the end of a step names the next one, up to what is left in that bin.
    """
    lot = resolve_lot_code(raw_code)
    part = lot["partNo"]
    lot_no = lot["lotNo"]
    out: Dict[str, Any] = dict(lot)
    if lot.get("qdId"):
        qty = lot.get("tagQty")
        if qty is None:
            from .inward_dc import get_return_receipt

            rec = get_return_receipt(int(lot["qdId"]))
            qty = int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0)
        out["tag"] = tag_log(int(lot["qdId"]), int(qty))
    if not part:
        return {**out, "tasks": [], "note": "This tag has no part number."}
    if lot["kind"] == "bin":
        tasks, note = _bin_tasks(lot)
        return {**out, "tasks": tasks, "note": note}

    tag = out["tag"]
    if tag["remaining"] <= 0:
        return {**out, "tasks": [], "note": "Every piece on this QA tag has been inspected. Scan the OK bin's tag for the next step."}
    # Only this tag's supplier, and only at the stages this part may be picked from.
    sid = int(lot.get("supplierId") or 0)
    pool = _inspection_pool(part, lot_no, sid) if sid else None
    if not pool:
        return {**out, "tasks": [], "note": _inspection_block_note(part, lot_no, sid)}
    if pool.get("supplierId") and lot.get("supplierName"):
        pool["supplierName"] = str(lot.get("supplierName") or "")
    return {
        **out,
        "tasks": [{
            "task": TASK_INSPECTION,
            "label": TASK_LABELS[TASK_INSPECTION],
            "qty": min(int(pool["availableQty"]), tag["remaining"]),
            "pools": [pool],
            "defaultSupplierId": sid,
        }],
        "note": "",
    }


# ── Activities ───────────────────────────────────────────────────────────────


def _iso(value: Any) -> str:
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%dT%H:%M:%S")
    if isinstance(value, date):
        return value.strftime("%Y-%m-%d")
    return str(value or "")


def _elapsed_minutes(started_at: Any, end: Optional[datetime] = None) -> int:
    if not isinstance(started_at, datetime):
        return 1
    secs = ((end or datetime.now()) - started_at).total_seconds()
    return max(1, int(math.ceil(secs / 60.0)))


def _activity_out(row: Dict[str, Any]) -> Dict[str, Any]:
    task = str(row.get("task") or "")
    return {
        "activityId": int(row["activity_id"]),
        "operatorId": int(row["operator_id"]),
        "operatorName": str(row.get("operator_name") or ""),
        "task": task,
        "taskLabel": TASK_LABELS.get(task, task),
        "lotNo": row.get("lot_no") or "",
        "qdId": row.get("qd_id"),
        "partNo": row.get("part_number") or "",
        "supplierId": row.get("supplier_id"),
        "targetLotId": row.get("target_lot_id"),
        "machineId": row.get("machine_id"),
        "bomId": row.get("bom_id") or "",
        "subAssemblyPartNo": row.get("sub_assembly_part_no") or "",
        "lineId": row.get("line_id"),
        "workDate": _iso(row.get("work_date")),
        "status": row.get("status") or "",
        "startedAt": _iso(row.get("started_at")),
        "endedAt": _iso(row.get("ended_at")),
        "durationMinutes": row.get("duration_minutes"),
        "elapsedMinutes": _elapsed_minutes(row.get("started_at"))
        if row.get("status") == "open" else row.get("duration_minutes"),
        "resultRef": row.get("result_ref") or "",
        # Done activities keep the line the step wrote, so their bin labels can be printed again.
        "hasBins": row.get("status") == "done" and (bool(row.get("line_id")) or str(row.get("task") or "") in steps.STEP_TASKS),
    }


_ACTIVITY_SELECT = """
    SELECT a.*, TRIM(COALESCE(o.OP_NAME, '')) AS operator_name
    FROM lw_activity a
    LEFT JOIN operators o ON o.OP_ID = a.operator_id
"""


def _load_activity(activity_id: int) -> Dict[str, Any]:
    row = fetch_one(_ACTIVITY_SELECT + " WHERE a.activity_id = %s", (int(activity_id),))
    if not row:
        raise ValueError("Activity not found")
    return row


def _part_names(parts: List[str]) -> Dict[str, str]:
    """Part number → name, one components read for the whole list."""
    clean = sorted({str(p or "").strip() for p in parts if str(p or "").strip()})
    if not clean:
        return {}
    marks = ", ".join(["%s"] * len(clean))
    try:
        rows = fetch_all(
            f"""
            SELECT TRIM(CO_PARTNO) AS part_no, TRIM(CO_PARTNAME) AS part_name
            FROM components
            WHERE CO_ACTIVEYN = 'Y' AND TRIM(CO_PARTNO) IN ({marks})
            """,
            tuple(clean),
        )
    except Exception:  # noqa: BLE001 - the name is only shown
        return {}
    out: Dict[str, str] = {}
    for r in rows or []:
        pn = str(r.get("part_no") or "").strip()
        if pn and pn not in out:
            out[pn] = str(r.get("part_name") or "").strip()
    return out


def _tag_supplier_names(qd_ids: List[Any]) -> Dict[int, str]:
    """QA tag id → the supplier on that inward, not the stock pool stored on the activity."""
    ids = sorted({int(i) for i in qd_ids if i})
    if not ids:
        return {}
    marks = ", ".join(["%s"] * len(ids))
    rows = fetch_all(
        f"""
        SELECT q.QD_ID AS qd_id, TRIM(s.SS_Name) AS supplier_name
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN supplier s ON s.SS_Id = im.CM_SUPPLIERID
        WHERE q.QD_ID IN ({marks})
        """,
        tuple(ids),
    )
    return {
        int(r["qd_id"]): str(r.get("supplier_name") or "").strip()
        for r in rows or []
        if r.get("qd_id")
    }


SA_DISPLAY_TASKS = {"sub_assembly", "sa_rework", "sa_inspection"}


def _sa_details(rows: List[Dict[str, Any]]) -> Dict[Tuple[str, str], Dict[str, str]]:
    """(bom id, sub-assembly part) → the sub-assembly name and its BOM number."""
    keys = sorted({
        (str(r.get("bom_id") or "").strip(), str(r.get("sub_assembly_part_no") or "").strip())
        for r in rows
        if str(r.get("task") or "") in SA_DISPLAY_TASKS and str(r.get("sub_assembly_part_no") or "").strip()
    })
    if not keys:
        return {}
    clauses = " OR ".join(["(sa.bom_id = %s AND TRIM(sa.PART_NO) = %s)"] * len(keys))
    params: List[str] = [lw.SUB_ASSEMBLY_CATEGORY_CODE]
    for bom_id, sa_part in keys:
        params.extend([bom_id, sa_part])
    try:
        found = fetch_all(
            f"""
            SELECT sa.bom_id, TRIM(sa.PART_NO) AS sa_part, TRIM(sa.PART_NAME) AS sa_name,
                   TRIM(b.bom_no) AS bom_no, TRIM(b.product_name) AS product_name
            FROM bom_lin_item sa
            INNER JOIN bom b ON b.bom_id = sa.bom_id
            WHERE UPPER(TRIM(sa.CATEGORY_CODE)) = %s AND ({clauses})
            """,
            tuple(params),
        )
    except Exception:  # noqa: BLE001 - the name is only shown
        return {}
    out: Dict[Tuple[str, str], Dict[str, str]] = {}
    for r in found or []:
        key = (str(r.get("bom_id") or "").strip(), str(r.get("sa_part") or "").strip())
        out.setdefault(key, {
            "subAssemblyPartName": str(r.get("sa_name") or "").strip(),
            "bomNo": str(r.get("bom_no") or "").strip(),
            "productName": str(r.get("product_name") or "").strip(),
        })
    return out


LW_DISPLAY_TASKS = {"laser_welding", "lw_rework"}


def _lw_bom_details(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, str]]:
    """BOM id → the BOM number and product name of the laser-welded assembly."""
    ids = sorted({
        str(r.get("bom_id") or "").strip()
        for r in rows
        if str(r.get("task") or "") in LW_DISPLAY_TASKS and str(r.get("bom_id") or "").strip()
    })
    if not ids:
        return {}
    marks = ", ".join(["%s"] * len(ids))
    try:
        found = fetch_all(
            f"""
            SELECT bom_id, TRIM(bom_no) AS bom_no, TRIM(product_name) AS product_name
            FROM bom
            WHERE bom_id IN ({marks})
            """,
            tuple(ids),
        )
    except Exception:  # noqa: BLE001 - the name is only shown
        return {}
    return {
        str(r.get("bom_id") or "").strip(): {
            "bomNo": str(r.get("bom_no") or "").strip(),
            "productName": str(r.get("product_name") or "").strip(),
        }
        for r in found or []
    }


def _apply_sa_details(act: Dict[str, Any], details: Dict[Tuple[str, str], Dict[str, str]]) -> Dict[str, Any]:
    if act.get("task") in LW_DISPLAY_TASKS:
        info = _lw_bom_details([{"task": act.get("task"), "bom_id": act.get("bomId")}]).get(str(act.get("bomId") or "").strip(), {})
        act["bomNo"] = info.get("bomNo", "")
        act["productName"] = info.get("productName", "")
        return act
    if act.get("task") not in SA_DISPLAY_TASKS:
        return act
    sa_part = str(act.get("subAssemblyPartNo") or "").strip()
    if not sa_part:
        return act
    info = details.get((str(act.get("bomId") or "").strip(), sa_part), {})
    act["subAssemblyPartName"] = info.get("subAssemblyPartName", "")
    act["bomNo"] = info.get("bomNo", "")
    act["productName"] = info.get("productName", "")
    return act


def _fill_cards(rows: List[Dict[str, Any]], lines: Optional[Dict[int, Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    part_names = _part_names([r.get("part_number") for r in rows])
    suppliers = _tag_supplier_names(
        [r.get("qd_id") for r in rows if str(r.get("task") or "") == TASK_INSPECTION]
    )
    sa_details = _sa_details(rows)
    lw_details = _lw_bom_details(rows)
    out = []
    for r in rows:
        a = _activity_out(r)
        a["partName"] = part_names.get(str(a["partNo"] or "").strip(), "")
        if a["task"] in LW_DISPLAY_TASKS:
            info = lw_details.get(str(a.get("bomId") or "").strip(), {})
            a["bomNo"] = info.get("bomNo", "")
            a["productName"] = info.get("productName", "")
        else:
            _apply_sa_details(a, sa_details)
        if a["task"] == TASK_INSPECTION and a.get("qdId"):
            a["supplierName"] = suppliers.get(int(a["qdId"]), "")
        if lines is not None and r.get("status") == "done":
            a["qty"] = _event_qty(str(r["task"]), lines.get(int(r.get("line_id") or 0)), r)
        out.append(a)
    return out


def _receipt(qd_id: Any) -> Optional[Dict[str, Any]]:
    if not qd_id:
        return None
    from .inward_dc import get_return_receipt

    return get_return_receipt(int(qd_id))


def open_activities(operator_id: int) -> List[Dict[str, Any]]:
    rows = fetch_all(
        _ACTIVITY_SELECT
        + " WHERE a.operator_id = %s AND a.status = 'open' ORDER BY a.started_at DESC, a.activity_id DESC",
        (int(operator_id),),
    )
    return _fill_cards(rows)


def recent_activities(day: Optional[str] = None, month: bool = False, limit: int = 300) -> List[Dict[str, Any]]:
    """Running activities (any date) plus finished and cancelled ones on ``day`` or its month.

    Finished rows carry the quantities their written line holds, for the list cards.
    """
    d = datetime.strptime(day, "%Y-%m-%d").date() if day else date.today()
    if month:
        start = d.replace(day=1)
        end = (start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1))
        span = ("a.work_date >= %s AND a.work_date < %s", (start.isoformat(), end.isoformat()))
    else:
        span = ("a.work_date = %s", (d.isoformat(),))
    rows = fetch_all(
        _ACTIVITY_SELECT
        + f" WHERE a.status = 'open' OR ({span[0]})"
        + " ORDER BY (a.status = 'open') DESC, COALESCE(a.ended_at, a.started_at) DESC LIMIT %s",
        (*span[1], int(limit)),
    )
    lines = _lines_by_id([r.get("line_id") for r in rows if r.get("status") == "done"])
    return _fill_cards(rows, lines)


def _find_draft(task: str, part: str, ops_csv: str, work_date: str) -> Optional[int]:
    row = fetch_one(
        """
        SELECT line_id FROM laser_welding_line
        WHERE lot_id IS NULL AND line_type = %s AND part_number = %s
          AND operator_ids = %s AND production_date = %s AND source_lot_no = %s
        ORDER BY line_id LIMIT 1
        """,
        (TASK_LINE_TYPES[task], part, ops_csv, work_date, lw.SESSION_SOURCE_LOT),
    )
    return int(row["line_id"]) if row else None


def _ensure_draft(task: str, part: str, operator_id: int, work_date: str, created_by: Optional[int]) -> Tuple[int, bool]:
    """The task screen's pending row for (part, operator, day): reuse it or create it.

    Returns (line_id, created_here).
    """
    ops_csv = lw._resolve_operator_ids(str(int(operator_id)))
    existing = _find_draft(task, part, ops_csv, work_date)
    if existing:
        return existing, False
    if task == TASK_INSPECTION:
        res = lw.create_pending_lot(part, ops_csv, work_date, created_by=created_by)
    elif task == TASK_QA:
        res = lw.create_pending_qa(part, ops_csv, work_date, created_by=created_by)
    elif task == TASK_PACKING:
        res = lw.create_pending_packing(part, ops_csv, work_date, created_by=created_by)
    elif task in steps.STEP_TASKS:
        raise ValueError("Unknown task")
    else:
        raise ValueError("Unknown task")
    line_id = int(res.get("draftLineId") or res.get("lineId") or 0)
    if not line_id:
        line_id = _find_draft(task, part, ops_csv, work_date) or 0
    if not line_id:
        raise ValueError("Pending row could not be created — try again")
    return line_id, True


@_serialized
def start_activity(
    *,
    badge: str,
    code: str,
    task: str,
    supplier_id: Optional[int] = None,
    target_lot_id: Optional[int] = None,
    bom_id: Optional[str] = None,
    sub_assembly_part_no: Optional[str] = None,
    machine_id: Optional[int] = None,
    created_by: Optional[int] = None,
    scans: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    op = get_badge_operator(badge)
    if open_activities(op["id"]):
        raise ValueError("End the running task before starting another.")
    task = str(task or "").strip()
    if task not in TASK_LABELS:
        raise ValueError("Pick a task from the list")
    info = lot_tasks(code)
    options = [t for t in info["tasks"] if t["task"] == task]
    if not options:
        raise ValueError(info.get("note") or f"{TASK_LABELS[task]} is not pending on lot {info['lotNo']}")

    sid: Optional[int] = None
    tlid: Optional[int] = None
    chosen: Dict[str, Any] = options[0]
    mid: Optional[int] = int(machine_id) if machine_id else None
    bid = str(bom_id or "").strip()
    sa_part = str(sub_assembly_part_no or "").strip()
    if task == TASK_INSPECTION:
        opt = options[0]
        pool_ids = [p["supplierId"] for p in opt["pools"]]
        sid = int(supplier_id) if supplier_id is not None and str(supplier_id) != "" else opt["defaultSupplierId"]
        if sid not in pool_ids:
            raise ValueError("That supplier has no stock of this lot to inspect")
    elif task in steps.STEP_TASKS:
        matches = options
        if bid:
            matches = [t for t in matches if str(t.get("bomId") or "") == bid]
        if sa_part:
            matches = [t for t in matches if str(t.get("subAssemblyPartNo") or "") == sa_part]
        if target_lot_id:
            matches = [t for t in matches if int(t.get("targetLotId") or 0) == int(target_lot_id)]
        if not matches:
            raise ValueError("That BOM is not waiting on this bin")
        if len(matches) > 1 and not bid:
            raise ValueError("Pick the BOM for this bin")
        chosen = matches[0]
        tlid = int(chosen["targetLotId"])
        bid = str(chosen.get("bomId") or bid)
        sa_part = str(chosen.get("subAssemblyPartNo") or sa_part)
        if chosen.get("needsMachine"):
            ids = [int(m["id"]) for m in chosen.get("machines") or []]
            if not mid or mid not in ids:
                raise ValueError("Pick the machine")
        else:
            mid = None
    else:
        ids = [int(t["targetLotId"]) for t in options]
        tlid = int(target_lot_id) if target_lot_id else ids[0]
        if tlid not in ids:
            raise ValueError("That laser welding lot is not pending for this task")

    kit: List[Dict[str, Any]] = []
    if task in steps.CONSUME_TASKS:
        def _resolve_ok(scan: str) -> Dict[str, Any]:
            b = resolve_bin(scan)
            if b.get("binKind") != BIN_OK:
                raise ValueError("Scan an OK bin for that child part")
            return b

        kit = steps.validate_start_scans(
            task, bid, sa_part, str(info.get("code") or code), str(info.get("partNo") or ""),
            scans, _resolve_ok,
        )

    work_date = date.today().strftime("%Y-%m-%d")
    if task in steps.STEP_TASKS:
        line_id, created = steps.ensure_draft(
            task, bom_id=bid, sa_part=sa_part, operator_id=op["id"],
            machine_id=mid, work_date=work_date, created_by=created_by,
        )
    else:
        line_id, created = _ensure_draft(task, info["partNo"], op["id"], work_date, created_by)
    try:
        activity_id = _insert_activity(
            op, task, info, sid, tlid, line_id, created, work_date, created_by,
            machine_id=mid, bom_id=bid or None, sa_part=sa_part or None,
        )
    except Exception:
        if created:  # do not leave an empty pending row on the task screen
            execute("DELETE FROM laser_welding_line WHERE line_id = %s AND lot_id IS NULL", (line_id,))
        raise
    if kit:
        steps.save_consumes(activity_id, kit)
    return _activity_out(_load_activity(activity_id))


def _insert_activity(op, task, info, sid, tlid, line_id, created, work_date, created_by,
                     machine_id=None, bom_id=None, sa_part=None) -> int:
    return execute_insert(
        """
        INSERT INTO lw_activity (
            operator_id, task, scan_code, lot_no, qd_id, part_number,
            supplier_id, target_lot_id, machine_id, bom_id, sub_assembly_part_no,
            line_id, draft_created, work_date, status, started_at, created_by
        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'open', NOW(), %s)
        """,
        (
            op["id"], task, str(info.get("code") or "")[:160], info["lotNo"], info.get("qdId"),
            info["partNo"], sid, tlid, machine_id, bom_id, sa_part,
            line_id, 1 if created else 0, work_date, created_by,
        ),
    )


def activity_form(activity_id: int) -> Dict[str, Any]:
    """Everything the finish screen needs: the activity and the lot's current quantities."""
    row = _load_activity(activity_id)
    act = _activity_out(row)
    part = act["partNo"]
    lot_no = act["lotNo"]
    act["partName"] = _part_names([part]).get(part, "")
    _apply_sa_details(act, _sa_details([row]))
    rec = _receipt(row.get("qd_id"))
    if rec:
        act["supplierName"] = str(rec.get("supplierName") or "").strip()
    form: Dict[str, Any] = {"activity": act}
    if act["task"] == TASK_INSPECTION:
        sid = int((rec or {}).get("supplierId") or 0) or int(act.get("supplierId") or 0)
        pool = _inspection_pool(part, lot_no, sid) if sid else None
        form["lot"] = pool
        if not pool:
            form["note"] = _inspection_block_note(part, lot_no, sid)
    elif act["task"] == TASK_QA:
        match = [l for l in _qa_lots(part, lot_no) if int(l["lotId"]) == int(act["targetLotId"] or 0)]
        form["lot"] = match[0] if match else None
    elif act["task"] == TASK_PACKING:
        match = [l for l in _packing_lots(part, lot_no) if int(l["lotId"]) == int(act["targetLotId"] or 0)]
        form["lot"] = match[0] if match else None
        form["packMaterials"] = lw.get_packing_pack_materials(part)
        scan = str(row.get("scan_code") or "")
        if form["lot"] and scan.startswith("/lwbin/"):
            b = resolve_bin(scan)
            form["lot"] = {**form["lot"], "totalOkayed": min(int(form["lot"]["totalOkayed"]), int(b["binRemaining"])),
                           "binQty": b["binQty"], "binRemaining": b["binRemaining"]}
        elif form["lot"] is None and act.get("targetLotId"):
            lot = steps._lot(act["targetLotId"])
            if lot:
                pack_part = steps._bom_no(lot) or part
                match = [l for l in _packing_lots(pack_part, lot_no) if int(l["lotId"]) == int(act["targetLotId"])]
                form["lot"] = match[0] if match else None
                form["packMaterials"] = lw.get_packing_pack_materials(pack_part)
                scan = str(row.get("scan_code") or "")
                if form["lot"] and scan.startswith("/lwbin/"):
                    b = resolve_bin(scan)
                    form["lot"] = {**form["lot"], "totalOkayed": min(int(form["lot"]["totalOkayed"]), int(b["binRemaining"])),
                                   "binQty": b["binQty"], "binRemaining": b["binRemaining"]}
    elif act["task"] in steps.STEP_TASKS:
        lot = steps._lot(act.get("targetLotId"))
        scan = str(row.get("scan_code") or "")
        remaining = resolve_bin(scan)["binRemaining"] if scan.startswith("/lwbin/") else 10**9
        if lot:
            form.update(steps.form_for(row, lot, remaining, resolve_bin=resolve_bin))
        else:
            form["lot"] = None
            form["note"] = "This lot is no longer waiting for this task."
    if rec:
        tag = tag_log(int(row["qd_id"]), int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0))
        form["tag"] = tag
        if act["task"] == TASK_INSPECTION and form.get("lot"):
            form["lot"] = {**form["lot"], "availableQty": min(int(form["lot"]["availableQty"]), tag["remaining"])}
    return form


def _close(activity_id: int, status: str, minutes: Optional[int], result_ref: str, user_id: Optional[int]) -> None:
    execute(
        """
        UPDATE lw_activity
        SET status = %s, ended_at = NOW(), duration_minutes = %s, result_ref = %s, finished_by = %s
        WHERE activity_id = %s AND status = 'open'
        """,
        (status, minutes, (result_ref or "")[:100] or None, user_id, int(activity_id)),
    )


def _live_draft(line_id: Any, task: str) -> Optional[int]:
    if not line_id:
        return None
    row = fetch_one(
        """
        SELECT line_id FROM laser_welding_line
        WHERE line_id = %s AND lot_id IS NULL AND line_type = %s AND source_lot_no = %s
        """,
        (int(line_id), TASK_LINE_TYPES[task], lw.SESSION_SOURCE_LOT),
    )
    return int(row["line_id"]) if row else None


def _finished_response(row: Dict[str, Any]) -> Dict[str, Any]:
    """Reply for a Finish that was already saved, so a repeated request does not post again."""
    saved = _load_finish_progress(row)
    out = {
        "activity": _activity_out(row),
        "result": saved.get("result") or {},
        "resultRef": row.get("result_ref") or saved.get("resultRef") or "",
        "bins": bins_for_activity(row),
        "erpQa": int(saved.get("erpQa") or 0),
        "alreadyFinished": True,
    }
    if row.get("qd_id"):
        from .inward_dc import get_return_receipt

        rec = get_return_receipt(int(row["qd_id"]))
        out["tag"] = tag_log(int(row["qd_id"]), int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0))
    return out


@_serialized
def finish_activity(activity_id: int, body: Dict[str, Any], user_id: Optional[int]) -> Dict[str, Any]:
    row = _load_activity(activity_id)
    if row.get("status") == "done":
        return _finished_response(row)
    if row.get("status") != "open":
        raise ValueError("This activity is already closed")
    state = str(row.get("finish_state") or "")
    if state in ("posting", "inspecting"):
        raise ValueError(_INTERRUPTED)
    resume = _load_finish_progress(row) if state in ("posted", "welded") else None
    if resume is not None:
        resume["state"] = state
    try:
        return _finish_activity(row, body, user_id, resume)
    except Exception as exc:
        current = _load_activity(activity_id)
        if isinstance(exc, ValueError) and str(current.get("finish_state") or "") == "posting":
            # The stock submit rolls back when it rejects the entry, so it can be corrected and sent again.
            _save_finish_progress(activity_id, None, None)
        raise


def _finish_activity(
    row: Dict[str, Any],
    body: Dict[str, Any],
    user_id: Optional[int],
    resume: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    activity_id = int(row["activity_id"])
    task = str(row["task"])
    part = str(row["part_number"])
    work_date = _iso(row["work_date"])
    operator_id = int(row["operator_id"])
    lot_no = str(row["lot_no"])

    minutes = int(body.get("timeTakenMinutes") or 0)
    if minutes <= 0:
        minutes = _elapsed_minutes(row.get("started_at"))
    ot_flag = body.get("otFlag")

    def _checkpoint(state: str, payload: Dict[str, Any]) -> None:
        data = dict(payload)
        data["state"] = state
        data.setdefault("minutes", minutes)
        _save_finish_progress(activity_id, state, data)

    resuming_posted = bool(resume and resume.get("state") == "posted")
    if resume and resume.get("minutes"):
        minutes = int(resume["minutes"])

    # A draft shared with an earlier activity is consumed by that finish; make it again.
    draft_id = None if resume else _live_draft(row.get("line_id"), task)
    if not draft_id and not resume:
        if task in steps.STEP_TASKS:
            draft_id, created = steps.ensure_draft(
                task, bom_id=str(row.get("bom_id") or ""), sa_part=str(row.get("sub_assembly_part_no") or ""),
                operator_id=operator_id, machine_id=row.get("machine_id"),
                work_date=work_date, created_by=user_id,
            )
        else:
            draft_id, created = _ensure_draft(task, part, operator_id, work_date, user_id)
        execute(
            "UPDATE lw_activity SET line_id = %s, draft_created = %s WHERE activity_id = %s",
            (draft_id, 1 if created else 0, int(activity_id)),
        )

    insp = int(body.get("inspectedQty") or 0)
    qa = int(body.get("qaQty") or 0)
    scrap = int(body.get("scrapQty") or 0)
    qa_remark = str(body.get("qaRemark") or "").strip() or None
    scrap_remark = str(body.get("scrapRemark") or "").strip() or None

    if resuming_posted and task not in steps.STEP_TASKS:
        result = resume.get("result") or {}
        ref = str(resume.get("resultRef") or lot_no)
        insp = int(resume.get("inspectedQty") or 0)
        qa = int(resume.get("erpQa") or 0)
    elif task == TASK_INSPECTION:
        rec = _receipt(row.get("qd_id"))
        sid = int((rec or {}).get("supplierId") or 0) or int(row.get("supplier_id") or 0)
        pool = _inspection_pool(part, lot_no, sid) if sid else None
        if not pool:
            raise ValueError(_inspection_block_note(part, lot_no, sid))
        if insp <= 0:
            raise ValueError("Enter the inspected quantity")
        if insp > pool["availableQty"]:
            raise ValueError(f"Inspected cannot exceed available stock ({pool['availableQty']})")
        if rec:
            left = tag_log(int(row["qd_id"]), int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0))["remaining"]
            if insp > left:
                raise ValueError(f"Only {left} pcs are left on QA tag {row['qd_id']}")
        line = {
            "sourceLotNo": pool["lotNo"],
            "productionDate": pool.get("productionDate") or "",
            "noOfComp": pool["availableQty"],
            "availableQty": pool["availableQty"],
            "balanceQty": pool.get("balanceQty") or 0,
            "supplierId": pool["supplierId"],
            "inspectedQty": insp,
            "qaQty": qa,
            "scrapQty": scrap,
            "qaRemark": qa_remark if qa > 0 else None,
            "scrapRemark": scrap_remark if scrap > 0 else None,
        }
        if pool.get("plantId") is not None:
            line["plantId"] = pool["plantId"]
        _checkpoint("posting", {"inspectedQty": insp, "erpQa": qa})
        result = lw.inspect_production(
            draft_line_id=draft_id,
            work_date=work_date,
            lines=[line],
            time_taken_minutes=minutes,
            processed_by=user_id,
            ot_flag=ot_flag,
        )
        ref = str(result.get("newLotNo") or ((result.get("lots") or [{}])[0] or {}).get("newLotNo") or lot_no)
        _checkpoint("posted", {"result": result, "resultRef": ref, "inspectedQty": insp, "erpQa": qa})
    elif task == TASK_QA:
        passed = int(body.get("qaPassed") or 0)
        rework = int(body.get("reworkQty") or 0)
        match = [l for l in _qa_lots(part, lot_no) if int(l["lotId"]) == int(row.get("target_lot_id") or 0)]
        if not match:
            raise ValueError(f"Lot {lot_no} has no QA quantity left")
        total = int(match[0]["totalQa"])
        if passed + scrap + rework != total:
            raise ValueError(f"Passed + Scrap + Rework must equal the QA quantity ({total})")
        _checkpoint("posting", {"inspectedQty": passed + scrap + rework})
        result = lw.inspect_qa(
            draft_line_id=draft_id,
            work_date=work_date,
            lines=[{
                "targetLotId": int(row["target_lot_id"]),
                "qaPassed": passed,
                "scrapQty": scrap,
                "reworkQty": rework,
                "rework": rework,
                "scrapRemark": scrap_remark if scrap > 0 else None,
                "reworkRemark": (str(body.get("reworkRemark") or "").strip() or None) if rework > 0 else None,
            }],
            time_taken_minutes=minutes,
            ot_flag=ot_flag,
            processed_by=user_id,
        )
        ref = lot_no
        _checkpoint("posted", {"result": result, "resultRef": ref, "inspectedQty": passed + scrap + rework})
    elif task == TASK_PACKING:
        match = [l for l in _packing_lots(part, lot_no) if int(l["lotId"]) == int(row.get("target_lot_id") or 0)]
        if not match:
            lot = steps._lot(row.get("target_lot_id"))
            pack_part = steps._bom_no(lot) if lot else part
            match = [l for l in _packing_lots(pack_part, lot_no) if int(l["lotId"]) == int(row.get("target_lot_id") or 0)]
        if not match:
            raise ValueError(f"Lot {lot_no} has nothing left to pack")
        avail = int(match[0]["totalOkayed"])
        scan = str(row.get("scan_code") or "")
        if scan.startswith("/lwbin/"):
            b = resolve_bin(scan)
            avail = min(avail, int(b["binRemaining"]))
        if insp <= 0:
            raise ValueError("Enter the consumed quantity")
        if insp > avail:
            raise ValueError(f"Consumed cannot exceed available ({avail})")
        tray_qty = int(body.get("trayQty") or 0)
        carton_qty = int(body.get("cartonQty") or 0)
        if tray_qty > 0:
            tray_code = str(body.get("trayItemCode") or "").strip()
            tray_avail = lw._pack_material_available_qty(tray_code)
            if tray_qty > tray_avail:
                raise ValueError(f"Only {tray_avail} of {tray_code or 'the tray'} available")
        if carton_qty > 0:
            carton_code = str(body.get("cartonItemCode") or "").strip()
            carton_avail = lw._pack_material_available_qty(carton_code)
            if carton_qty > carton_avail:
                raise ValueError(f"Only {carton_avail} of {carton_code or 'the carton'} available")
        _checkpoint("posting", {"inspectedQty": insp})
        result = lw.inspect_packing(
            draft_line_id=draft_id,
            work_date=work_date,
            lines=[{
                "targetLotId": int(row["target_lot_id"]),
                "inspectedQty": insp,
                "qaQty": qa,
                "scrapQty": scrap,
                "qaRemark": qa_remark if qa > 0 else None,
                "scrapRemark": scrap_remark if scrap > 0 else None,
            }],
            tray_qty=int(body.get("trayQty") or 0),
            carton_qty=int(body.get("cartonQty") or 0),
            time_taken_minutes=minutes,
            ot_flag=ot_flag,
            processed_by=user_id,
            tray_item_code=body.get("trayItemCode"),
            carton_item_code=body.get("cartonItemCode"),
        )
        ref = str(result.get("packLotNo") or lot_no)
        _checkpoint("posted", {"result": result, "resultRef": ref, "inspectedQty": insp})
    elif task in steps.STEP_TASKS:
        def _resolve_ok(code: str) -> Dict[str, Any]:
            b = resolve_bin(code)
            if b.get("binKind") != BIN_OK:
                raise ValueError("Scan an OK bin for that child part")
            return b

        def _left(code: str) -> int:
            if not str(code or "").startswith("/lwbin/"):
                return 10**9
            return int(resolve_bin(code).get("binRemaining") or 0)

        done = steps.finish_step(
            row, body, draft_id=draft_id or 0, minutes=minutes, user_id=user_id,
            resolve_ok_bin=_resolve_ok, bin_remaining_of=_left,
            checkpoint=_checkpoint, resume=resume,
        )
        result = done["result"]
        ref = done["resultRef"]
        written_lot = int(done["lotId"])
        execute(
            "UPDATE lw_activity SET target_lot_id = %s WHERE activity_id = %s",
            (written_lot, int(activity_id)),
        )
        saved = _load_finish_progress(_load_activity(activity_id))
        _checkpoint("posted", {**saved, "result": result, "resultRef": ref, "lotId": written_lot})
    else:
        raise ValueError("Unknown task")

    # The submit deleted the draft and wrote the real line: keep that line on the activity,
    # so the bins it filled get QR labels now and can be printed again later.
    if task not in steps.STEP_TASKS:
        written_lot = int(result.get("lotId") or 0) if task == TASK_INSPECTION else int(row.get("target_lot_id") or 0)
    written = fetch_one(
        """
        SELECT line_id FROM laser_welding_line
        WHERE lot_id = %s AND line_type = %s AND operator_ids = %s AND production_date = %s
        ORDER BY line_id DESC LIMIT 1
        """,
        (written_lot, TASK_LINE_TYPES[task], lw._resolve_operator_ids(str(operator_id)), work_date),
    ) if written_lot else None
    execute(
        "UPDATE lw_activity SET line_id = %s, draft_created = 0 WHERE activity_id = %s",
        (int(written["line_id"]) if written else None, int(activity_id)),
    )
    _close(activity_id, "done", minutes, ref, user_id)
    done = _load_activity(activity_id)
    out = {
        "activity": _activity_out(done),
        "result": result,
        "resultRef": ref,
        "bins": bins_for_activity(done),
        # Inspection's QA pieces leave laser welding for the ERP's QA segregation.
        "erpQa": qa if task == TASK_INSPECTION else 0,
    }
    if done.get("qd_id"):
        from .inward_dc import get_return_receipt

        rec = get_return_receipt(int(done["qd_id"]))
        out["tag"] = tag_log(int(done["qd_id"]), int(rec.get("receivedQty") or 0) or int(rec.get("qty") or 0))
    return out


def _event_of(row: Dict[str, Any], line: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "activityId": int(row["activity_id"]),
        "task": row["task"],
        "taskLabel": TASK_LABELS.get(str(row["task"]), str(row["task"])),
        "status": row.get("status"),
        "operatorName": str(row.get("operator_name") or ""),
        "startedAt": _iso(row.get("started_at")),
        "endedAt": _iso(row.get("ended_at")),
        "minutes": row.get("duration_minutes"),
        "resultRef": row.get("result_ref") or "",
        **_event_qty(str(row["task"]), line, row),
    }


def _with_left(b: Dict[str, Any]) -> Dict[str, Any]:
    left = int(b["qty"]) if b["kind"] == BIN_PACKED else bin_remaining(b["path"], b["kind"], int(b["qty"]))
    return {**b, "remaining": left}


def bin_track(code: Any) -> Dict[str, Any]:
    """The tracking card of one laser welding bin QR.

    The bin itself (what is in it and how much is left), the step that filled it, the QA tag it
    traces back to, the other bins that step filled, and every later step that took pieces out of
    this bin together with the new bins those steps filled (each with its own QR).
    """
    raw = str(code or "").strip()
    m = _BIN_RE.search(raw)
    kind, ref = verify_bin_code(m.group(1) if m else raw)
    b = _with_left(get_bin_for_print(bin_code(kind, ref)))

    # The step that filled this bin.
    if kind == BIN_PACKED:
        src = fetch_one(
            _ACTIVITY_SELECT + " WHERE a.task = %s AND a.result_ref = %s AND a.status = 'done'"
            " ORDER BY a.activity_id DESC LIMIT 1",
            (TASK_PACKING, b["lotNo"]),
        )
    elif kind in LOT_BIN_KINDS:
        # To inspect / To clean / Rework bins are named by their lot, not by a line.
        src = _activity_that_made_lot_bin(b)
    else:
        src = fetch_one(
            _ACTIVITY_SELECT + " WHERE a.line_id = %s AND a.status = 'done' ORDER BY a.activity_id DESC LIMIT 1",
            (int(ref),),
        )
    source = None
    siblings: List[Dict[str, Any]] = []
    if src:
        line = _lines_by_id([src.get("line_id")]).get(int(src.get("line_id") or 0))
        source = {**_event_of(src, line), "scanCode": src.get("scan_code") or ""}
        siblings = [_with_left(x) for x in bins_for_activity(src) if x["code"] != b["code"]]

    # A lot bin can be filled more than once, for example Sub-Assembly and later SA Re-Work.
    makers = _activities_that_made_lot_bin(b) if kind in (BIN_INSPECT, BIN_CLEAN, BIN_REWORK) else ([src] if src else [])
    fills = []
    for row in makers:
        fill_line = _lines_by_id([row.get("line_id")]).get(int(row.get("line_id") or 0))
        fills.append({
            "source": {**_event_of(row, fill_line), "scanCode": row.get("scan_code") or ""},
            "inputs": _inputs_of(row, b),
        })

    # Later steps that took pieces out of this bin, and the bins they filled.
    rows = fetch_all(
        _ACTIVITY_SELECT + " WHERE a.scan_code = %s AND a.status <> 'cancelled' ORDER BY a.started_at, a.activity_id",
        (b["path"],),
    )
    lines = _lines_by_id([r.get("line_id") for r in rows if r.get("status") == "done"])
    downstream = []
    for r in rows:
        ev = _event_of(r, lines.get(int(r.get("line_id") or 0)) if r.get("status") == "done" else None)
        ev["bins"] = [_with_left(x) for x in bins_for_activity(r)]
        downstream.append(ev)

    if kind == BIN_PACKED:
        state, label = "packed", "Packed"
    elif any(e["status"] == "open" for e in downstream):
        state, label = "working", "In process"
    elif b["remaining"] <= 0:
        state, label = "empty", "Used up"
    elif downstream:
        state, label = "partial", "Partly used"
    else:
        state, label = "waiting", "Waiting"
    return {
        "bin": b,
        "state": state,
        "stateLabel": label,
        "source": source,
        "inputs": _inputs_of(src, b),
        "fills": fills,
        "siblings": siblings,
        "downstream": downstream,
    }


def _activities_that_made_lot_bin(b: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Finished steps whose output includes this lot bin, oldest first."""
    lot_id = int(b.get("lotId") or 0)
    rows = fetch_all(
        _ACTIVITY_SELECT + " WHERE a.status = 'done' AND (a.target_lot_id = %s OR a.result_ref = %s)"
        " ORDER BY a.activity_id ASC",
        (lot_id, str(b.get("lotNo") or "")),
    ) or []
    return [row for row in rows if any(x.get("code") == b.get("code") for x in bins_for_activity(row))]


def _activity_that_made_lot_bin(b: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The latest finished step whose output includes this lot bin."""
    rows = _activities_that_made_lot_bin(b)
    return rows[-1] if rows else None


def _inputs_of(src: Optional[Dict[str, Any]], b: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The LW bin QRs and lots the step that filled this bin took its pieces from."""
    if not src:
        return []
    used = fetch_all(
        """
        SELECT scan_code, lot_id, part_number, consumed_qty
        FROM lw_activity_consume
        WHERE activity_id = %s
        ORDER BY consume_id
        """,
        (int(src["activity_id"]),),
    ) or []
    scans = [str(r.get("scan_code") or "") for r in used]
    if not scans and str(src.get("scan_code") or "").startswith("/lwbin/"):
        used = [{"scan_code": src.get("scan_code"), "part_number": src.get("part_number"), "consumed_qty": 0}]
        scans = [str(src.get("scan_code"))]
    out: List[Dict[str, Any]] = []
    seen = set()
    for r, scan in zip(used, scans):
        path = steps._norm_bin_path(scan) if scan else ""
        if not path.startswith("/lwbin/") or path in seen or path == b.get("path"):
            continue
        seen.add(path)
        try:
            src_bin = _with_left(get_bin_for_print(path.rsplit("/lwbin/", 1)[-1]))
        except ValueError:
            continue
        out.append({
            **src_bin,
            "consumedQty": int(r.get("consumed_qty") or 0),
        })
    return out


def activity_bins(activity_id: int) -> List[Dict[str, Any]]:
    row = _load_activity(activity_id)
    line = fetch_one(_LINE_WITH_LOT + " WHERE ln.line_id = %s", (int(row["line_id"]),)) if row.get("line_id") else None
    qtys = _activity_print_qtys(row, line)
    return [{**b, **qtys} for b in bins_for_activity(row)]


@_serialized
def cancel_activity(activity_id: int, user_id: Optional[int]) -> Dict[str, Any]:
    row = _load_activity(activity_id)
    if row.get("status") != "open":
        raise ValueError("This activity is already closed")
    if row.get("finish_state"):
        raise ValueError(
            "This task has already started saving its finish, so it cannot be cancelled. "
            "Check the laser welding records for this lot before changing this task."
        )
    line_id = row.get("line_id")
    shared = fetch_one(
        """
        SELECT COUNT(*) AS n FROM lw_activity
        WHERE line_id = %s AND status = 'open' AND activity_id <> %s
        """,
        (line_id, int(activity_id)),
    ) if line_id else None
    # Only remove a draft this flow created; a row the hub made stays for the hub.
    if (
        line_id
        and int(row.get("draft_created") or 0)
        and not int((shared or {}).get("n") or 0)
        and _live_draft(line_id, str(row["task"]))
    ):
        try:
            lw.delete_pending_draft_line(int(line_id))
        except ValueError:
            pass  # already used or removed from the hub
    elif line_id and int(row.get("draft_created") or 0):
        # Still shared by another open activity: hand ownership over so its cancel can clean up.
        execute(
            """
            UPDATE lw_activity SET draft_created = 1
            WHERE line_id = %s AND status = 'open' AND activity_id <> %s
            ORDER BY started_at LIMIT 1
            """,
            (line_id, int(activity_id)),
        )
    execute("DELETE FROM lw_activity_consume WHERE activity_id = %s", (int(activity_id),))
    _close(activity_id, "cancelled", None, "", user_id)
    return _activity_out(_load_activity(activity_id))


def ensure_lw_activity_table() -> None:
    """Create lw_activity if missing (same DDL as static/sql/lw_activity.sql)."""
    import os

    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static", "sql", "lw_activity.sql")
    with open(path, encoding="utf-8") as fh:
        sql = "\n".join(line for line in fh.read().splitlines() if not line.strip().startswith("--"))
    for stmt in [s.strip() for s in sql.split(";") if s.strip()]:
        execute(stmt)
    # Tables made from an earlier version of the DDL: add the columns added since.
    have = {
        str(r.get("COLUMN_NAME") or "").lower()
        for r in fetch_all(
            "SELECT COLUMN_NAME FROM information_schema.COLUMNS"
            " WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lw_activity'"
        )
    }
    if have and "draft_created" not in have:
        execute("ALTER TABLE lw_activity ADD COLUMN draft_created TINYINT(1) NOT NULL DEFAULT 0 AFTER line_id")
    if have and "bom_id" not in have:
        execute("ALTER TABLE lw_activity ADD COLUMN bom_id VARCHAR(36) NULL AFTER machine_id")
    if have and "sub_assembly_part_no" not in have:
        execute("ALTER TABLE lw_activity ADD COLUMN sub_assembly_part_no VARCHAR(100) NULL AFTER bom_id")
    if have and "finish_state" not in have:
        execute("ALTER TABLE lw_activity ADD COLUMN finish_state VARCHAR(16) NULL AFTER finished_by")
    if have and "finish_payload" not in have:
        execute("ALTER TABLE lw_activity ADD COLUMN finish_payload MEDIUMTEXT NULL AFTER finish_state")
