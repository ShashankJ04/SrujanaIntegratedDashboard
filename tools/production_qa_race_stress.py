"""Concurrent stress tests for weigh-post / production-QA race safeguards.

Creates disposable rows, races multiple threads, asserts exactly-once outcomes,
then cleans up. Safe to re-run.

Usage:
  python tools/production_qa_race_stress.py
  python tools/production_qa_race_stress.py --workers 16 --rounds 3
"""
from __future__ import annotations

import argparse
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from backend.db import fetch_one, get_cursor
from backend.production_qa import FG_STAGE_ID, QD_SOURCE_PRODUCTION, apply_production_qa


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _stage_id() -> int:
    row = fetch_one(
        """
        SELECT OS_ID AS id
        FROM comp_opstages
        WHERE OS_ActiveYN = 'Y'
          AND OS_ID != %s
          AND COALESCE(OS_OPSTAGE, 0) != 2
        ORDER BY OS_ID
        LIMIT 1
        """,
        (FG_STAGE_ID,),
    )
    return int((row or {}).get("id") or 3)


def _anchor_pd() -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT
            pd.PD_ID AS pd_id,
            pd.PD_PLANTID AS plant_id,
            pd.PD_NETQTY AS net_qty,
            pd.PD_QASTATUS AS pd_qa,
            sp.PS_PARENTCOMPID AS comp_id
        FROM production_details pd
        INNER JOIN scheduled_production sp ON sp.PS_ID = pd.PD_PSID
        WHERE pd.PD_OPERATION = 1
          AND pd.PD_QASTATUS = 'A'
        ORDER BY pd.PD_ID DESC
        LIMIT 1
        """
    )
    if not row:
        raise RuntimeError("No production_details anchor row for stress setup")
    return row


def _insert_pending_qa(pd_id: int, offered: int = 1) -> int:
    with get_cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO qa_details
                (QD_CMID, QD_CRID, QD_DATE, QD_NEXTSTAGE, QD_OFFEREDQTY, QD_PDID,
                 QD_QTYKG, QD_RECEIVEDQTY, QD_REJTYPE, QD_REWORK, QD_SOURCE, QD_STATUS,
                 QD_LASTUPDATEDBY)
            VALUES (0, 0, %s, 0, %s, %s, 0, 0, 0, 'P', %s, 'P', 0)
            """,
            (date.today(), offered, int(pd_id), QD_SOURCE_PRODUCTION),
        )
        qd_id = int(cursor.lastrowid or 0)
        if not qd_id:
            raise RuntimeError("Failed to insert stress qa_details")
        return qd_id


def _cleanup_accept(
    *,
    qd_id: int,
    pd_id: int,
    lot_no: str,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    received: int,
    net_before: float,
    pd_qa_before: str,
    stock_before: Optional[float],
    had_lot_before: bool,
) -> None:
    with get_cursor() as cursor:
        cursor.execute("DELETE FROM comp_transaction WHERE CT_QAID = %s", (qd_id,))
        if not had_lot_before:
            cursor.execute("DELETE FROM comp_lotstock WHERE CL_LOTNO = %s", (lot_no,))
        else:
            cursor.execute(
                """
                UPDATE comp_lotstock
                SET CL_FG = GREATEST(CL_FG - %s, 0),
                    CL_TOTAL = GREATEST(CL_TOTAL - %s, 0),
                    CL_SUSPENSE = GREATEST(CL_SUSPENSE - %s, 0)
                WHERE CL_LOTNO = %s
                """,
                (received, received, 0, lot_no),
            )
        cursor.execute(
            """
            SELECT CS_ID, CS_QTY FROM comp_stock
            WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
              AND CS_SUPPLIERID = 0
            FOR UPDATE
            """,
            (comp_id, plant_id, stage_id),
        )
        st = cursor.fetchone()
        if stock_before is None:
            if st:
                cursor.execute("DELETE FROM comp_stock WHERE CS_ID = %s", (st["CS_ID"],))
        elif st:
            cursor.execute(
                "UPDATE comp_stock SET CS_QTY = %s WHERE CS_ID = %s",
                (stock_before, st["CS_ID"]),
            )
        cursor.execute(
            """
            UPDATE production_details
            SET PD_NETQTY = %s, PD_QASTATUS = %s
            WHERE PD_ID = %s
            """,
            (net_before, pd_qa_before, pd_id),
        )
        cursor.execute("DELETE FROM qa_details WHERE QD_ID = %s", (qd_id,))


