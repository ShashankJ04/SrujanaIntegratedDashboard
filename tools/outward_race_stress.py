"""Concurrent stress tests for outward DC race safeguards.

Covers:
  1. Same-lot double issue — FOR UPDATE on comp_transaction + re-read avail
  2. Draft double-post — FOR UPDATE on outward_dc_drafts
  3. Parallel DC number allocation — FOR UPDATE on rm_inventorynumber

Usage:
  python tools/outward_race_stress.py
  python tools/outward_race_stress.py --workers 12 --rounds 2
"""
from __future__ import annotations

import argparse
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from backend.app import create_app
from backend.bin_cards import fiscal_year_label
from backend.db import fetch_one, get_cursor
from backend.outward_dc import (
    CT_SOURCE_SUPPLIER_DC,
    FG_STAGE_ID,
    create_dc_from_draft,
    create_outward_dc,
    create_outward_draft,
    lot_available_qty,
)


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _anchors() -> Dict[str, Any]:
    supplier = fetch_one(
        """
        SELECT SS_Id AS id FROM supplier
        WHERE ss_ActiveYN='Y' AND SS_Id>0 ORDER BY SS_Id LIMIT 1
        """
    )
    plants = []
    with get_cursor() as cursor:
        cursor.execute(
            """
            SELECT PM_Id AS id FROM plantmaster
            WHERE PM_ActiveYN='Y' AND PM_Id>0 ORDER BY PM_Id LIMIT 2
            """
        )
        plants = list(cursor.fetchall() or [])
    stage = fetch_one(
        """
        SELECT OS_ID AS id FROM comp_opstages
        WHERE OS_ActiveYN='Y' AND OS_ID<>%s ORDER BY OS_ID LIMIT 1
        """,
        (FG_STAGE_ID,),
    )
    comp = fetch_one("SELECT CO_ID AS id FROM components WHERE CO_ID>0 ORDER BY CO_ID LIMIT 1")
    if not supplier or not plants or not stage or not comp:
        raise RuntimeError("Missing supplier/plant/stage/comp anchors")
    if len(plants) == 1:
        plants = plants + plants
    return {
        "supplierId": int(supplier["id"]),
        "plantId": int(plants[0]["id"]),
        "deliverPlantId": int(plants[1]["id"]),
        "stageId": int(stage["id"]),
        "compId": int(comp["id"]),
    }


