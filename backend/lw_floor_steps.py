"""Shop-floor /lw steps after Inspection: Sub-Assembly, Laser Welding, and the SA/LW lot tasks.

Scan matching, pending drafts, Finish submits, and the bins those steps fill. Stock writes stay
in ``laser_welding``. ``lw_floor`` owns badges, bin signatures, and the activity row.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from . import laser_welding as lw
from .db import execute, fetch_all, fetch_one

TASK_SUB_ASSEMBLY = "sub_assembly"
TASK_SA_INSPECTION = "sa_inspection"
TASK_SA_REWORK = "sa_rework"
TASK_LASER_WELDING = "laser_welding"
TASK_LW_CLEANING = "lw_cleaning"
TASK_LW_INSPECTION = "lw_inspection"
TASK_LW_REWORK = "lw_rework"

STEP_TASKS = {
    TASK_SUB_ASSEMBLY,
    TASK_SA_INSPECTION,
    TASK_SA_REWORK,
    TASK_LASER_WELDING,
    TASK_LW_CLEANING,
    TASK_LW_INSPECTION,
    TASK_LW_REWORK,
}

STEP_LABELS = {
    TASK_SUB_ASSEMBLY: "Sub-Assembly",
    TASK_SA_INSPECTION: "SA Inspection",
    TASK_SA_REWORK: "SA Re-Work",
    TASK_LASER_WELDING: "Laser Welding",
    TASK_LW_CLEANING: "LW Cleaning",
    TASK_LW_INSPECTION: "LW Inspection",
    TASK_LW_REWORK: "LW Re-Work",
}

STEP_LINE_TYPES = {
    TASK_SUB_ASSEMBLY: lw.LINE_SUB_ASSEMBLY_CONSUME,
    TASK_SA_INSPECTION: lw.LINE_ASSEMBLY_INSPECTION,
    TASK_SA_REWORK: lw.LINE_SUB_ASSEMBLY_REWORK,
    TASK_LASER_WELDING: lw.LINE_WELDING_CONSUME,
    TASK_LW_CLEANING: lw.LINE_ASSEMBLY_CLEANING,
    TASK_LW_INSPECTION: lw.LINE_ASSEMBLY_INSPECTION,
    TASK_LW_REWORK: lw.LINE_WELDING_REWORK,
}

MACHINE_TASKS = {TASK_SUB_ASSEMBLY, TASK_SA_REWORK, TASK_LASER_WELDING, TASK_LW_REWORK}
CONSUME_TASKS = {TASK_SUB_ASSEMBLY, TASK_SA_REWORK, TASK_LASER_WELDING, TASK_LW_REWORK}
SA_MACHINE_TASKS = {TASK_SUB_ASSEMBLY, TASK_SA_REWORK}

BIN_INSPECT = "ip"
BIN_CLEAN = "cl"
BIN_REWORK = "rw"
LOT_BIN_KINDS = {BIN_INSPECT, BIN_CLEAN, BIN_REWORK}


def _lot(lot_id: Any) -> Optional[Dict[str, Any]]:
    if not lot_id:
        return None
    return fetch_one(
        """
        SELECT l.*, b.bom_no, b.product_name AS bom_name
        FROM laser_welding_lot l
        LEFT JOIN bom b ON b.bom_id = l.bom_id
        WHERE l.lot_id = %s
        """,
        (int(lot_id),),
    )


def _bom_no(lot: Dict[str, Any]) -> str:
    return str(lot.get("bom_no") or "").strip() or str(lw._bom_no_for_id(lot.get("bom_id")) or "").strip()


def is_sa_lot(lot: Dict[str, Any]) -> bool:
    return bool(lot) and lw._is_sub_assembly_lot_row(lot, _bom_no(lot) or None)


def is_fg_lot(lot: Dict[str, Any]) -> bool:
    return bool(lot) and lw._is_final_assembly_lot_row(lot, _bom_no(lot) or None)


def is_child_lot(lot: Dict[str, Any]) -> bool:
    return bool(lot) and lot.get("bom_id") is None


def machines_for(task: str) -> List[Dict[str, Any]]:
    mtype = lw._default_sa_machine_type() if task in SA_MACHINE_TASKS else lw._default_lw_machine_type()
    return lw.get_lw_machines(mtype)


def _sa_matches_for_child(part: str) -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT DISTINCT b.bom_id, b.bom_no, b.product_name, TRIM(COALESCE(cu.CU_Name, '')) AS customer_name,
               TRIM(sa.PART_NO) AS sa_part, TRIM(sa.PART_NAME) AS sa_name
        FROM bom b
        LEFT JOIN customer cu ON cu.CU_Id = b.CUST_ID
        INNER JOIN bom_lin_item sa
          ON sa.bom_id = b.bom_id AND UPPER(TRIM(sa.CATEGORY_CODE)) = %s
        INNER JOIN bom_lin_item ch
          ON ch.bom_id = b.bom_id AND ch.PARENT_ITEM_ID = sa.ITEM_ID
        WHERE b.is_latest_version = 'Y' AND TRIM(ch.PART_NO) = %s
        ORDER BY b.bom_no, sa_part
        """,
        (lw.SUB_ASSEMBLY_CATEGORY_CODE, part),
    )
    return [
        {
            "bomId": str(r["bom_id"]),
            "bomNo": str(r.get("bom_no") or ""),
            "productName": str(r.get("product_name") or ""),
            "subAssemblyPartNo": str(r.get("sa_part") or ""),
            "subAssemblyPartName": str(r.get("sa_name") or ""),
            "customerName": str(r.get("customer_name") or "").strip(),
        }
        for r in rows or []
        if r.get("bom_id") and r.get("sa_part")
    ]