def _try_apply(
    *,
    qd_id: int,
    pd_id: int,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    stage_id: int,
    offered: int,
    received: int,
    barrier: threading.Barrier,
) -> Tuple[str, Optional[str]]:
    try:
        barrier.wait(timeout=30)
    except Exception as exc:
        return ("barrier", str(exc))
    try:
        with get_cursor() as cursor:
            apply_production_qa(
                cursor,
                qd_id=qd_id,
                pd_id=pd_id,
                qa={
                    "qaStatus": "A",
                    "qaReceivedQty": received,
                    "qaQtyKg": 0.01,
                    "qaRemarks": "stress-race",
                    "nextStage": stage_id,
                },
                offered_qty=offered,
                plant_id=plant_id,
                comp_id=comp_id,
                lot_no=lot_no,
                op_no=1,
                sf_reject=0,
                prod_qty=offered,
                user_id=0,
                on=date.today(),
            )
        return ("ok", None)
    except Exception as exc:
        return ("fail", f"{type(exc).__name__}: {exc}")


def stress_qa_exactly_once(f: Failures, workers: int) -> None:
    print(f"\n== QA Accept exactly-once ({workers} workers) ==")
    anchor = _anchor_pd()
    pd_id = int(anchor["pd_id"])
    plant_id = int(anchor["plant_id"])
    comp_id = int(anchor["comp_id"])
    net_before = float(anchor["net_qty"] or 0)
    pd_qa_before = str(anchor["pd_qa"] or "A")
    stage_id = _stage_id()
    lot_no = f"STRESS/QA/{uuid.uuid4().hex[:12]}"
    offered = 1
    received = 1

    stock_before_row = fetch_one(
        """
        SELECT CS_QTY AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
        """,
        (comp_id, plant_id, stage_id),
    )
    stock_before = (
        float(stock_before_row["qty"]) if stock_before_row else None
    )
    had_lot_before = bool(
        fetch_one("SELECT CL_ID FROM comp_lotstock WHERE CL_LOTNO=%s", (lot_no,))
    )

    qd_id = _insert_pending_qa(pd_id, offered=offered)
    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Optional[str]]] = []

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [
            pool.submit(
                _try_apply,
                qd_id=qd_id,
                pd_id=pd_id,
                plant_id=plant_id,
                comp_id=comp_id,
                lot_no=lot_no,
                stage_id=stage_id,
                offered=offered,
                received=received,
                barrier=barrier,
            )
            for _ in range(workers)
        ]
        for fut in as_completed(futs):
            results.append(fut.result())

    oks = [r for r in results if r[0] == "ok"]
    fails = [r for r in results if r[0] == "fail"]
    print(f"  results: ok={len(oks)} fail={len(fails)} other={workers - len(oks) - len(fails)}")
    for _, err in fails[:3]:
        print(f"  fail sample: {err}")

    qa = fetch_one(
        "SELECT QD_STATUS, QD_REWORK, QD_RECEIVEDQTY FROM qa_details WHERE QD_ID=%s",
        (qd_id,),
    )
    tx_n = fetch_one(
        "SELECT COUNT(*) AS n FROM comp_transaction WHERE CT_QAID=%s", (qd_id,)
    )
    pd = fetch_one(
        "SELECT PD_NETQTY FROM production_details WHERE PD_ID=%s", (pd_id,)
    )

    f.check(len(oks) == 1, f"exactly one Accept succeeded (got {len(oks)})")
    f.check(len(fails) == workers - 1, f"other {workers - 1} workers failed (got {len(fails)})")
    f.check(qa is not None and qa["QD_STATUS"] == "A" and qa["QD_REWORK"] == "C", "QA closed once A/C")
    f.check(int((tx_n or {}).get("n") or 0) == 1, "exactly one comp_transaction")
    f.check(
        abs(float((pd or {}).get("PD_NETQTY") or 0) - (net_before + received)) < 0.0005,
        "PD_NETQTY increased once",
    )

    _cleanup_accept(
        qd_id=qd_id,
        pd_id=pd_id,
        lot_no=lot_no,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=stage_id,
        received=received,
        net_before=net_before,
        pd_qa_before=pd_qa_before,
        stock_before=stock_before,
        had_lot_before=had_lot_before,
    )
    gone = fetch_one("SELECT QD_ID FROM qa_details WHERE QD_ID=%s", (qd_id,))
    f.check(gone is None, "stress QA row cleaned up")


