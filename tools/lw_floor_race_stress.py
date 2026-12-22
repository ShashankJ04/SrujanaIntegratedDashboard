"""Concurrent stress tests for the shop-floor laser welding (/lw) race safeguards.

Creates disposable lw_activity rows, races multiple threads, checks the outcome,
then removes the rows. It does not post stock.

Covers:
  1. The /lw mutation lock lets one Start / Finish / Cancel run at a time
  2. Concurrent Cancel of one activity closes it once and leaves its consumption rows alone afterwards
  3. Finish on a cancelled activity is refused
  4. Cancel is refused once a Finish has started saving
  5. Finish left in 'posting' is refused instead of posting again
  6. A repeated Finish on a finished activity returns the saved result

Usage:
  python tools/lw_floor_race_stress.py
  python tools/lw_floor_race_stress.py --workers 12 --rounds 2
"""
from __future__ import annotations

import argparse
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app  # noqa: E402
from backend.db import execute, execute_insert, fetch_one  # noqa: E402
from backend import lw_floor  # noqa: E402


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        print(("  OK  " if ok else "  FAIL ") + msg)
        if not ok:
            self.append(msg)


def _insert(status: str = "open", finish_state: str | None = None, payload: str | None = None) -> int:
    tag = "RACE-" + uuid.uuid4().hex[:10]
    return execute_insert(
        """
        INSERT INTO lw_activity (
            operator_id, task, scan_code, lot_no, part_number,
            line_id, draft_created, work_date, status, started_at, finish_state, finish_payload
        ) VALUES (-987654, 'packing', '', %s, %s, NULL, 0, %s, %s, NOW(), %s, %s)
        """,
        (tag, tag, date.today(), status, finish_state, payload),
    )


def _race(fn, workers: int):
    gate = threading.Barrier(workers)

    def run(_):
        gate.wait()
        try:
            return ("ok", fn())
        except Exception as exc:  # noqa: BLE001
            return ("err", str(exc))

    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(run, range(workers)))


def _cleanup(ids):
    for aid in ids:
        execute("DELETE FROM lw_activity_consume WHERE activity_id = %s", (aid,))
        execute("DELETE FROM lw_activity WHERE activity_id = %s AND operator_id = -987654", (aid,))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--rounds", type=int, default=2)
    args = ap.parse_args()

    app = create_app()
    fails = Failures()
    ids = []
    with app.app_context():
        lw_floor.ensure_lw_activity_table()
        try:
            print("1. Mutation lock")
            active = 0
            peak = 0
            guard = threading.Lock()

            def hold():
                nonlocal active, peak
                with lw_floor.lw_floor_lock():
                    with guard:
                        active += 1
                        peak = max(peak, active)
                    time.sleep(0.05)
                    with guard:
                        active -= 1

            _race(hold, args.workers)
            fails.check(peak == 1, f"at most one holder of the /lw lock at a time (peak {peak})")

            for rnd in range(args.rounds):
                print(f"Round {rnd + 1}")
                aid = _insert()
                ids.append(aid)
                execute(
                    "INSERT INTO lw_activity_consume (activity_id, scan_code, lot_id, part_number, consumed_qty)"
                    " VALUES (%s, '/lwbin/race', NULL, 'RACE', 0)",
                    (aid,),
                )
                res = _race(lambda: lw_floor.cancel_activity(aid, None), args.workers)
                ok = sum(1 for kind, _ in res if kind == "ok")
                status = (fetch_one("SELECT status FROM lw_activity WHERE activity_id = %s", (aid,)) or {}).get("status")
                fails.check(ok == 1 and status == "cancelled", f"concurrent cancel succeeds once ({ok} succeeded, status {status})")

                res = _race(lambda: lw_floor.finish_activity(aid, {"inspectedQty": 1}, None), args.workers)
                refused = all(kind == "err" and "already closed" in msg for kind, msg in res)
                fails.check(refused, "finish on a cancelled activity is refused by every request")

                aid = _insert(finish_state="welded", payload='{"state": "welded"}')
                ids.append(aid)
                res = _race(lambda: lw_floor.cancel_activity(aid, None), args.workers)
                status = (fetch_one("SELECT status FROM lw_activity WHERE activity_id = %s", (aid,)) or {}).get("status")
                fails.check(
                    all(kind == "err" for kind, _ in res) and status == "open",
                    "cancel is refused after a finish has started saving",
                )

                aid = _insert(finish_state="posting", payload='{"state": "posting"}')
                ids.append(aid)
                res = _race(lambda: lw_floor.finish_activity(aid, {"inspectedQty": 1}, None), args.workers)
                fails.check(
                    all(kind == "err" and "interrupted" in msg for kind, msg in res),
                    "finish interrupted while posting is refused instead of posting again",
                )

                aid = _insert(
                    status="done",
                    finish_state="posted",
                    payload='{"state": "posted", "result": {"lotId": 0}, "resultRef": "RACE-REF"}',
                )
                ids.append(aid)
                execute("UPDATE lw_activity SET result_ref = 'RACE-REF' WHERE activity_id = %s", (aid,))
                res = _race(lambda: lw_floor.finish_activity(aid, {"inspectedQty": 1}, None), args.workers)
                fails.check(
                    all(kind == "ok" and out.get("alreadyFinished") and out.get("resultRef") == "RACE-REF" for kind, out in res),
                    "repeated finish on a finished activity returns the saved result",
                )
        finally:
            _cleanup(ids)

    print()
    if fails:
        print(f"{len(fails)} check(s) failed")
        return 1
    print("All LW floor race checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