def _weld_boms_for_part(part: str, *, sa_lot: bool) -> List[Dict[str, Any]]:
    if sa_lot:
        rows = fetch_all(
            """
            SELECT DISTINCT b.bom_id, b.bom_no, b.product_name, TRIM(COALESCE(cu.CU_Name, '')) AS customer_name
            FROM bom b
            LEFT JOIN customer cu ON cu.CU_Id = b.CUST_ID
            INNER JOIN bom_lin_item sa
              ON sa.bom_id = b.bom_id AND UPPER(TRIM(sa.CATEGORY_CODE)) = %s
            WHERE b.is_latest_version = 'Y' AND TRIM(sa.PART_NO) = %s
            ORDER BY b.bom_no
            """,
            (lw.SUB_ASSEMBLY_CATEGORY_CODE, part),
        )
    else:
        rows = fetch_all(
            """
            SELECT DISTINCT b.bom_id, b.bom_no, b.product_name, TRIM(COALESCE(cu.CU_Name, '')) AS customer_name
            FROM bom b
            LEFT JOIN customer cu ON cu.CU_Id = b.CUST_ID
            INNER JOIN bom_lin_item ch ON ch.bom_id = b.bom_id
            WHERE b.is_latest_version = 'Y'
              AND TRIM(ch.PART_NO) = %s
              AND ch.CATEGORY_CODE = 'SS'
              AND ch.PARENT_ITEM_ID != 0
              AND (
                NOT EXISTS (
                  SELECT 1 FROM bom_lin_item sa
                  WHERE sa.bom_id = b.bom_id AND UPPER(TRIM(sa.CATEGORY_CODE)) = %s
                )
                OR ch.PARENT_ITEM_ID NOT IN (
                  SELECT sa.ITEM_ID FROM bom_lin_item sa
                  WHERE sa.bom_id = b.bom_id AND UPPER(TRIM(sa.CATEGORY_CODE)) = %s
                    AND sa.ITEM_ID IS NOT NULL
                )
              )
            ORDER BY b.bom_no
            """,
            (part, lw.SUB_ASSEMBLY_CATEGORY_CODE, lw.SUB_ASSEMBLY_CATEGORY_CODE),
        )
    return [
        {
            "bomId": str(r["bom_id"]),
            "bomNo": str(r.get("bom_no") or ""),
            "productName": str(r.get("product_name") or ""),
            "customerName": str(r.get("customer_name") or "").strip(),
        }
        for r in rows or []
        if r.get("bom_id")
    ]


def _choice(task: str, qty: int, lot_id: int, **extra: Any) -> Dict[str, Any]:
    needs_machine = task in MACHINE_TASKS
    out = {
        "task": task,
        "label": STEP_LABELS[task],
        "qty": int(qty),
        "targetLotId": int(lot_id),
        "needsMachine": needs_machine,
        "machineType": (lw._default_sa_machine_type() if task in SA_MACHINE_TASKS else lw._default_lw_machine_type())
        if needs_machine else None,
        "machines": machines_for(task) if needs_machine else [],
    }
    out.update(extra)
    if task in CONSUME_TASKS and out.get("bomId"):
        out["children"] = start_kit_children(
            task, str(out.get("bomId") or ""), str(out.get("subAssemblyPartNo") or ""),
        )
    return out


def tasks_for_ok_bin(lot: Dict[str, Any], remaining: int) -> Tuple[List[Dict[str, Any]], str]:
    """OK bin of a child, SA, or FG lot → the next consume / pack / inspect tasks."""
    part = str(lot.get("part_number") or "").strip()
    lot_id = int(lot["lot_id"])
    okayed = min(int(lot.get("total_okayed") or 0), int(remaining))
    if okayed <= 0:
        return [], "Nothing left in this bin."
    if lw._is_part_inspection_part(part) and is_child_lot(lot):
        return [], ""  # caller offers Packing
    tasks: List[Dict[str, Any]] = []
    if is_child_lot(lot):
        for m in _sa_matches_for_child(part):
            tasks.append(_choice(
                TASK_SUB_ASSEMBLY, okayed, lot_id,
                bomId=m["bomId"], bomNo=m["bomNo"], productName=m["productName"],
                subAssemblyPartNo=m["subAssemblyPartNo"], subAssemblyPartName=m["subAssemblyPartName"],
                customerName=m.get("customerName", ""),
            ))
        for m in _weld_boms_for_part(part, sa_lot=False):
            tasks.append(_choice(
                TASK_LASER_WELDING, okayed, lot_id,
                bomId=m["bomId"], bomNo=m["bomNo"], productName=m["productName"],
                customerName=m.get("customerName", ""),
            ))
    elif is_sa_lot(lot):
        for m in _weld_boms_for_part(part, sa_lot=True):
            tasks.append(_choice(
                TASK_LASER_WELDING, okayed, lot_id,
                bomId=m["bomId"], bomNo=m["bomNo"], productName=m["productName"],
                customerName=m.get("customerName", ""),
            ))
    elif is_fg_lot(lot):
        return [], ""  # caller offers Packing
    if not tasks:
        return [], "This OK bin has no Sub-Assembly or Laser Welding step waiting."
    return tasks, ""


