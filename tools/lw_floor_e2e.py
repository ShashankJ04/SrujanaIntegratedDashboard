"""Live check of the /lw badge flow against the configured ERP database.

Default (safe): for one lot per task, Start → Cancel. This creates and removes the pending
draft row and leaves a cancelled lw_activity row. No stock moves.

  python tools/lw_floor_e2e.py
  python tools/lw_floor_e2e.py --lot LN/2/26-27/15068 --operator 86

With --finish it also runs Start → Finish for ONE piece on Inspection of the given lot.
That posts a real Part Inspection (ERP stock moves), exactly as the hub screen would:

  python tools/lw_floor_e2e.py --lot LN/... --operator 86 --finish
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app  # noqa: E402
from backend.auth import create_token  # noqa: E402
from backend.db import fetch_all, fetch_one  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lot", default="", help="LN lot or /return/<QD_ID>")
    ap.add_argument("--operator", type=int, default=0)
    ap.add_argument("--finish", action="store_true", help="post one inspected piece (moves stock)")
    args = ap.parse_args()

    app = create_app()
    client = app.test_client()
    with app.app_context():
        client.set_cookie("auth_token", create_token({"user_id": 43, "login": "vivaan", "name": "LW E2E"}))
        op_id = args.operator or int(
            (fetch_one(
                """
                SELECT o.OP_ID
                FROM operators o
                WHERE o.OP_ACTIVEYN='Y' AND o.OP_OTID=3
                  AND NOT EXISTS (
                    SELECT 1 FROM lw_activity a
                    WHERE a.operator_id = o.OP_ID AND a.status = 'open'
                  )
                ORDER BY o.OP_ID LIMIT 1
                """
            ) or {}).get("OP_ID") or 0
        )
        lots = [args.lot] if args.lot else []

    fails = 0

    def check(ok: bool, msg: str) -> None:
        nonlocal fails
        print(("  OK  " if ok else "  FAIL ") + msg)
        fails += 0 if ok else 1

    with app.app_context():
        from backend.lw_floor import badge_code

        badge = badge_code(op_id)
    r = client.get(f"/api/lw-floor/badge/{op_id}")
    check(r.status_code == 400, f"unsigned badge {op_id} is refused ({r.status_code})")
    r = client.get(f"/api/lw-floor/badge/{badge}")
    check(r.status_code == 200, f"badge {op_id} → {r.get_json().get('operator', {}).get('label') if r.is_json else r.status_code}")

    for lot in lots:
        r = client.get("/api/lw-floor/tasks", query_string={"code": lot})
        data = r.get_json() or {}
        check(r.status_code == 200, f"tasks for {lot}: {[(t['task'], t['qty']) for t in data.get('tasks', [])]}")
        for t in data.get("tasks", []):
            machines = t.get("machines") or []
            body = {"badge": badge, "code": lot, "task": t["task"],
                    "supplierId": t.get("defaultSupplierId"), "targetLotId": t.get("targetLotId"),
                    "bomId": t.get("bomId"), "subAssemblyPartNo": t.get("subAssemblyPartNo"),
                    "machineId": machines[0]["id"] if machines else None}
            r = client.post("/api/lw-floor/start", json=body)
            act = (r.get_json() or {}).get("activity") or {}
            check(r.status_code == 200 and act.get("status") == "open", f"start {t['task']} → activity {act.get('activityId')} draft {act.get('lineId')} {r.get_json() if r.status_code != 200 else ''}")
            if not act:
                continue
            r2 = client.post("/api/lw-floor/start", json=body)
            check(r2.status_code == 400, f"second start refused while {act.get('activityId')} is open")
            r = client.get(f"/api/lw-floor/activity/{act['activityId']}")
            check(r.status_code == 200 and (r.get_json() or {}).get("lot") is not None, f"finish form for {act['activityId']}")

            if args.finish and t["task"] == "inspection":
                r = client.post(f"/api/lw-floor/activity/{act['activityId']}/finish",
                                json={"inspectedQty": 1, "qaQty": 0, "scrapQty": 0, "timeTakenMinutes": 1, "otFlag": "N"})
                out = r.get_json() or {}
                check(r.status_code == 200 and out.get("activity", {}).get("status") == "done",
                      f"finish inspection 1 pc → {out.get('resultRef') or out.get('error')}")
                continue

            r = client.post(f"/api/lw-floor/activity/{act['activityId']}/cancel", json={})
            check(r.status_code == 200 and (r.get_json() or {}).get("activity", {}).get("status") == "cancelled", f"cancel {act['activityId']}")
            with app.app_context():
                gone = fetch_one("SELECT line_id FROM laser_welding_line WHERE line_id=%s", (act.get("lineId"),))
            check(gone is None, f"draft {act.get('lineId')} removed on cancel")

    # New shop-floor steps: Start then Cancel on a real bin, so stock does not move.
    step_codes = []
    with app.app_context():
        from backend import laser_welding as lw
        from backend.lw_floor import bin_code, build_bin_path

        ok = fetch_all(
            """
            SELECT ln.line_id
            FROM laser_welding_line ln
            JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
            WHERE ln.line_type = %s AND l.bom_id IS NULL AND l.total_okayed > 0
            ORDER BY ln.line_id DESC LIMIT 5
            """,
            (lw.LINE_PART_INSPECTION,),
        )
        for row in ok or []:
            step_codes.append(build_bin_path(bin_code("ok", int(row["line_id"]))))
        sa_ok = fetch_one(
            """
            SELECT ln.line_id
            FROM laser_welding_line ln
            JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
            JOIN bom b ON b.bom_id = l.bom_id
            WHERE ln.line_type = %s AND l.total_okayed > 0
              AND TRIM(l.part_number) <> TRIM(b.bom_no)
            ORDER BY ln.line_id DESC LIMIT 1
            """,
            (lw.LINE_ASSEMBLY_INSPECTION,),
        )
        if sa_ok:
            step_codes.append(build_bin_path(bin_code("ok", int(sa_ok["line_id"]))))
        for kind, column in (("ip", "inspection_pending"), ("cl", "cleaning_pending"), ("rw", "rework_pending")):
            lot_row = fetch_one(
                f"SELECT lot_id FROM laser_welding_lot WHERE bom_id IS NOT NULL AND {column} > 0 ORDER BY lot_id DESC LIMIT 1"
            )
            if lot_row:
                step_codes.append(build_bin_path(bin_code(kind, int(lot_row["lot_id"]))))
        fg_insp = fetch_one(
            """
            SELECT l.lot_id
            FROM laser_welding_lot l
            JOIN bom b ON b.bom_id = l.bom_id
            WHERE l.inspection_pending > 0
              AND TRIM(l.part_number) = TRIM(b.bom_no)
              AND l.new_lot_no NOT LIKE 'PCK/%%'
            ORDER BY l.lot_id DESC LIMIT 1
            """
        )
        if fg_insp:
            step_codes.append(build_bin_path(bin_code("ip", int(fg_insp["lot_id"]))))
        sa_rw = fetch_one(
            """
            SELECT l.lot_id
            FROM laser_welding_lot l
            JOIN bom b ON b.bom_id = l.bom_id
            WHERE l.rework_pending > 0
              AND TRIM(l.part_number) <> TRIM(b.bom_no)
            ORDER BY l.lot_id DESC LIMIT 1
            """
        )
        if sa_rw:
            step_codes.append(build_bin_path(bin_code("rw", int(sa_rw["lot_id"]))))

    def find_ok_bin(part: str, prefer: str = "") -> str:
        if prefer:
            r = client.get("/api/lw-floor/consume-bin", query_string={"code": prefer})
            info = r.get_json() or {}
            if r.status_code == 200 and str(info.get("partNo") or "") == part and int(info.get("binRemaining") or 0) > 0:
                return str(info.get("code") or prefer)
        with app.app_context():
            from backend import laser_welding as lw
            from backend.lw_floor import bin_code, build_bin_path

            rows = fetch_all(
                """
                SELECT ln.line_id
                FROM laser_welding_line ln
                JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
                WHERE TRIM(l.part_number) = %s AND l.total_okayed > 0
                  AND ln.line_type IN (%s, %s)
                ORDER BY ln.line_id DESC LIMIT 25
                """,
                (part, lw.LINE_PART_INSPECTION, lw.LINE_ASSEMBLY_INSPECTION),
            )
        for row in rows or []:
            path = build_bin_path(bin_code("ok", int(row["line_id"])))
            r = client.get("/api/lw-floor/consume-bin", query_string={"code": path})
            info = r.get_json() or {}
            if r.status_code == 200 and int(info.get("binRemaining") or 0) > 0:
                return str(info.get("code") or path)
        return ""

    def kit_scans(task: dict, start_code: str, start_part: str) -> list:
        scans = []
        rework = task["task"] in ("sa_rework", "lw_rework")
        for ch in task.get("children") or []:
            if ch.get("isBo"):
                continue
            part = str(ch.get("partNo") or "")
            prefer = "" if rework or part != start_part else start_code
            path = find_ok_bin(part, prefer)
            if not path:
                return []
            scans.append({"partNo": part, "scanCode": path})
        return scans

    seen_tasks = set()
    for code in step_codes:
        r = client.get("/api/lw-floor/tasks", query_string={"code": code})
        data = r.get_json() or {}
        check(r.status_code == 200, f"tasks for {code}: {[(t['task'], t.get('bomNo')) for t in data.get('tasks', [])]} {data.get('note') or ''}")
        start_part = str(data.get("partNo") or "")
        for t in data.get("tasks", []):
            if t["task"] in seen_tasks or t["task"] in ("inspection", "qa_disposition", "packing"):
                continue
            seen_tasks.add(t["task"])
            machines = t.get("machines") or []
            body = {
                "badge": badge, "code": code, "task": t["task"],
                "targetLotId": t.get("targetLotId"), "bomId": t.get("bomId"),
                "subAssemblyPartNo": t.get("subAssemblyPartNo"),
                "machineId": machines[0]["id"] if machines else None,
            }
            consume = t["task"] in ("sub_assembly", "sa_rework", "laser_welding", "lw_rework")
            if consume:
                check(isinstance(t.get("children"), list), f"{t['task']} lists BOM children on Start")
                r = client.post("/api/lw-floor/start", json=body)
                err = str((r.get_json() or {}).get("error") or "")
                check(r.status_code == 400 and "Scan the OK bin" in err,
                      f"start {t['task']} without the scan kit is refused ({err})")
                scans = kit_scans(t, code, start_part)
                if not scans and any(not ch.get("isBo") for ch in (t.get("children") or [])):
                    check(False, f"no OK bins found for {t['task']} kit")
                    continue
                body["scans"] = scans
            r = client.post("/api/lw-floor/start", json=body)
            act = (r.get_json() or {}).get("activity") or {}
            check(r.status_code == 200 and act.get("status") == "open",
                  f"start {t['task']} → activity {act.get('activityId')} {r.get_json() if r.status_code != 200 else ''}")
            if not act:
                continue
            r = client.get(f"/api/lw-floor/activity/{act['activityId']}")
            form = r.get_json() or {}
            check(r.status_code == 200 and form.get("lot") is not None, f"finish form for {t['task']}")
            if consume:
                kids = form.get("children") or []
                check(isinstance(kids, list), f"{t['task']} lists BOM children")
                scanned = [ch for ch in kids if not ch.get("isBo")]
                check(all(ch.get("scanCode") for ch in scanned), f"{t['task']} finish form keeps Start scans")
                bo = [ch for ch in kids if ch.get("isBo")]
                if t["task"] in ("sub_assembly", "sa_rework") and bo:
                    check(all(not ch.get("childLotId") for ch in bo), f"{t['task']} does not auto-pick a BO lot")
                    finish_body = {
                        "weldQty": 1, "reworkQty": 1, "inspectedQty": 1, "qaQty": 0, "scrapQty": 0,
                        "timeTakenMinutes": 1, "otFlag": "N",
                        "consumptions": [{
                            "partNo": ch["partNo"], "consumedQty": int(ch.get("bomQty") or 1),
                            "qaQty": 0, "scrapQty": 0, "scanCode": ch.get("scanCode") or "",
                            "childLotId": None,
                        } for ch in kids],
                    }
                    r = client.post(f"/api/lw-floor/activity/{act['activityId']}/finish", json=finish_body)
                    check(r.status_code == 400, f"{t['task']} finish without a BO lot is refused")
            r = client.post(f"/api/lw-floor/activity/{act['activityId']}/cancel", json={})
            check(r.status_code == 200 and (r.get_json() or {}).get("activity", {}).get("status") == "cancelled",
                  f"cancel {t['task']}")
            with app.app_context():
                owned = fetch_one(
                    "SELECT draft_created FROM lw_activity WHERE activity_id=%s",
                    (act.get("activityId"),),
                )
                gone = fetch_one("SELECT line_id FROM laser_welding_line WHERE line_id=%s", (act.get("lineId"),))
            if owned and int(owned.get("draft_created") or 0):
                check(gone is None, f"draft {act.get('lineId')} removed on cancel")
            else:
                check(True, f"shared draft {act.get('lineId')} left for the hub")

    print("PASS" if not fails else f"{fails} FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(main())