def _seed_lot(
    *,
    plant_id: int,
    comp_id: int,
    stage_id: int,
    qty: int,
    lot_no: str,
) -> Dict[str, Any]:
    next_stage = 100 + int(stage_id)
    now = datetime.now().replace(microsecond=0)
    with get_cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'I', %s,
                %s, %s, 'N', %s,
                %s, 0, 0, 0, 0,
                %s, 0, %s
            )
            """,
            (
                plant_id,
                comp_id,
                qty,
                stage_id,
                next_stage,
                CT_SOURCE_SUPPLIER_DC,
                lot_no,
                now,
                now,
            ),
        )
        ct_id = int(cursor.lastrowid)
        cursor.execute(
            """
            SELECT CS_ID, CS_QTY FROM comp_stock
            WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
            FOR UPDATE
            """,
            (comp_id, plant_id, stage_id),
        )
        stock = cursor.fetchone()
        if stock:
            cursor.execute(
                "UPDATE comp_stock SET CS_QTY = CS_QTY + %s WHERE CS_ID=%s",
                (qty, stock["CS_ID"]),
            )
            cs_id = int(stock["CS_ID"])
            prior = int(float(stock["CS_QTY"] or 0))
        else:
            cursor.execute(
                """
                INSERT INTO comp_stock
                    (CS_COMPID, CS_PLANTID, CS_SUPPLIERID, CS_STAGEID, CS_QTY)
                VALUES (%s, %s, 0, %s, %s)
                """,
                (comp_id, plant_id, stage_id, qty),
            )
            cs_id = int(cursor.lastrowid)
            prior = 0
    return {"ctId": ct_id, "csId": cs_id, "priorStock": prior, "seedQty": qty}


def _cleanup_dc(cm_id: int) -> None:
    with get_cursor() as cursor:
        cursor.execute(
            "SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s", (cm_id,)
        )
        cd_ids = [int(r["CD_ID"]) for r in (cursor.fetchall() or [])]
        if cd_ids:
            fmt = ",".join(["%s"] * len(cd_ids))
            cursor.execute(
                f"DELETE FROM comp_transaction WHERE CT_CDID IN ({fmt})", cd_ids
            )
            cursor.execute(
                f"DELETE FROM comp_inwarddetails WHERE CD_ID IN ({fmt})", cd_ids
            )
        cursor.execute("DELETE FROM comp_inwardmaster WHERE CM_ID=%s", (cm_id,))


def _cleanup_seed(
    *,
    seed_ct_id: int,
    cs_id: int,
    prior_stock: int,
    lot_no: str,
    cm_ids: List[int],
    rn_restore: Optional[Tuple[int, int]] = None,
) -> None:
    for cm_id in cm_ids:
        try:
            _cleanup_dc(cm_id)
        except Exception:
            traceback.print_exc()
    with get_cursor() as cursor:
        cursor.execute("DELETE FROM comp_transaction WHERE CT_ID=%s", (seed_ct_id,))
        cursor.execute("DELETE FROM comp_transaction WHERE CT_LOT_DC=%s", (lot_no,))
        cursor.execute(
            "SELECT CS_ID FROM comp_stock WHERE CS_ID=%s FOR UPDATE", (cs_id,)
        )
        if cursor.fetchone():
            cursor.execute(
                "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                (prior_stock, cs_id),
            )
        if rn_restore:
            rn_id, rn_num = rn_restore
            cursor.execute(
                "UPDATE rm_inventorynumber SET RN_NUMBER=%s WHERE RN_ID=%s",
                (rn_num, rn_id),
            )


def _line(a: Dict[str, Any], lot_no: str, qty: int) -> Dict[str, Any]:
    return {
        "stageId": a["stageId"],
        "compId": a["compId"],
        "lotNo": lot_no,
        "qty": qty,
        "kgQty": 1.0,
        "targetDate": (date.today() + timedelta(days=2)).isoformat(),
        "remarks": "race-stress",
    }


def race_same_lot(f: Failures, a: Dict[str, Any], workers: int) -> None:
    print(f"\n== Same-lot race ({workers} workers, qty=full stock) ==")
    lot_no = f"LN/RACE/{uuid.uuid4().hex[:10].upper()}"
    seed_qty = 5
    seed = _seed_lot(
        plant_id=a["plantId"],
        comp_id=a["compId"],
        stage_id=a["stageId"],
        qty=seed_qty,
        lot_no=lot_no,
    )
    fiscal = fiscal_year_label(date.today())
    inv = fetch_one(
        """
        SELECT RN_ID, RN_NUMBER FROM rm_inventorynumber
        WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s LIMIT 1
        """,
        (a["plantId"], fiscal),
    )
    rn_restore = (
        (int(inv["RN_ID"]), int(inv["RN_NUMBER"])) if inv else None
    )

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Any]] = []
    lock = threading.Lock()

    def worker(i: int) -> None:
        try:
            barrier.wait(timeout=30)
            out = create_outward_dc(
                plant_id=a["plantId"],
                supplier_id=a["supplierId"],
                deliver_plant_id=a["deliverPlantId"],
                lines=[_line(a, lot_no, seed_qty)],
                user_id=0,
            )
            with lock:
                results.append(("ok", out))
        except Exception as exc:
            with lock:
                results.append(("err", str(exc)))

    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(worker, i) for i in range(workers)]
        for fut in as_completed(futs):
            fut.result()
    elapsed = time.perf_counter() - t0

    oks = [r for r in results if r[0] == "ok"]
    errs = [r for r in results if r[0] == "err"]
    print(f"  {len(oks)} success / {len(errs)} reject in {elapsed:.2f}s")
    for _, msg in errs[:3]:
        print(f"    reject sample: {msg}")

    cm_ids = [int(r[1]["cmId"]) for r in oks]
    f.check(len(oks) == 1, f"exactly one DC created (got {len(oks)})")
    f.check(len(errs) == workers - 1, f"other {workers - 1} rejected (got {len(errs)})")
    stock_ok = all(
        "Lot Stock Not Available" in str(e[1]) or "Stock not available" in str(e[1])
        for e in errs
    )
    f.check(stock_ok, "rejects cite lot/stage stock unavailable")

    avail = lot_available_qty(a["compId"], a["plantId"], a["stageId"], lot_no)
    f.check(avail == 0, f"lot avail after race = 0 (got {avail})")

    o_count = int(
        (
            fetch_one(
                """
                SELECT COUNT(*) n FROM comp_transaction
                WHERE CT_LOT_DC=%s AND CT_MOVEMENT='O' AND CT_COMPID=%s
                """,
                (lot_no, a["compId"]),
            )
            or {}
        ).get("n")
        or 0
    )
    f.check(o_count == 1, f"exactly one O movement for lot (got {o_count})")

    _cleanup_seed(
        seed_ct_id=int(seed["ctId"]),
        cs_id=int(seed["csId"]),
        prior_stock=int(seed["priorStock"]),
        lot_no=lot_no,
        cm_ids=cm_ids,
        rn_restore=rn_restore,
    )


def race_draft_double_post(f: Failures, a: Dict[str, Any], workers: int) -> None:
    print(f"\n== Draft double-post race ({workers} workers) ==")
    lot_no = f"LN/RACE/{uuid.uuid4().hex[:10].upper()}"
    seed_qty = 2
    seed = _seed_lot(
        plant_id=a["plantId"],
        comp_id=a["compId"],
        stage_id=a["stageId"],
        qty=seed_qty,
        lot_no=lot_no,
    )
    fiscal = fiscal_year_label(date.today())
    inv = fetch_one(
        """
        SELECT RN_ID, RN_NUMBER FROM rm_inventorynumber
        WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s LIMIT 1
        """,
        (a["plantId"], fiscal),
    )
    rn_restore = (
        (int(inv["RN_ID"]), int(inv["RN_NUMBER"])) if inv else None
    )

    draft = create_outward_draft(
        plant_id=a["plantId"],
        supplier_id=a["supplierId"],
        deliver_plant_id=a["deliverPlantId"],
        user_id=0,
        lines=[_line(a, lot_no, seed_qty)],
    )
    draft_id = int(draft["id"])

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Any]] = []
    lock = threading.Lock()

    def worker(i: int) -> None:
        try:
            barrier.wait(timeout=30)
            out = create_dc_from_draft(draft_id, user_id=0)
            with lock:
                results.append(("ok", out))
        except Exception as exc:
            with lock:
                results.append(("err", str(exc)))

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(worker, i) for i in range(workers)]
        for fut in as_completed(futs):
            fut.result()

    oks = [r for r in results if r[0] == "ok"]
    errs = [r for r in results if r[0] == "err"]
    print(f"  {len(oks)} success / {len(errs)} reject")
    for _, msg in errs[:3]:
        print(f"    reject sample: {msg}")

    cm_ids = [int(r[1]["cmId"]) for r in oks]
    f.check(len(oks) == 1, f"exactly one draft post (got {len(oks)})")
    f.check(len(errs) == workers - 1, f"other {workers - 1} rejected")
    already = all(
        "already posted" in str(e[1]).lower()
        or "not found" in str(e[1]).lower()
        or "lot stock not available" in str(e[1]).lower()
        for e in errs
    )
    f.check(already, "rejects are already-posted / not-found / stock")

    gone = fetch_one("SELECT id FROM outward_dc_drafts WHERE id=%s", (draft_id,))
    f.check(gone is None, "draft row deleted after successful post")

    _cleanup_seed(
        seed_ct_id=int(seed["ctId"]),
        cs_id=int(seed["csId"]),
        prior_stock=int(seed["priorStock"]),
        lot_no=lot_no,
        cm_ids=cm_ids,
        rn_restore=rn_restore,
    )


def race_dc_number_unique(f: Failures, a: Dict[str, Any], workers: int) -> None:
    print(f"\n== DC number uniqueness race ({workers} parallel creates) ==")
    fiscal = fiscal_year_label(date.today())
    inv = fetch_one(
        """
        SELECT RN_ID, RN_NUMBER FROM rm_inventorynumber
        WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s LIMIT 1
        """,
        (a["plantId"], fiscal),
    )
    rn_restore = (
        (int(inv["RN_ID"]), int(inv["RN_NUMBER"])) if inv else None
    )

    seeds = []
    for i in range(workers):
        lot_no = f"LN/RACE/{uuid.uuid4().hex[:10].upper()}"
        seed = _seed_lot(
            plant_id=a["plantId"],
            comp_id=a["compId"],
            stage_id=a["stageId"],
            qty=1,
            lot_no=lot_no,
        )
        seeds.append((lot_no, seed))

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Any]] = []
    lock = threading.Lock()

    def worker(idx: int) -> None:
        lot_no, _seed = seeds[idx]
        try:
            barrier.wait(timeout=30)
            out = create_outward_dc(
                plant_id=a["plantId"],
                supplier_id=a["supplierId"],
                deliver_plant_id=a["deliverPlantId"],
                lines=[_line(a, lot_no, 1)],
                user_id=0,
            )
            with lock:
                results.append(("ok", out))
        except Exception as exc:
            with lock:
                results.append(("err", str(exc)))

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(worker, i) for i in range(workers)]
        for fut in as_completed(futs):
            fut.result()

    oks = [r for r in results if r[0] == "ok"]
    errs = [r for r in results if r[0] == "err"]
    report_nos = [str(r[1]["reportNo"]) for r in oks]
    print(f"  {len(oks)} success / {len(errs)} reject; reports={report_nos}")
    f.check(len(oks) == workers, f"all {workers} creates succeeded (got {len(oks)})")
    f.check(len(set(report_nos)) == len(report_nos), "all DC report numbers unique")

    cm_ids = [int(r[1]["cmId"]) for r in oks]
    # cleanup each seed
    for lot_no, seed in seeds:
        _cleanup_seed(
            seed_ct_id=int(seed["ctId"]),
            cs_id=int(seed["csId"]),
            prior_stock=int(seed["priorStock"]),
            lot_no=lot_no,
            cm_ids=[],
            rn_restore=None,
        )
    for cm_id in cm_ids:
        _cleanup_dc(cm_id)
    if rn_restore:
        with get_cursor() as cursor:
            cursor.execute(
                "UPDATE rm_inventorynumber SET RN_NUMBER=%s WHERE RN_ID=%s",
                (rn_restore[1], rn_restore[0]),
            )


def race_for_update_blocks(f: Failures, a: Dict[str, Any]) -> None:
    """Prove second poster blocks on FOR UPDATE until first releases."""
    print("\n== FOR UPDATE blocks second poster until first finishes ==")
    lot_no = f"LN/RACE/{uuid.uuid4().hex[:10].upper()}"
    seed = _seed_lot(
        plant_id=a["plantId"],
        comp_id=a["compId"],
        stage_id=a["stageId"],
        qty=2,
        lot_no=lot_no,
    )
    stages = (
        a["stageId"],
        100 + a["stageId"],
        200 + a["stageId"],
        300 + a["stageId"],
    )
    hold_ready = threading.Event()
    second_started = threading.Event()
    second_finished = threading.Event()
    hold_release = threading.Event()
    timeline: List[str] = []
    lock = threading.Lock()

    def holder() -> None:
        with get_cursor() as cursor:
            cursor.execute(
                """
                SELECT CT_ID FROM comp_transaction
                WHERE CT_LOT_DC=%s AND CT_COMPID=%s AND CT_PLANTID=%s
                  AND CT_NEXTSTAGE IN (%s,%s,%s,%s)
                ORDER BY CT_ID FOR UPDATE
                """,
                (lot_no, a["compId"], a["plantId"], *stages),
            )
            cursor.fetchall()
            with lock:
                timeline.append("holder_locked")
            hold_ready.set()
            # Keep lock until second has started attempting create
            second_started.wait(timeout=15)
            time.sleep(0.4)
            with lock:
                timeline.append("holder_releasing")
            hold_release.set()
            # connection commits/releases on exit

    def poster() -> None:
        hold_ready.wait(timeout=15)
        second_started.set()
        with lock:
            timeline.append("poster_start")
        t0 = time.perf_counter()
        try:
            create_outward_dc(
                plant_id=a["plantId"],
                supplier_id=a["supplierId"],
                deliver_plant_id=a["deliverPlantId"],
                lines=[_line(a, lot_no, 1)],
                user_id=0,
            )
            waited = time.perf_counter() - t0
            with lock:
                timeline.append(f"poster_done:{waited:.3f}")
        except Exception as exc:
            with lock:
                timeline.append(f"poster_err:{exc}")
        finally:
            second_finished.set()

    fiscal = fiscal_year_label(date.today())
    inv = fetch_one(
        """
        SELECT RN_ID, RN_NUMBER FROM rm_inventorynumber
        WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s LIMIT 1
        """,
        (a["plantId"], fiscal),
    )
    rn_restore = (
        (int(inv["RN_ID"]), int(inv["RN_NUMBER"])) if inv else None
    )

    th = threading.Thread(target=holder)
    tp = threading.Thread(target=poster)
    th.start()
    tp.start()
    th.join(timeout=30)
    tp.join(timeout=30)
    print("  timeline:", " -> ".join(timeline))

    # poster should finish after holder started releasing (blocked while held)
    f.check("holder_locked" in timeline, "holder acquired FOR UPDATE")
    f.check(any(x.startswith("poster_done:") for x in timeline), "poster eventually succeeded")
    waited_s = 0.0
    for item in timeline:
        if item.startswith("poster_done:"):
            waited_s = float(item.split(":")[1])
    f.check(
        waited_s >= 0.3,
        f"poster waited on lock (>=0.3s, got {waited_s:.3f}s)",
    )

    # cleanup posted DC if any
    cm = fetch_one(
        """
        SELECT CM_ID FROM comp_inwardmaster m
        INNER JOIN comp_inwarddetails d ON d.CD_CMID=m.CM_ID
        WHERE d.CD_LOTNO=%s AND m.CM_MOVEMENT='O'
        ORDER BY CM_ID DESC LIMIT 1
        """,
        (lot_no,),
    )
    cm_ids = [int(cm["CM_ID"])] if cm else []
    _cleanup_seed(
        seed_ct_id=int(seed["ctId"]),
        cs_id=int(seed["csId"]),
        prior_stock=int(seed["priorStock"]),
        lot_no=lot_no,
        cm_ids=cm_ids,
        rn_restore=rn_restore,
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--rounds", type=int, default=1)
    args = parser.parse_args()

    app = create_app()
    f = Failures()
    with app.app_context():
        a = _anchors()
        print(
            f"anchors plant={a['plantId']} deliver={a['deliverPlantId']} "
            f"stage={a['stageId']} comp={a['compId']} supplier={a['supplierId']}"
        )
        for round_i in range(args.rounds):
            if args.rounds > 1:
                print(f"\n----- round {round_i + 1}/{args.rounds} -----")
            try:
                race_same_lot(f, a, args.workers)
                race_draft_double_post(f, a, args.workers)
                race_dc_number_unique(f, a, min(args.workers, 6))
                race_for_update_blocks(f, a)
            except Exception:
                traceback.print_exc()
                f.append(f"unhandled exception in round {round_i + 1}")

    print()
    if f:
        print(f"FAILED ({len(f)})")
        for msg in f:
            print(" -", msg)
        return 1
    print("ALL RACE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