def tasks_for_lot_bin(kind: str, lot: Dict[str, Any], remaining: int) -> Tuple[List[Dict[str, Any]], str]:
    lot_id = int(lot["lot_id"])
    part = str(lot.get("part_number") or "").strip()
    bom_id = str(lot.get("bom_id") or "")
    bom_no = _bom_no(lot)
    left = int(remaining)
    if kind == BIN_INSPECT:
        pending = min(int(lot.get("inspection_pending") or 0), left)
        if pending <= 0:
            return [], "Inspection is already done for this lot."
        if is_sa_lot(lot):
            return [_choice(
                TASK_SA_INSPECTION, pending, lot_id,
                bomId=bom_id, bomNo=bom_no, productName=str(lot.get("product_name") or lot.get("bom_name") or ""),
                subAssemblyPartNo=part, subAssemblyPartName=str(lot.get("product_name") or part),
            )], ""
        if is_fg_lot(lot):
            return [_choice(
                TASK_LW_INSPECTION, pending, lot_id,
                bomId=bom_id, bomNo=bom_no, productName=str(lot.get("product_name") or lot.get("bom_name") or ""),
            )], ""
        return [], "This inspection bin is not an SA or LW lot."
    if kind == BIN_CLEAN:
        pending = min(int(lot.get("cleaning_pending") or 0), left)
        if pending <= 0:
            return [], "Cleaning is already done for this lot."
        if not is_fg_lot(lot):
            return [], "This cleaning bin is not an LW lot."
        return [_choice(
            TASK_LW_CLEANING, pending, lot_id,
            bomId=bom_id, bomNo=bom_no, productName=str(lot.get("product_name") or lot.get("bom_name") or ""),
        )], ""
    if kind == BIN_REWORK:
        pending = min(int(lot.get("rework_pending") or 0), left)
        if pending <= 0:
            return [], "Rework is already done for this lot."
        if is_sa_lot(lot):
            return [_choice(
                TASK_SA_REWORK, pending, lot_id,
                bomId=bom_id, bomNo=bom_no, productName=str(lot.get("product_name") or lot.get("bom_name") or ""),
                subAssemblyPartNo=part, subAssemblyPartName=str(lot.get("product_name") or part),
            )], ""
        if is_fg_lot(lot):
            return [_choice(
                TASK_LW_REWORK, pending, lot_id,
                bomId=bom_id, bomNo=bom_no, productName=str(lot.get("product_name") or lot.get("bom_name") or ""),
            )], ""
        return [], "Rework on this lot is done from QA Disposition on the child lot."
    return [], "Nothing to do here."


def children_for(task: str, bom_id: str, sa_part: str = "") -> List[Dict[str, Any]]:
    if task in (TASK_SUB_ASSEMBLY, TASK_SA_REWORK):
        rows = lw.get_sub_assembly_children(bom_id, sa_part)
    else:
        rows = lw.get_laser_welding_bom_children(bom_id)
    out = []
    for r in rows:
        pn = str(r.get("partNo") or "").strip()
        if not pn:
            continue
        is_bo = bool(r.get("isBoPart"))
        lots = lw.get_sub_assembly_child_lots(pn) if task in (TASK_SUB_ASSEMBLY, TASK_SA_REWORK) else lw.get_assembly_child_lots(pn)
        avail = sum(int(x.get("totalOkayed") or 0) for x in lots)
        if is_bo:
            avail = max(avail, int(lw.bo_inventory.fetch_bo_available_qty(pn) or 0))
        out.append({
            "partNo": pn,
            "partName": str(r.get("partName") or pn),
            "bomQty": int(r.get("qty") or 0),
            "isBo": is_bo,
            "availableQty": avail,
            "lots": lots,
        })
    return out


def start_kit_children(task: str, bom_id: str, sa_part: str = "") -> List[Dict[str, Any]]:
    """BOM children the Start sheet lists as scan slots (BO rows stay unscanned)."""
    return [
        {
            "partNo": ch["partNo"],
            "partName": ch["partName"],
            "bomQty": ch["bomQty"],
            "isBo": ch["isBo"],
            "availableQty": ch["availableQty"],
        }
        for ch in children_for(task, bom_id, sa_part)
    ]


def load_start_scans(activity_id: Any) -> List[Dict[str, Any]]:
    if not activity_id:
        return []
    return fetch_all(
        """
        SELECT scan_code, lot_id, part_number
        FROM lw_activity_consume
        WHERE activity_id = %s
        ORDER BY consume_id
        """,
        (int(activity_id),),
    ) or []


def _norm_bin_path(code: Any) -> str:
    text = str(code or "").strip()
    if not text:
        return ""
    if text.startswith("/lwbin/"):
        return text
    if "/lwbin/" in text:
        return "/lwbin/" + text.rsplit("/lwbin/", 1)[-1]
    return "/lwbin/" + text.lstrip("/")


def validate_start_scans(
    task: str,
    bom_id: str,
    sa_part: str,
    start_code: str,
    start_part: str,
    scans: Any,
    resolve_ok_bin,
) -> List[Dict[str, Any]]:
    """Every scannable BOM child needs one matching OK bin before Start."""
    if task not in CONSUME_TASKS:
        return []
    kids = children_for(task, bom_id, sa_part)
    required = {ch["partNo"]: ch for ch in kids if not ch["isBo"]}
    incoming: Dict[str, Dict[str, Any]] = {}
    seen_codes: set = set()
    seen_lots: set = set()
    for raw in scans or []:
        pn = str((raw or {}).get("partNo") or "").strip()
        code = str((raw or {}).get("scanCode") or "").strip()
        if not pn or not code:
            raise ValueError("Each scanned part needs a part number and an OK bin")
        if pn not in required:
            raise ValueError(f"{pn} is not a part to scan for this task")
        if pn in incoming:
            raise ValueError(f"{pn} was scanned twice")
        info = resolve_ok_bin(code)
        path = _norm_bin_path(info.get("code") or code)
        lot_id = int(info.get("lotId") or 0)
        if path in seen_codes or (lot_id and lot_id in seen_lots):
            raise ValueError("The same bin was scanned twice")
        if str(info.get("partNo") or "").strip() != pn:
            raise ValueError(f"That bin is {info.get('partNo')}, not {pn}")
        left = int(info.get("binRemaining") or 0)
        if left <= 0:
            raise ValueError(f"This bin of {pn} is empty")
        incoming[pn] = {
            "partNo": pn,
            "scanCode": path,
            "lotId": lot_id,
            "lotNo": info.get("lotNo") or "",
            "binRemaining": left,
            "consumedQty": 0,
        }
        seen_codes.add(path)
        if lot_id:
            seen_lots.add(lot_id)
    missing = [pn for pn in required if pn not in incoming]
    if missing:
        raise ValueError("Scan the OK bin for " + ", ".join(missing))
    if task not in (TASK_SA_REWORK, TASK_LW_REWORK):
        start_info = resolve_ok_bin(start_code)
        start_pn = str(start_info.get("partNo") or start_part or "").strip()
        hit = incoming.get(start_pn)
        start_lot = int(start_info.get("lotId") or 0)
        start_path = _norm_bin_path(start_info.get("code") or start_code)
        if not hit or int(hit.get("lotId") or 0) != start_lot or hit.get("scanCode") != start_path:
            raise ValueError(f"The bin scanned to start must be the OK bin for {start_pn}")
    return [incoming[pn] for pn in required]


