"""Concurrent Finish checks for shop-floor laser welding (/lw) on the dev database.

These checks start real activities and finish them, so stock moves.

Covers:
  1. Many concurrent Finish requests for one activity post it once
  2. Finish racing Cancel on one activity leaves one consistent outcome
  3. Concurrent Start requests from one operator open one activity
  4. Two operators finishing activities on the same bin cannot take more than the bin holds
  5. Two operators finishing QA Disposition on the same QA bin dispose of it once

Usage:
  python tools/lw_floor_finish_race_stress.py
  python tools/lw_floor_finish_race_stress.py --workers 8
"""
from __future__ import annotations

import argparse
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app  # noqa: E402
from backend.auth import create_token  # noqa: E402
from backend.db import fetch_all, fetch_one  # noqa: E402
from backend.lw_floor import badge_code, bin_code, build_bin_path, resolve_bin  # noqa: E402


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        print(("  OK  " if ok else "  FAIL ") + msg)
        if not ok:
            self.append(msg)


def client_for(app):
    client = app.test_client()
    with app.app_context():
        token = create_token({"user_id": 43, "login": "vivaan", "name": "LW race"})
    client.set_cookie("auth_token", token)
    return client


def race(calls):
    gate = threading.Barrier(len(calls))

    def run(fn):
        gate.wait()
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001
            return ("exception", str(exc))

    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        return list(pool.map(run, calls))


def post(app, path, body):
    def call():
        with app.app_context():
            r = client_for(app).post(path, json=body)
            return (r.status_code, r.get_json() or {})
    return call


def free_operators():
    return [
        int(r["id"])
        for r in fetch_all(
            """
            SELECT o.OP_ID AS id
            FROM operators o
            WHERE o.OP_ACTIVEYN='Y' AND o.OP_OTID=3
              AND NOT EXISTS (
                SELECT 1 FROM lw_activity a
                WHERE a.operator_id = o.OP_ID AND a.status = 'open'
              )
            ORDER BY o.OP_ID
            """
        )
    ]


def tasks(app, code):
    r = client_for(app).get("/api/lw-floor/tasks", query_string={"code": code})
    return (r.get_json() or {}).get("tasks") or []


def start(app, op, code, task, scans=None):
    machines = task.get("machines") or []
    body = {
        "badge": badge_code(op),
        "code": code,
        "task": task["task"],
        "supplierId": task.get("defaultSupplierId"),
        "targetLotId": task.get("targetLotId"),
        "bomId": task.get("bomId"),
        "subAssemblyPartNo": task.get("subAssemblyPartNo"),
        "machineId": machines[0]["id"] if machines else None,
    }
    if scans is not None:
        body["scans"] = scans
    r = client_for(app).post("/api/lw-floor/start", json=body)
    data = r.get_json() or {}
    if r.status_code != 200:
        raise RuntimeError(f"start {task['task']} failed: {data.get('error')}")
    return data["activity"]


def cancel(app, activity_id):
    client_for(app).post(f"/api/lw-floor/activity/{activity_id}/cancel", json={})


def max_line():
    return int((fetch_one("SELECT COALESCE(MAX(line_id), 0) AS n FROM laser_welding_line") or {}).get("n") or 0)


def lines_after(line_id, line_type, lot_id=None):
    sql = """
        SELECT line_id, lot_id, child_lot_id, line_type, inspected_qty, qa_qty, scrap_qty, rework_qty, operator_ids
        FROM laser_welding_line
        WHERE line_id > %s AND lot_id IS NOT NULL AND line_type = %s
    """
    params = [line_id, line_type]
    if lot_id:
        sql += " AND lot_id = %s"
        params.append(lot_id)
    return fetch_all(sql + " ORDER BY line_id", params)


def activity(activity_id):
    return fetch_one(
        "SELECT activity_id, status, finish_state, line_id, target_lot_id, result_ref, task FROM lw_activity WHERE activity_id = %s",
        (activity_id,),
    ) or {}


def form(app, activity_id):
    return client_for(app).get(f"/api/lw-floor/activity/{activity_id}").get_json() or {}


def find_code(app, wanted, candidates):
    for code in candidates:
        for t in tasks(app, code):
            if t.get("task") == wanted:
                return code, t
    return None, None


