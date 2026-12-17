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
from backend.db import fetch_one  # noqa: E402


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
            (fetch_one("SELECT OP_ID FROM operators WHERE OP_ACTIVEYN='Y' AND OP_OTID=3 ORDER BY OP_ID LIMIT 1") or {}).get("OP_ID") or 0
        )
        lots = [args.lot] if args.lot else [
            r["new_lot_no"] for r in [
                fetch_one("SELECT new_lot_no FROM laser_welding_lot WHERE new_lot_no LIKE 'LN/%%' AND total_qa>0 ORDER BY lot_id DESC LIMIT 1"),
                fetch_one("SELECT new_lot_no FROM laser_welding_lot WHERE new_lot_no LIKE 'LN/%%' AND total_okayed>0 ORDER BY lot_id DESC LIMIT 1"),
            ] if r
        ]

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
            body = {"badge": badge, "code": lot, "task": t["task"],
                    "supplierId": t.get("defaultSupplierId"), "targetLotId": t.get("targetLotId")}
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

    print("PASS" if not fails else f"{fails} FAILED")
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(main())