def bo_lot_for(part: str, need: int) -> Optional[Dict[str, Any]]:
    lots = lw.get_sub_assembly_child_lots(part)
    for lot in lots:
        if int(lot.get("totalOkayed") or 0) >= need:
            return lot
    return lots[0] if lots else None


def find_draft(task: str, activity: Dict[str, Any], ops_csv: str, work_date: str) -> Optional[int]:
    line_type = STEP_LINE_TYPES[task]
    bom_id = str(activity.get("bom_id") or "")
    sa_part = str(activity.get("sub_assembly_part_no") or "")
    part = sa_part if task in (TASK_SUB_ASSEMBLY, TASK_SA_INSPECTION, TASK_SA_REWORK) else str(activity.get("part_number") or "")
    if task in (TASK_LASER_WELDING, TASK_LW_CLEANING, TASK_LW_INSPECTION, TASK_LW_REWORK):
        lot = _lot(activity.get("target_lot_id"))
        part = _bom_no(lot) if lot else part
        if task in (TASK_LW_CLEANING, TASK_LW_INSPECTION) and lot:
            part = _bom_no(lot)
    row = fetch_one(
        """
        SELECT line_id FROM laser_welding_line
        WHERE lot_id IS NULL AND line_type = %s AND bom_id = %s
          AND part_number = %s AND operator_ids = %s
          AND production_date = %s AND source_lot_no = %s
        ORDER BY line_id LIMIT 1
        """,
        (line_type, bom_id, part, ops_csv, work_date, lw.SESSION_SOURCE_LOT),
    )
    return int(row["line_id"]) if row else None


def ensure_draft(
    task: str,
    *,
    bom_id: str,
    sa_part: str,
    operator_id: int,
    machine_id: Optional[int],
    work_date: str,
    created_by: Optional[int],
) -> Tuple[int, bool]:
    ops_csv = lw._resolve_operator_ids(str(int(operator_id)))
    probe = {"bom_id": bom_id, "sub_assembly_part_no": sa_part, "part_number": sa_part, "target_lot_id": None}
    if task in (TASK_LASER_WELDING, TASK_LW_REWORK, TASK_LW_CLEANING, TASK_LW_INSPECTION):
        bom = fetch_one("SELECT bom_no FROM bom WHERE bom_id = %s", (bom_id,))
        probe["part_number"] = str((bom or {}).get("bom_no") or "")
    existing = find_draft(task, probe, ops_csv, work_date)
    if existing:
        if machine_id and task in MACHINE_TASKS:
            execute("UPDATE laser_welding_line SET machine_id = %s WHERE line_id = %s AND lot_id IS NULL",
                    (int(machine_id), existing))
        return existing, False
    if task == TASK_SUB_ASSEMBLY:
        res = lw.create_pending_sub_assembly(sa_part, ops_csv, work_date, int(machine_id or 0), bom_id=bom_id, created_by=created_by)
    elif task == TASK_LASER_WELDING:
        res = lw.create_pending_assembly(bom_id, ops_csv, int(machine_id or 0), work_date, created_by=created_by)
    elif task == TASK_SA_REWORK:
        res = lw.create_pending_rework_sub_assembly(sa_part, ops_csv, work_date, bom_id=bom_id, created_by=created_by)
        line_id = int(res.get("draftLineId") or res.get("lineId") or 0)
        if line_id and machine_id:
            execute("UPDATE laser_welding_line SET machine_id = %s WHERE line_id = %s", (int(machine_id), line_id))
    elif task == TASK_LW_REWORK:
        res = lw.create_pending_rework_weld(bom_id, ops_csv, int(machine_id or 0), work_date, created_by=created_by)
    elif task == TASK_SA_INSPECTION:
        res = lw.create_pending_cleaning(bom_id, ops_csv, work_date, created_by=created_by, sub_assembly_part_no=sa_part, scope="sa_cleaning")
    elif task == TASK_LW_CLEANING:
        res = lw.create_pending_cleaning(bom_id, ops_csv, work_date, created_by=created_by, scope="lw_cleaning")
    elif task == TASK_LW_INSPECTION:
        res = lw.create_pending_cleaning(bom_id, ops_csv, work_date, created_by=created_by, scope="lw_inspection")
    else:
        raise ValueError("Unknown task")
    line_id = int(res.get("draftLineId") or res.get("lineId") or 0)
    if not line_id:
        line_id = find_draft(task, probe, ops_csv, work_date) or 0
    if not line_id:
        raise ValueError("Pending row could not be created — try again")
    return line_id, True