def candidate_codes():
    codes = {"inspection": [], "packing": [], "qa_disposition": [], "lw_cleaning": [], "lw_inspection": [], "sa_inspection": [], "laser_welding": []}
    for t in fetch_all("SELECT QD_ID AS id FROM qa_details WHERE QD_ID > 0 ORDER BY QD_ID DESC LIMIT 60"):
        codes["inspection"].append(f"/return/{int(t['id'])}")
    for row in fetch_all(
        """
        SELECT ln.line_id AS ref
        FROM laser_welding_line ln
        JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
        WHERE ln.lot_id IS NOT NULL AND l.total_okayed > 0
          AND ln.line_type IN ('Part_Inspection', 'Assembly_Inspection', 'QA_Disposition')
        ORDER BY ln.line_id DESC LIMIT 60
        """
    ):
        path = build_bin_path(bin_code("ok", int(row["ref"])))
        codes["packing"].append(path)
        codes["laser_welding"].append(path)
    for row in fetch_all(
        """
        SELECT ln.line_id AS ref FROM laser_welding_line ln
        JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
        WHERE l.total_qa > 0 ORDER BY ln.line_id DESC LIMIT 20
        """
    ):
        codes["qa_disposition"].append(build_bin_path(bin_code("qa", int(row["ref"]))))
    for kind, col, task in (
        ("cl", "cleaning_pending", "lw_cleaning"),
        ("ip", "inspection_pending", "lw_inspection"),
        ("ip", "inspection_pending", "sa_inspection"),
    ):
        for row in fetch_all(
            f"SELECT lot_id AS ref FROM laser_welding_lot WHERE {col} > 0 ORDER BY lot_id DESC LIMIT 20"
        ):
            codes[task].append(build_bin_path(bin_code(kind, int(row["ref"]))))
    return codes


LINE_TYPES = {
    "inspection": "Part_Inspection",
    "packing": "Packing",
    "qa_disposition": "QA_Disposition",
    "lw_cleaning": "Assembly_Cleaning",
    "lw_inspection": "Assembly_Inspection",
    "sa_inspection": "Assembly_Inspection",
    "laser_welding": "Welding_Consume",
}


def finish_body(task, qty, f):
    body = {"timeTakenMinutes": 1, "otFlag": "N", "qaQty": 0, "scrapQty": 0, "inspectedQty": qty}
    if task == "qa_disposition":
        lot = f.get("lot") or {}
        body = {
            "timeTakenMinutes": 1, "otFlag": "N",
            "qaPassed": int(lot.get("totalQa") or qty),
            "scrapQty": 0, "reworkQty": 0,
        }
    if task == "laser_welding":
        body["weldQty"] = qty
        body["consumptions"] = [
            {
                "partNo": ch["partNo"],
                "consumedQty": int(ch.get("bomQty") or 1) * qty,
                "qaQty": 0,
                "scrapQty": 0,
                "scanCode": ch.get("scanCode") or "",
                "childLotId": ch.get("childLotId"),
            }
            for ch in f.get("children") or []
            if not ch.get("isBo")
        ]
    return body