def _try_card_claim(card_id: int, barrier: threading.Barrier) -> Tuple[str, Optional[str]]:
    try:
        barrier.wait(timeout=30)
    except Exception as exc:
        return ("barrier", str(exc))
    try:
        with get_cursor() as cursor:
            cursor.execute(
                """
                SELECT id, status
                FROM dpr_bin_cards
                WHERE id = %s
                FOR UPDATE
                """,
                (card_id,),
            )
            row = cursor.fetchone()
            if not row:
                return ("fail", "card missing")
            if str(row.get("status") or "") != "pending":
                return ("fail", "already posted")
            # Brief hold so others queue on the same row lock
            time.sleep(0.05)
            cursor.execute(
                """
                UPDATE dpr_bin_cards
                SET status = 'posted',
                    posted_at = %s,
                    produced_qty = 1,
                    weight_kg = 0.01,
                    bins_count = 1
                WHERE id = %s AND status = 'pending'
                """,
                (datetime.now().replace(microsecond=0), card_id),
            )
            if cursor.rowcount != 1:
                return ("fail", "rowcount!=1")
        return ("ok", None)
    except Exception as exc:
        return ("fail", f"{type(exc).__name__}: {exc}")


def stress_card_claim_exactly_once(f: Failures, workers: int) -> None:
    print(f"\n== Bin-card claim exactly-once ({workers} workers) ==")
    token = f"stress-{uuid.uuid4().hex[:16]}"
    with get_cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO dpr_bin_cards
                (qr_token, production_date, machine_id, op_id, part_no, status, created_at)
            VALUES (%s, %s, %s, %s, %s, 'pending', %s)
            """,
            (
                token,
                date.today().isoformat(),
                "STRESS-MC",
                0,
                "STRESS-PART",
                datetime.now().replace(microsecond=0),
            ),
        )
        card_id = int(cursor.lastrowid or 0)
    if not card_id:
        f.check(False, "insert stress bin card")
        return

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Optional[str]]] = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [
            pool.submit(_try_card_claim, card_id, barrier) for _ in range(workers)
        ]
        for fut in as_completed(futs):
            results.append(fut.result())

    oks = [r for r in results if r[0] == "ok"]
    fails = [r for r in results if r[0] == "fail"]
    print(f"  results: ok={len(oks)} fail={len(fails)}")
    card = fetch_one(
        "SELECT status, produced_qty FROM dpr_bin_cards WHERE id=%s", (card_id,)
    )
    f.check(len(oks) == 1, f"exactly one card claim (got {len(oks)})")
    f.check(len(fails) == workers - 1, f"other workers rejected (got {len(fails)})")
    f.check(card is not None and card["status"] == "posted", "card ended posted once")

    with get_cursor() as cursor:
        cursor.execute("DELETE FROM dpr_bin_cards WHERE id = %s", (card_id,))
    f.check(
        fetch_one("SELECT id FROM dpr_bin_cards WHERE id=%s", (card_id,)) is None,
        "stress card cleaned up",
    )


def _try_stock_bump(
    *,
    comp_id: int,
    plant_id: int,
    stage_id: int,
    barrier: threading.Barrier,
) -> Tuple[str, Optional[str]]:
    try:
        barrier.wait(timeout=30)
    except Exception as exc:
        return ("barrier", str(exc))
    try:
        from backend.production_qa import _increase_stage_stock

        with get_cursor() as cursor:
            _increase_stage_stock(cursor, comp_id, plant_id, stage_id, 1)
        return ("ok", None)
    except Exception as exc:
        return ("fail", f"{type(exc).__name__}: {exc}")


def stress_stage_stock_serializes(f: Failures, workers: int) -> None:
    print(f"\n== Stage stock +1 serialized ({workers} workers) ==")
    # Use a dedicated synthetic stock key via high stage unlikely in use — prefer real stage
    # on a throwaway-ish approach: bump then restore.
    anchor = _anchor_pd()
    comp_id = int(anchor["comp_id"])
    plant_id = int(anchor["plant_id"])
    stage_id = _stage_id()

    before_row = fetch_one(
        """
        SELECT CS_ID, CS_QTY AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
        """,
        (comp_id, plant_id, stage_id),
    )
    before = float(before_row["qty"]) if before_row else 0.0
    existed = before_row is not None

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Optional[str]]] = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [
            pool.submit(
                _try_stock_bump,
                comp_id=comp_id,
                plant_id=plant_id,
                stage_id=stage_id,
                barrier=barrier,
            )
            for _ in range(workers)
        ]
        for fut in as_completed(futs):
            results.append(fut.result())

    oks = [r for r in results if r[0] == "ok"]
    print(f"  results: ok={len(oks)} fail={workers - len(oks)}")
    after_row = fetch_one(
        """
        SELECT CS_ID, CS_QTY AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
        """,
        (comp_id, plant_id, stage_id),
    )
    after = float(after_row["qty"]) if after_row else 0.0
    f.check(len(oks) == workers, f"all {workers} stock bumps committed")
    f.check(
        abs(after - (before + workers)) < 0.0005,
        f"stock {before} + {workers} = {after}",
    )

    with get_cursor() as cursor:
        if not existed:
            cursor.execute(
                """
                DELETE FROM comp_stock
                WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
                """,
                (comp_id, plant_id, stage_id),
            )
        else:
            cursor.execute(
                """
                UPDATE comp_stock SET CS_QTY=%s
                WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
                """,
                (before, comp_id, plant_id, stage_id),
            )
    restored = fetch_one(
        """
        SELECT COALESCE(CS_QTY, 0) AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
        """,
        (comp_id, plant_id, stage_id),
    )
    if existed:
        f.check(
            abs(float((restored or {}).get("qty") or 0) - before) < 0.0005,
            "stock restored",
        )
    else:
        f.check(restored is None or float(restored.get("qty") or 0) == 0, "stock row removed")


def stress_lock_blocks_second(f: Failures) -> None:
    print("\n== FOR UPDATE blocks second Accept until first finishes ==")
    anchor = _anchor_pd()
    pd_id = int(anchor["pd_id"])
    plant_id = int(anchor["plant_id"])
    comp_id = int(anchor["comp_id"])
    net_before = float(anchor["net_qty"] or 0)
    pd_qa_before = str(anchor["pd_qa"] or "A")
    stage_id = _stage_id()
    lot_no = f"STRESS/LOCK/{uuid.uuid4().hex[:12]}"
    qd_id = _insert_pending_qa(pd_id, offered=1)

    stock_before_row = fetch_one(
        """
        SELECT CS_QTY AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s AND CS_SUPPLIERID=0
        """,
        (comp_id, plant_id, stage_id),
    )
    stock_before = float(stock_before_row["qty"]) if stock_before_row else None
    had_lot_before = False

    order: List[str] = []
    lock = threading.Lock()
    hold = threading.Event()
    second_started = threading.Event()

    def first() -> None:
        with get_cursor() as cursor:
            cursor.execute(
                "SELECT QD_ID FROM qa_details WHERE QD_ID=%s FOR UPDATE",
                (qd_id,),
            )
            cursor.fetchone()
            with lock:
                order.append("first-locked")
            hold.set()
            # Keep lock while second tries to apply
            time.sleep(0.4)
            apply_production_qa(
                cursor,
                qd_id=qd_id,
                pd_id=pd_id,
                qa={
                    "qaStatus": "A",
                    "qaReceivedQty": 1,
                    "qaQtyKg": 0.01,
                    "qaRemarks": "stress-hold",
                    "nextStage": stage_id,
                },
                offered_qty=1,
                plant_id=plant_id,
                comp_id=comp_id,
                lot_no=lot_no,
                op_no=1,
                sf_reject=0,
                prod_qty=1,
                user_id=0,
                on=date.today(),
            )
            with lock:
                order.append("first-committed")

    def second() -> None:
        hold.wait(timeout=10)
        second_started.set()
        t0 = time.perf_counter()
        try:
            with get_cursor() as cursor:
                apply_production_qa(
                    cursor,
                    qd_id=qd_id,
                    pd_id=pd_id,
                    qa={
                        "qaStatus": "A",
                        "qaReceivedQty": 1,
                        "qaQtyKg": 0.01,
                        "qaRemarks": "stress-second",
                        "nextStage": stage_id,
                    },
                    offered_qty=1,
                    plant_id=plant_id,
                    comp_id=comp_id,
                    lot_no=lot_no,
                    op_no=1,
                    sf_reject=0,
                    prod_qty=1,
                    user_id=0,
                    on=date.today(),
                )
            with lock:
                order.append("second-ok")
        except Exception as exc:
            waited = time.perf_counter() - t0
            with lock:
                order.append(f"second-fail:{waited:.3f}:{exc}")

    t1 = threading.Thread(target=first)
    t2 = threading.Thread(target=second)
    t1.start()
    t2.start()
    t1.join(timeout=60)
    t2.join(timeout=60)

    print("  order:", order)
    f.check(order and order[0] == "first-locked", "first acquired lock first")
    f.check(any(x == "first-committed" for x in order), "first committed Accept")
    second_events = [x for x in order if x.startswith("second-")]
    f.check(len(second_events) == 1, "second finished once")
    if second_events:
        f.check(second_events[0].startswith("second-fail:"), "second Accept rejected")
        try:
            waited = float(second_events[0].split(":")[1])
            f.check(waited >= 0.25, f"second waited on lock (~{waited:.3f}s)")
        except (IndexError, ValueError):
            f.check(False, "parse second wait time")

    tx_n = fetch_one(
        "SELECT COUNT(*) AS n FROM comp_transaction WHERE CT_QAID=%s", (qd_id,)
    )
    f.check(int((tx_n or {}).get("n") or 0) == 1, "still only one transaction after race")

    _cleanup_accept(
        qd_id=qd_id,
        pd_id=pd_id,
        lot_no=lot_no,
        comp_id=comp_id,
        plant_id=plant_id,
        stage_id=stage_id,
        received=1,
        net_before=net_before,
        pd_qa_before=pd_qa_before,
        stock_before=stock_before,
        had_lot_before=had_lot_before,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--rounds", type=int, default=2)
    args = parser.parse_args()
    workers = max(2, int(args.workers))
    rounds = max(1, int(args.rounds))

    f = Failures()
    print(f"Stress: workers={workers} rounds={rounds}")
    try:
        for round_i in range(1, rounds + 1):
            print(f"\n-------- round {round_i}/{rounds} --------")
            stress_qa_exactly_once(f, workers)
            stress_card_claim_exactly_once(f, workers)
            stress_stage_stock_serializes(f, workers)
        stress_lock_blocks_second(f)
    except Exception:
        traceback.print_exc()
        f.append("aborted with exception")

    print(f"\n{'PASS' if not f else 'FAIL'}: {len(f)} failure(s)")
    for msg in f:
        print(" -", msg)
    return 0 if not f else 1


if __name__ == "__main__":
    raise SystemExit(main())