def form_for(
    activity: Dict[str, Any],
    lot: Dict[str, Any],
    remaining: int,
    resolve_bin=None,
) -> Dict[str, Any]:
    task = str(activity.get("task") or "")
    bom_id = str(activity.get("bom_id") or lot.get("bom_id") or "")
    sa_part = str(activity.get("sub_assembly_part_no") or "")
    out: Dict[str, Any] = {
        "lot": {
            "lotId": int(lot["lot_id"]),
            "lotNo": lot.get("new_lot_no") or "",
            "partNo": lot.get("part_number") or "",
            "totalOkayed": int(lot.get("total_okayed") or 0),
            "inspectionPending": int(lot.get("inspection_pending") or 0),
            "cleaningPending": int(lot.get("cleaning_pending") or 0),
            "reworkPending": int(lot.get("rework_pending") or 0),
            "availableQty": remaining,
        },
        "bomId": bom_id,
        "bomNo": _bom_no(lot),
        "subAssemblyPartNo": sa_part,
        "machineId": activity.get("machine_id"),
    }
    if task in CONSUME_TASKS:
        kids = children_for(task, bom_id, sa_part)
        start_part = str(activity.get("part_number") or "")
        stored = {
            str(r.get("part_number") or "").strip(): r
            for r in load_start_scans(activity.get("activity_id"))
        }
        kit = bool(stored)
        cap = remaining
        for ch in kids:
            ch["locked"] = False
            if ch["isBo"]:
                ch["childLotId"] = None
                ch["lotNo"] = ""
                ch["scanCode"] = ""
                continue
            row = stored.get(ch["partNo"])
            if row:
                scan = _norm_bin_path(row.get("scan_code") or "")
                ch["scanCode"] = scan
                ch["childLotId"] = int(row["lot_id"]) if row.get("lot_id") else None
                ch["locked"] = True
                left = remaining if ch["partNo"] == start_part else 0
                lot_no = lot.get("new_lot_no") or ""
                if resolve_bin and scan:
                    try:
                        info = resolve_bin(scan)
                        left = int(info.get("binRemaining") or 0)
                        ch["binQty"] = int(info.get("binQty") or 0)
                        lot_no = info.get("lotNo") or lot_no
                    except Exception:  # noqa: BLE001 - form still shows the stored scan
                        pass
                ch["lotNo"] = lot_no
                ch["binRemaining"] = left
                bom = max(1, int(ch.get("bomQty") or 1))
                cap = min(cap, left // bom)
            elif not kit:
                ch["locked"] = ch["partNo"] == start_part
                if ch["locked"]:
                    ch["scanCode"] = activity.get("scan_code") or ""
                    ch["childLotId"] = int(lot["lot_id"])
                    ch["lotNo"] = lot.get("new_lot_no") or ""
                    ch["binRemaining"] = remaining
        for ch in kids:
            if not ch["isBo"]:
                continue
            bom = max(1, int(ch.get("bomQty") or 1))
            best = max((int(x.get("totalOkayed") or 0) for x in (ch.get("lots") or [])), default=0)
            cap = min(cap, best // bom)
        out["children"] = kids
        cap_field = "reworkPending" if task in (TASK_SA_REWORK, TASK_LW_REWORK) else "availableQty"
        out["lot"]["availableQty"] = min(cap, int(out["lot"].get(cap_field) or remaining))
    elif task == TASK_LW_CLEANING:
        out["lot"]["availableQty"] = min(remaining, int(lot.get("cleaning_pending") or 0))
    elif task in (TASK_SA_INSPECTION, TASK_LW_INSPECTION):
        out["lot"]["availableQty"] = min(remaining, int(lot.get("inspection_pending") or 0))
    return out


def save_consumes(activity_id: int, rows: List[Dict[str, Any]]) -> None:
    execute("DELETE FROM lw_activity_consume WHERE activity_id = %s", (int(activity_id),))
    for r in rows:
        execute(
            """
            INSERT INTO lw_activity_consume (activity_id, scan_code, lot_id, part_number, consumed_qty)
            VALUES (%s, %s, %s, %s, %s)
            """,
            (
                int(activity_id),
                str(r.get("scanCode") or "")[:160],
                int(r["lotId"]) if r.get("lotId") else None,
                str(r.get("partNo") or "")[:100],
                int(r.get("consumedQty") or 0),
            ),
        )


def consumed_from_bin(bin_path: str) -> int:
    row = fetch_one(
        """
        SELECT COALESCE(SUM(c.consumed_qty), 0) AS n
        FROM lw_activity_consume c
        JOIN lw_activity a ON a.activity_id = c.activity_id
        WHERE c.scan_code = %s
          AND (a.status = 'done'
               OR (a.status = 'open' AND a.finish_state IN ('welded', 'inspecting', 'posted')))
        """,
        (bin_path,),
    )
    return int((row or {}).get("n") or 0)


def _consumptions_from_body(
    task: str,
    body: Dict[str, Any],
    children: List[Dict[str, Any]],
    start_lot: Dict[str, Any],
    start_scan: str,
    start_remaining: int,
    resolve_ok_bin,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    qty = int(body.get("weldQty") or body.get("reworkQty") or 0)
    if qty <= 0:
        raise ValueError("Enter the quantity")
    incoming_rows: Dict[str, List[Dict[str, Any]]] = {}
    for c in body.get("consumptions") or []:
        key = str(c.get("partNo") or "").strip()
        if key:
            incoming_rows.setdefault(key, []).append(c)
    incoming = {key: rows[0] for key, rows in incoming_rows.items()}
    consumptions: List[Dict[str, Any]] = []
    stored: List[Dict[str, Any]] = []
    start_part = str(start_lot.get("part_number") or "").strip()
    for ch in children:
        pn = ch["partNo"]
        need_ok = int(ch["bomQty"]) * qty
        if ch["isBo"] and len(incoming_rows.get(pn) or []) > 1:
            lots = ch.get("lots") or lw.get_sub_assembly_child_lots(pn)
            seen_lots = set()
            good_total = 0
            for row in incoming_rows[pn]:
                scrap = int(row.get("scrapQty") or 0)
                consumed = int(row.get("consumedQty") or 0)
                child_lot_id = int(row.get("childLotId") or 0)
                if consumed <= 0 and not child_lot_id and scrap <= 0:
                    continue
                if not child_lot_id:
                    raise ValueError(f"Pick the bought-out lot for {pn}")
                if child_lot_id in seen_lots:
                    raise ValueError(f"Duplicate bought-out lot for {pn}")
                seen_lots.add(child_lot_id)
                if consumed <= 0:
                    raise ValueError(f"Enter the used quantity for {pn}")
                if scrap > consumed:
                    raise ValueError(f"{pn}: scrap cannot exceed qty taken")
                if scrap > 0 and not str(row.get("scrapRemark") or "").strip():
                    raise ValueError(f"Scrap remark is required for {pn}")
                match = next((x for x in lots if int(x.get("lotId") or 0) == child_lot_id), None)
                if not match:
                    raise ValueError(f"That lot is not a bought-out lot for {pn}")
                okayed = int(match.get("totalOkayed") or 0)
                if consumed > okayed:
                    raise ValueError(f"Only {okayed} okayed in that lot of {pn}")
                good_total += consumed - scrap
                consumptions.append({
                    "partNumber": pn,
                    "childLotId": child_lot_id,
                    "consumedQty": consumed,
                    "qaQty": 0,
                    "scrapQty": scrap,
                    "qaRemark": None,
                    "scrapRemark": str(row.get("scrapRemark") or "").strip() or None,
                })
                stored.append({"scanCode": "", "lotId": child_lot_id, "partNo": pn, "consumedQty": consumed})
            if good_total != need_ok:
                raise ValueError(f"{pn}: need {need_ok} good pieces for this quantity")
            continue
        row = incoming.get(pn) or {}
        scrap = int(row.get("scrapQty") or 0)
        qa = 0 if ch["isBo"] else int(row.get("qaQty") or 0)
        consumed = int(row.get("consumedQty") or 0)
        if consumed <= 0:
            consumed = need_ok + qa + scrap if not ch["isBo"] else need_ok + scrap
        welded = consumed - scrap if ch["isBo"] else consumed - qa - scrap
        if welded != need_ok:
            raise ValueError(f"{pn}: need {need_ok} good pieces for this quantity")
        if scrap > 0 and not str(row.get("scrapRemark") or "").strip():
            raise ValueError(f"Scrap remark is required for {pn}")
        if qa > 0 and not str(row.get("qaRemark") or "").strip():
            raise ValueError(f"QA remark is required for {pn}")
        scan = str(ch.get("scanCode") or row.get("scanCode") or "").strip()
        child_lot_id = int(row.get("childLotId") or ch.get("childLotId") or 0)
        if ch["isBo"]:
            if not child_lot_id:
                raise ValueError(f"Pick the bought-out lot for {pn}")
            lots = ch.get("lots") or lw.get_sub_assembly_child_lots(pn)
            match = next((x for x in lots if int(x.get("lotId") or 0) == child_lot_id), None)
            if not match:
                raise ValueError(f"That lot is not a bought-out lot for {pn}")
            okayed = int(match.get("totalOkayed") or 0)
            if consumed > okayed:
                raise ValueError(f"Only {okayed} okayed in that lot of {pn}")
            scan = ""
        else:
            if not scan and pn == start_part:
                scan = start_scan
                child_lot_id = int(start_lot["lot_id"])
            if not scan:
                raise ValueError(f"Scan the OK bin for {pn}")
            info = resolve_ok_bin(scan)
            if str(info.get("partNo") or "").strip() != pn:
                raise ValueError(f"That bin is {info.get('partNo')}, not {pn}")
            child_lot_id = int(info["lotId"])
            left = int(info.get("binRemaining") or 0)
            if pn == start_part and start_scan and _norm_bin_path(scan) == _norm_bin_path(start_scan):
                left = min(left, start_remaining) if start_remaining < 10**9 else left
            if consumed > left:
                raise ValueError(f"Only {left} left in the bin of {pn}")
        consumptions.append({
            "partNumber": pn,
            "childLotId": child_lot_id,
            "consumedQty": consumed,
            "qaQty": qa,
            "scrapQty": scrap,
            "qaRemark": str(row.get("qaRemark") or "").strip() or None,
            "scrapRemark": str(row.get("scrapRemark") or "").strip() or None,
        })
        stored.append({"scanCode": scan, "lotId": child_lot_id, "partNo": pn, "consumedQty": consumed})
    return consumptions, stored


def finish_step(
    activity: Dict[str, Any],
    body: Dict[str, Any],
    *,
    draft_id: int,
    minutes: int,
    user_id: Optional[int],
    resolve_ok_bin,
    bin_remaining_of,
    checkpoint=None,
    resume: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    task = str(activity["task"])

    def _mark(state: str, payload: Dict[str, Any]) -> None:
        if checkpoint:
            checkpoint(state, payload)

    work_date = str(activity.get("work_date") or "")[:10]
    operator_id = int(activity["operator_id"])
    ops_csv = lw._resolve_operator_ids(str(operator_id))
    ot_flag = body.get("otFlag")
    lot = _lot(activity.get("target_lot_id"))
    if not lot:
        raise ValueError("Lot not found")
    scan = str(activity.get("scan_code") or "")
    remaining = bin_remaining_of(scan) if scan.startswith("/lwbin/") else 10**9
    form = form_for(activity, lot, remaining, resolve_bin=resolve_ok_bin)
    parent_qa = int(body.get("qaQty") or 0)
    parent_scrap = int(body.get("scrapQty") or 0)
    qa_remark = str(body.get("qaRemark") or "").strip() or None
    scrap_remark = str(body.get("scrapRemark") or "").strip() or None

    if task in CONSUME_TASKS:
        qty = int(body.get("weldQty") or body.get("reworkQty") or 0)
        if resume and resume.get("state") in ("welded", "inspecting", "posted"):
            result = resume.get("result") or {}
            stored = list(resume.get("stored") or [])
            qty = int(resume.get("qty") or qty)
            parent_qa = int(resume.get("parentQa") or 0)
            parent_scrap = int(resume.get("parentScrap") or 0)
            qa_remark = resume.get("qaRemark")
            scrap_remark = resume.get("scrapRemark")
        else:
            cap = int(form["lot"]["availableQty"])
            if qty <= 0:
                raise ValueError("Enter the quantity")
            if qty > cap:
                raise ValueError(f"Only {cap} can be processed from these bins")
            # Check the parent QA / scrap before the weld is written, so a rejected
            # follow-up cannot leave a weld behind that a retry would write again.
            if parent_qa + parent_scrap > qty:
                raise ValueError("QA + Scrap cannot exceed the quantity")
            if parent_scrap > 0 and not scrap_remark:
                raise ValueError("Scrap remark is required when scrap > 0")
            if parent_qa > 0 and not qa_remark:
                raise ValueError("QA remark is required when QA > 0")
            consumptions, stored = _consumptions_from_body(
                task, body, form["children"], lot, scan, remaining, resolve_ok_bin,
            )
            _mark("posting", {"qty": qty})
            result = _weld(
                task, draft_id, work_date, lot, qty, minutes, consumptions, ops_csv, user_id, ot_flag,
            )
            progress = {
                "state": "welded",
                "result": result,
                "stored": stored,
                "qty": qty,
                "inspectedQty": qty,
                "parentQa": parent_qa,
                "parentScrap": parent_scrap,
                "qaRemark": qa_remark,
                "scrapRemark": scrap_remark,
                "minutes": minutes,
            }
            if parent_qa or parent_scrap:
                _mark("welded", progress)
            else:
                _mark("posted", {**progress, "state": "posted"})
        if parent_qa or parent_scrap:
            if not (resume and resume.get("state") == "posted"):
                if resume and resume.get("state") == "inspecting":
                    raise ValueError(
                        "This finish was interrupted while QA and scrap were being saved. "
                        "Check the laser welding records for this lot before doing anything else with this task."
                    )
                _mark("inspecting", {
                    **(resume or {}),
                    "state": "inspecting",
                    "result": result,
                    "stored": stored,
                    "qty": qty,
                    "inspectedQty": qty,
                    "parentQa": parent_qa,
                    "parentScrap": parent_scrap,
                    "qaRemark": qa_remark,
                    "scrapRemark": scrap_remark,
                    "minutes": minutes,
                })
                try:
                    lw.apply_weld_inspection(
                        lot_id=int(result.get("lotId") or lot["lot_id"]),
                        work_date=work_date,
                        qa_qty=parent_qa,
                        scrap_qty=parent_scrap,
                        operator_ids=ops_csv,
                        time_taken_minutes=minutes,
                        scrap_remark=scrap_remark,
                        qa_remark=qa_remark,
                        processed_by=user_id,
                        ot_flag=ot_flag,
                    )
                except ValueError:
                    _mark("welded", {
                        "state": "welded",
                        "result": result,
                        "stored": stored,
                        "qty": qty,
                        "inspectedQty": qty,
                        "parentQa": parent_qa,
                        "parentScrap": parent_scrap,
                        "qaRemark": qa_remark,
                        "scrapRemark": scrap_remark,
                        "minutes": minutes,
                    })
                    raise
                _mark("posted", {
                    "state": "posted",
                    "result": result,
                    "stored": stored,
                    "qty": qty,
                    "inspectedQty": qty,
                    "parentQa": parent_qa,
                    "parentScrap": parent_scrap,
                    "minutes": minutes,
                })
        save_consumes(int(activity["activity_id"]), stored)
        lot_id = int(result.get("lotId") or lot["lot_id"])
        ref = str(result.get("newLotNo") or lot.get("new_lot_no") or "")
        return {"result": result, "lotId": lot_id, "resultRef": ref, "lineType": STEP_LINE_TYPES[task]}

    inspected = int(body.get("inspectedQty") or 0)
    if resume and resume.get("state") == "posted":
        result = resume.get("result") or {}
        inspected = int(resume.get("inspectedQty") or inspected)
    else:
        cap = int(form["lot"]["availableQty"])
        if inspected <= 0:
            raise ValueError("Enter the quantity")
        if inspected > cap:
            raise ValueError(f"Only {cap} can be processed from this bin")
        if task == TASK_LW_CLEANING:
            parent_qa = 0
            parent_scrap = 0
        elif parent_qa + parent_scrap > inspected:
            raise ValueError("QA + Scrap cannot exceed Inspected")
        if parent_scrap > 0 and not scrap_remark:
            raise ValueError("Scrap remark is required when scrap > 0")
        if parent_qa > 0 and not qa_remark:
            raise ValueError("QA remark is required when QA > 0")
        _mark("posting", {"inspectedQty": inspected})
        result = lw.inspect_assembly(
            draft_line_id=draft_id,
            work_date=work_date,
            lines=[{
                "targetLotId": int(lot["lot_id"]),
                "sourceLotNo": lot.get("new_lot_no") or "",
                "noOfComp": cap,
                "availableQty": cap,
                "inspectedQty": inspected,
                "qaQty": parent_qa,
                "scrapQty": parent_scrap,
                "qaRemark": qa_remark if parent_qa > 0 else None,
                "scrapRemark": scrap_remark if parent_scrap > 0 else None,
            }],
            time_taken_minutes=minutes,
            processed_by=user_id,
            ot_flag=ot_flag,
        )
        _mark("posted", {"state": "posted", "result": result, "inspectedQty": inspected, "minutes": minutes})
    save_consumes(int(activity["activity_id"]), [{
        "scanCode": scan, "lotId": int(lot["lot_id"]),
        "partNo": lot.get("part_number") or "", "consumedQty": inspected,
    }])
    return {
        "result": result,
        "lotId": int(lot["lot_id"]),
        "resultRef": str(lot.get("new_lot_no") or ""),
        "lineType": STEP_LINE_TYPES[task],
    }


def _weld(task, draft_id, work_date, lot, qty, minutes, consumptions, ops_csv, user_id, ot_flag):
    if task == TASK_SUB_ASSEMBLY:
        return lw.weld_sub_assembly(draft_id, work_date, qty, minutes, consumptions, ops_csv, user_id, ot_flag)
    if task == TASK_LASER_WELDING:
        return lw.weld_assembly(draft_id, work_date, qty, minutes, consumptions, ops_csv, user_id, ot_flag)
    if task == TASK_SA_REWORK:
        return lw.weld_rework_sub_assembly(
            draft_id, work_date, int(lot["lot_id"]), qty, minutes, consumptions, ops_csv, user_id, ot_flag,
        )
    return lw.weld_rework_assembly(
        draft_id, work_date, int(lot["lot_id"]), qty, minutes, consumptions, ops_csv, user_id, ot_flag,
    )


def lot_bin_qty(kind: str, lot: Dict[str, Any]) -> int:
    lot_id = int(lot["lot_id"])
    if kind == BIN_INSPECT:
        inspected = fetch_one(
            """
            SELECT COALESCE(SUM(inspected_qty), 0) AS n
            FROM laser_welding_line
            WHERE lot_id = %s AND line_type = %s
            """,
            (lot_id, lw.LINE_ASSEMBLY_INSPECTION),
        )
        return int(lot.get("inspection_pending") or 0) + int((inspected or {}).get("n") or 0)
    if kind == BIN_CLEAN:
        cleaned = fetch_one(
            """
            SELECT COALESCE(SUM(inspected_qty), 0) AS n
            FROM laser_welding_line
            WHERE lot_id = %s AND line_type = %s
            """,
            (lot_id, lw.LINE_ASSEMBLY_CLEANING),
        )
        return int(lot.get("cleaning_pending") or 0) + int((cleaned or {}).get("n") or 0)
    if kind == BIN_REWORK:
        # Rework consume lines store child qty. The bin holds parent pieces sent by QA Disposition.
        sent = fetch_one(
            """
            SELECT COALESCE(SUM(rework_qty), 0) AS n
            FROM laser_welding_line
            WHERE lot_id = %s AND line_type = %s
            """,
            (lot_id, lw.LINE_QA_DISPOSITION),
        )
        pending = int(lot.get("rework_pending") or 0)
        return max(pending, int((sent or {}).get("n") or 0))
    return 0


def bins_after_finish(task: str, lot_id: int, line: Optional[Dict[str, Any]], tag_id: Optional[int],
                      make_bin, produced_qty: int = 0, leftover_qty: int = 0) -> List[Dict[str, Any]]:
    """Bins this step filled. Quantities are what this step put in, not the lot's current remainder."""
    lot = _lot(lot_id)
    if not lot:
        return []
    part = str(lot.get("part_number") or "")
    bom_name = str(lot.get("bom_name") or "").strip()
    product_name = str(lot.get("product_name") or "").strip()
    if is_sa_lot(lot):
        name = (product_name if product_name and product_name != part else "") or lw._part_inspection_display_name(part) or ""
    else:
        name = bom_name or (product_name if product_name and product_name != part else "") or lw._part_inspection_display_name(part) or ""
    common = dict(
        part=part, part_name=name, lot_no=str(lot.get("new_lot_no") or ""), lot_id=int(lot["lot_id"]),
        work_date=lot.get("work_date"), operator_names="", tag_id=tag_id,
        process=STEP_LABELS.get(task, task),
    )
    if line:
        common["operator_names"] = lw._fetch_operators_csv(line.get("operator_ids") or "")
        common["work_date"] = line.get("production_date") or common["work_date"]
    out: List[Dict[str, Any]] = []
    qty = int(produced_qty or 0)
    if task in (TASK_SUB_ASSEMBLY, TASK_SA_REWORK):
        if qty > 0:
            out.append(make_bin(BIN_INSPECT, int(lot["lot_id"]), qty=qty, next_step="SA Inspection", **common))
    elif task in (TASK_LASER_WELDING, TASK_LW_REWORK):
        if qty > 0:
            out.append(make_bin(BIN_CLEAN, int(lot["lot_id"]), qty=qty, next_step="LW Cleaning", **common))
    elif task == TASK_LW_CLEANING:
        if qty > 0:
            out.append(make_bin(BIN_INSPECT, int(lot["lot_id"]), qty=qty, next_step="LW Inspection", **common))
    elif task in (TASK_SA_INSPECTION, TASK_LW_INSPECTION) and line:
        ok = max(0, int(line.get("inspected_qty") or 0) - int(line.get("qa_qty") or 0) - int(line.get("scrap_qty") or 0))
        qa = int(line.get("qa_qty") or 0)
        if ok > 0:
            nxt = "Laser Welding" if task == TASK_SA_INSPECTION else "Packing"
            out.append(make_bin("ok", int(line["line_id"]), qty=ok, next_step=nxt, **common))
        if qa > 0:
            out.append(make_bin("qa", int(line["line_id"]), qty=qa, next_step="QA Disposition", **common))
        left = int(leftover_qty or 0)
        if left > 0:
            nxt = "SA Inspection" if task == TASK_SA_INSPECTION else "LW Inspection"
            out.append(make_bin(BIN_INSPECT, int(lot["lot_id"]), qty=left, next_step=nxt, **common))
    return out