def kit(app, task, code, part):
    scans = []
    for ch in task.get("children") or []:
        if ch.get("isBo"):
            return None
        pn = str(ch.get("partNo") or "")
        if pn == part:
            scans.append({"partNo": pn, "scanCode": code})
            continue
        found = ""
        for row in fetch_all(
            """
            SELECT ln.line_id
            FROM laser_welding_line ln
            JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
            WHERE TRIM(l.part_number) = %s AND l.total_okayed > 0
              AND ln.line_type IN ('Part_Inspection', 'Assembly_Inspection')
            ORDER BY ln.line_id DESC LIMIT 25
            """,
            (pn,),
        ):
            path = build_bin_path(bin_code("ok", int(row["line_id"])))
            try:
                if int(resolve_bin(path).get("binRemaining") or 0) > 0:
                    found = path
                    break
            except ValueError:
                continue
        if not found:
            return None
        scans.append({"partNo": pn, "scanCode": found})
    return scans


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()
    workers = max(2, args.workers)

    app = create_app()
    fails = Failures()
    with app.app_context():
        print("database:", (fetch_one("SELECT DATABASE() AS db") or {}).get("db"))
        ops = free_operators()
        if len(ops) < 3:
            print("Need at least 3 operators without an open task")
            return 1
        codes = candidate_codes()

        print("\n1. Concurrent Finish of the same activity")
        for task_name in ("inspection", "packing", "lw_cleaning", "lw_inspection", "sa_inspection", "qa_disposition", "laser_welding"):
            code, task = find_code(app, task_name, codes[task_name])
            if not task:
                print(f"  SKIP {task_name}: no bin available")
                continue
            scans = None
            if task_name == "laser_welding":
                info = client_for(app).get("/api/lw-floor/tasks", query_string={"code": code}).get_json() or {}
                scans = kit(app, task, code, str(info.get("partNo") or ""))
                if scans is None:
                    print(f"  SKIP {task_name}: kit bins unavailable")
                    continue
            op = free_operators()[0]
            try:
                act = start(app, op, code, task, scans)
            except RuntimeError as exc:
                print(f"  SKIP {task_name}: {exc}")
                continue
            aid = int(act["activityId"])
            f = form(app, aid)
            before = max_line()
            body = finish_body(task_name, 1, f)
            results = race([
                post(app, f"/api/lw-floor/activity/{aid}/finish", body)
                for _ in range(workers)
            ])
            row = activity(aid)
            lot_id = int(row.get("target_lot_id") or 0) or None
            if task_name == "inspection":
                lot_id = None
            new_lines = lines_after(before, LINE_TYPES[task_name], lot_id if task_name != "inspection" else None)
            if task_name == "inspection":
                linked = int(row.get("line_id") or 0)
                new_lines = [ln for ln in new_lines if int(ln["line_id"]) == linked] or new_lines
            successes = [r for r in results if isinstance(r, tuple) and r[0] == 200]
            fresh = [r for r in successes if not r[1].get("alreadyFinished")]
            errors = [r for r in results if not (isinstance(r, tuple) and r[0] == 200)]
            qty_posted = sum(int(ln.get("inspected_qty") or 0) for ln in new_lines)
            detail = (
                f"{task_name} activity {aid}: {len(successes)}/{workers} responses succeeded, "
                f"{len(fresh)} first-time success, status {row.get('status')}, "
                f"new {LINE_TYPES[task_name]} lines {[(ln['line_id'], ln['inspected_qty']) for ln in new_lines]}"
            )
            if errors:
                detail += f", errors {[r[1].get('error') if isinstance(r, tuple) and isinstance(r[1], dict) else r for r in errors]}"
            # A weld writes one consume line per child part, all on the one lot it produced.
            if task_name == "laser_welding":
                children = [ln.get("child_lot_id") for ln in new_lines]
                lots = {ln.get("lot_id") for ln in new_lines}
                lines_ok = bool(new_lines) and len(children) == len(set(children)) and len(lots) == 1
            else:
                lines_ok = len(new_lines) == 1
            ok = (
                row.get("status") == "done"
                and len(successes) == workers
                and len(fresh) == 1
                and lines_ok
            )
            fails.check(ok, detail + f", qty on new lines {qty_posted}")
            if row.get("status") == "open":
                cancel(app, aid)

        print("\n2. Finish racing Cancel on the same activity")
        code, task = find_code(app, "lw_cleaning", codes["lw_cleaning"])
        if task:
            act = start(app, free_operators()[0], code, task)
            aid = int(act["activityId"])
            before = max_line()
            calls = [post(app, f"/api/lw-floor/activity/{aid}/finish", finish_body("lw_cleaning", 1, form(app, aid)))]
            calls += [post(app, f"/api/lw-floor/activity/{aid}/cancel", {}) for _ in range(workers - 1)]
            results = race(calls)
            row = activity(aid)
            new_lines = lines_after(before, "Assembly_Cleaning", int(row.get("target_lot_id") or 0))
            finish_ok = isinstance(results[0], tuple) and results[0][0] == 200
            cancel_ok = sum(1 for r in results[1:] if isinstance(r, tuple) and r[0] == 200)
            consistent = (
                (row.get("status") == "done" and finish_ok and cancel_ok == 0 and len(new_lines) == 1)
                or (row.get("status") == "cancelled" and not finish_ok and cancel_ok == 1 and len(new_lines) == 0)
            )
            fails.check(
                consistent,
                f"activity {aid}: status {row.get('status')}, finish succeeded {finish_ok}, "
                f"cancel succeeded {cancel_ok}, new cleaning lines {len(new_lines)}",
            )
            if row.get("status") == "open":
                cancel(app, aid)
        else:
            print("  SKIP no cleaning bin")

        print("\n3. Concurrent Start from one operator")
        code, task = find_code(app, "lw_inspection", codes["lw_inspection"])
        if task:
            op = free_operators()[0]
            machines = task.get("machines") or []
            body = {
                "badge": badge_code(op), "code": code, "task": task["task"],
                "targetLotId": task.get("targetLotId"), "bomId": task.get("bomId"),
                "machineId": machines[0]["id"] if machines else None,
            }
            results = race([post(app, "/api/lw-floor/start", body) for _ in range(workers)])
            opened = [r[1]["activity"] for r in results if isinstance(r, tuple) and r[0] == 200]
            open_rows = fetch_all(
                "SELECT activity_id FROM lw_activity WHERE operator_id = %s AND status = 'open'", (op,)
            )
            drafts = fetch_all(
                """
                SELECT line_id FROM laser_welding_line
                WHERE lot_id IS NULL AND line_id IN (
                    SELECT line_id FROM lw_activity WHERE operator_id = %s AND status = 'open'
                )
                """,
                (op,),
            )
            fails.check(
                len(opened) == 1 and len(open_rows) == 1,
                f"operator {op}: {len(opened)} starts succeeded, {len(open_rows)} open activities, {len(drafts)} open drafts linked",
            )
            for r in open_rows:
                cancel(app, int(r["activity_id"]))
        else:
            print("  SKIP no inspection bin")

        print("\n4. Two operators finishing the same bin beyond what it holds")
        code, task = find_code(app, "lw_cleaning", codes["lw_cleaning"])
        if task:
            remaining = int(resolve_bin(code).get("binRemaining") or 0)
            each = remaining // 2 + 1 if remaining >= 2 else remaining
            ops = free_operators()[:2]
            acts = [start(app, op, code, task) for op in ops]
            before_lot = fetch_one(
                "SELECT cleaning_pending FROM laser_welding_lot WHERE lot_id = %s",
                (int(task["targetLotId"]),),
            )
            before = max_line()
            results = race([
                post(app, f"/api/lw-floor/activity/{int(a['activityId'])}/finish", finish_body("lw_cleaning", each, {}))
                for a in acts
            ])
            successes = sum(1 for r in results if isinstance(r, tuple) and r[0] == 200)
            new_lines = lines_after(before, "Assembly_Cleaning", int(task["targetLotId"]))
            used = sum(int(ln.get("inspected_qty") or 0) for ln in new_lines)
            after_lot = fetch_one(
                "SELECT cleaning_pending FROM laser_welding_lot WHERE lot_id = %s",
                (int(task["targetLotId"]),),
            )
            errs = [r[1].get("error") for r in results if isinstance(r, tuple) and r[0] != 200]
            fails.check(
                used <= remaining and successes == len(new_lines) and int((after_lot or {}).get("cleaning_pending") or 0) >= 0,
                f"bin {code} held {remaining}; each request asked for {each}; {successes} succeeded; "
                f"posted {used}; cleaning pending {int((before_lot or {}).get('cleaning_pending') or 0)} -> "
                f"{int((after_lot or {}).get('cleaning_pending') or 0)}; refused: {errs}",
            )
            for a in acts:
                if activity(int(a["activityId"])).get("status") == "open":
                    cancel(app, int(a["activityId"]))
        else:
            print("  SKIP no cleaning bin")

        print("\n5. Two operators disposing of the same QA bin")
        code, task = find_code(app, "qa_disposition", codes["qa_disposition"])
        if task:
            ops = free_operators()[:2]
            acts = [start(app, op, code, task) for op in ops]
            bodies = [finish_body("qa_disposition", 1, form(app, int(a["activityId"]))) for a in acts]
            before = max_line()
            before_qa = int((fetch_one(
                "SELECT total_qa FROM laser_welding_lot WHERE lot_id = %s", (int(task["targetLotId"]),)
            ) or {}).get("total_qa") or 0)
            results = race([
                post(app, f"/api/lw-floor/activity/{int(a['activityId'])}/finish", b)
                for a, b in zip(acts, bodies)
            ])
            successes = sum(1 for r in results if isinstance(r, tuple) and r[0] == 200)
            new_lines = lines_after(before, "QA_Disposition", int(task["targetLotId"]))
            after_qa = int((fetch_one(
                "SELECT total_qa FROM laser_welding_lot WHERE lot_id = %s", (int(task["targetLotId"]),)
            ) or {}).get("total_qa") or 0)
            errs = [r[1].get("error") for r in results if isinstance(r, tuple) and r[0] != 200]
            disposed = sum(
                int(ln.get("qa_qty") or 0) + int(ln.get("scrap_qty") or 0) + int(ln.get("rework_qty") or 0)
                for ln in new_lines
            )
            fails.check(
                successes == 1 and disposed <= before_qa,
                f"QA bin {code}: QA quantity before {before_qa}, after {after_qa}; {successes} finishes succeeded; "
                f"disposed {disposed} on lines {[(ln['line_id'], ln['qa_qty'], ln['scrap_qty'], ln['rework_qty']) for ln in new_lines]}; "
                f"refused: {errs}",
            )
            for a in acts:
                if activity(int(a["activityId"])).get("status") == "open":
                    cancel(app, int(a["activityId"]))
        else:
            print("  SKIP no QA bin")

    print()
    if fails:
        print(f"{len(fails)} check(s) failed")
        return 1
    print("All concurrent Finish checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
