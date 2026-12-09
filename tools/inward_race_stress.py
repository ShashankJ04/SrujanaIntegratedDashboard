"""Concurrent stress tests for supplier inward receive + Complete QA races.

Covers:
  1. Same outward line double-receive — FOR UPDATE on outward CD + open balance
  2. Same pending QR double Accept — FOR UPDATE on qa_details + status=P guard
  3. Same pending QR double Disposition
  4. FOR UPDATE blocks second receiver until first releases

Usage:
  python tools/inward_race_stress.py
  python tools/inward_race_stress.py --workers 12 --rounds 2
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

from backend.app import create_app
from backend.db import fetch_one, get_cursor
from backend.inward_dc import (
    FG_STAGE_ID,
    complete_pending_qa,
    receive_dc_line,
)
from backend.outward_dc import CT_SOURCE_SUPPLIER_DC as OUT_SRC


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
    next_stage = fetch_one(
        """
        SELECT OS_ID AS id FROM comp_opstages
        WHERE OS_ActiveYN='Y' AND OS_ID<>%s
        ORDER BY OS_ID
        LIMIT 1 OFFSET 1
        """,
        (FG_STAGE_ID,),
    )
    comp = fetch_one(
        "SELECT CO_ID AS id FROM components WHERE CO_ID>0 ORDER BY CO_ID LIMIT 1"
    )
    if not supplier or not plants or not stage or not comp:
        raise RuntimeError("Missing anchors")
    if len(plants) == 1:
        plants = plants + plants
    qa_next = int((next_stage or stage)["id"])
    if qa_next == int(stage["id"]):
        # Prefer a different next stage when available; Accept still valid with same.
        qa_next = int(stage["id"])
    return {
        "supplierId": int(supplier["id"]),
        "plantId": int(plants[0]["id"]),
        "deliverPlantId": int(plants[1]["id"]),
        "stageId": int(stage["id"]),
        "qaNextStage": qa_next,
        "compId": int(comp["id"]),
    }


def _seed_dispatched_outward(
    *,
    a: Dict[str, Any],
    qty: int,
    lot_no: str,
) -> Dict[str, Any]:
    """Disposable outward line with CM_EWAYBILLSTATUS=SS (ready to inward)."""
    on = date.today()
    now = datetime.now().replace(microsecond=0)
    report_no = f"DC/RACE/{uuid.uuid4().hex[:10].upper()}"
    with get_cursor() as cursor:
        cursor.execute(
            """
            INSERT INTO comp_inwardmaster (
                CM_REPORTNO, CM_DATE, CM_SUPPLIERID, CM_PO, CM_PLANT,
                CM_RECEIVEPLANT, CM_MOVEMENT, CM_INSPECTIONYN,
                CM_TOTALDCVALUE, CM_TOTALDCWT, CM_EWAYBILLSTATUS,
                CM_SECURITYID, CM_CREATEDBY, CM_CREATEDDATE, CM_LASTUPDATEDBY,
                CM_DISPATCHPLANT, CM_DELIVERPLANT
            ) VALUES (
                %s, %s, %s, NULL, %s,
                0, 'O', 'N',
                0, 0, 'SS',
                0, 0, %s, 0,
                0, %s
            )
            """,
            (
                report_no,
                on,
                a["supplierId"],
                a["plantId"],
                on,
                a["deliverPlantId"],
            ),
        )
        cm_id = int(cursor.lastrowid)
        cursor.execute(
            """
            INSERT INTO comp_inwarddetails (
                CD_CMID, CD_COMPID, CD_LOTNO, CD_TARGETDT, CD_QTY, CD_KGQTY,
                CD_KGQTYVALUE, CD_FINISHTYPE, CD_OPSTAGE, CD_MTYPE,
                CD_OUTWARDID, CD_SOURCE, CD_SRC, CD_REMARKS, CD_LASTUPDATEDBY
            ) VALUES (
                %s, %s, %s, NULL, %s, %s,
                0, 0, %s, 0,
                0, 'C', %s, 'race-seed', 0
            )
            """,
            (
                cm_id,
                a["compId"],
                lot_no,
                qty,
                float(qty) * 0.01,
                a["stageId"],
                OUT_SRC,
            ),
        )
        cd_id = int(cursor.lastrowid)
        # Optional O txn so lot ledger looks real (not required for inward open calc).
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'O', %s,
                %s, %s, 'N', %s,
                %s, %s, 0, 0, 0,
                %s, 0, %s
            )
            """,
            (
                a["plantId"],
                a["compId"],
                qty,
                a["stageId"],
                100 + a["stageId"],
                OUT_SRC,
                lot_no,
                cd_id,
                now,
                now,
            ),
        )
        ct_id = int(cursor.lastrowid)
    return {"cmId": cm_id, "cdId": cd_id, "ctId": ct_id, "reportNo": report_no, "qty": qty}


def _cleanup_inward_bundle(cm_id: int, qd_id: Optional[int] = None) -> None:
    with get_cursor() as cursor:
        if qd_id:
            cursor.execute("DELETE FROM inward_return_bins WHERE qd_id=%s", (qd_id,))
            cursor.execute("DELETE FROM comp_transaction WHERE CT_QAID=%s", (qd_id,))
            cursor.execute("DELETE FROM qa_details WHERE QD_ID=%s", (qd_id,))
        cursor.execute(
            "DELETE FROM comp_rejectdetails WHERE CR_CMID=%s", (cm_id,)
        )
        cursor.execute(
            "DELETE FROM comp_scrapdetails WHERE SD_REFNO=%s AND SD_SOURCE='S'",
            (cm_id,),
        )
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
        cursor.execute("DELETE FROM qa_details WHERE QD_CMID=%s", (cm_id,))
        cursor.execute("DELETE FROM comp_inwardmaster WHERE CM_ID=%s", (cm_id,))


def _cleanup_outward_seed(seed: Dict[str, Any], inward_cm_ids: List[int]) -> None:
    for cm_id in inward_cm_ids:
        try:
            # Find qd for bins cleanup
            qd = fetch_one(
                "SELECT QD_ID AS id FROM qa_details WHERE QD_CMID=%s LIMIT 1",
                (cm_id,),
            )
            _cleanup_inward_bundle(cm_id, int(qd["id"]) if qd else None)
        except Exception:
            traceback.print_exc()
    with get_cursor() as cursor:
        cursor.execute(
            "DELETE FROM comp_transaction WHERE CT_ID=%s", (seed["ctId"],)
        )
        cursor.execute(
            "DELETE FROM comp_inwarddetails WHERE CD_ID=%s", (seed["cdId"],)
        )
        cursor.execute(
            "DELETE FROM comp_inwardmaster WHERE CM_ID=%s", (seed["cmId"],)
        )


def _recv_payload(cd_id: int, qty: int, *, qa: str = "P", next_stage: int = 0) -> Dict[str, Any]:
    payload: Dict[str, Any] = {
        "cdId": cd_id,
        "receiveQty": qty,
        "receiveKg": float(qty) * 0.01,
        "sfQty": 0,
        "sfKg": 0,
        "scrapQty": 0,
        "scrapKg": 0,
        "binsCount": 1,
        "remarks": "race-recv",
        "qaStatus": qa,
    }
    if qa == "A":
        payload["nextStage"] = next_stage
        payload["qaRemarks"] = "race accept"
    elif qa == "R":
        payload["qaRemarks"] = "race disposition"
    return payload


def race_same_outward_receive(f: Failures, a: Dict[str, Any], workers: int) -> None:
    print(f"\n== Same outward-line receive race ({workers} workers, full open qty) ==")
    lot_no = f"LN/IRACE/{uuid.uuid4().hex[:10].upper()}"
    seed_qty = 4
    seed = _seed_dispatched_outward(a=a, qty=seed_qty, lot_no=lot_no)
    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Any]] = []
    lock = threading.Lock()

    def worker(_i: int) -> None:
        try:
            barrier.wait(timeout=30)
            out = receive_dc_line(
                cd_id=seed["cdId"],
                receive_qty=seed_qty,
                receive_kg=seed_qty * 0.01,
                bins_count=1,
                qa_status="P",
                remarks="race",
                supplier_dc_no=f"RACE-{uuid.uuid4().hex[:6]}",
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

    f.check(len(oks) == 1, f"exactly one receive (got {len(oks)})")
    f.check(len(errs) == workers - 1, f"other {workers - 1} rejected")
    over = all(
        "exceeds open" in str(e[1]).lower() or "open balance" in str(e[1]).lower()
        for e in errs
    )
    f.check(over, "rejects cite open-balance exceeded")

    n_in = int(
        (
            fetch_one(
                """
                SELECT COUNT(*) n FROM comp_inwarddetails
                WHERE CD_OUTWARDID=%s AND CD_SOURCE='C'
                """,
                (seed["cdId"],),
            )
            or {}
        ).get("n")
        or 0
    )
    f.check(n_in == 1, f"exactly one inward detail linked (got {n_in})")

    inward_cms = [int(r[1]["cmId"]) for r in oks]
    _cleanup_outward_seed(seed, inward_cms)


def race_complete_qa(
    f: Failures, a: Dict[str, Any], workers: int, *, status: str
) -> None:
    label = "Accept" if status == "A" else "Disposition"
    print(f"\n== Complete QA {label} race ({workers} workers) ==")
    lot_no = f"LN/IRACE/{uuid.uuid4().hex[:10].upper()}"
    seed = _seed_dispatched_outward(a=a, qty=2, lot_no=lot_no)

    # Book receive-only first (single).
    booked = receive_dc_line(
        cd_id=seed["cdId"],
        receive_qty=2,
        receive_kg=0.02,
        bins_count=1,
        qa_status="P",
        remarks="race-pre",
        supplier_dc_no=f"RACE-QA-{uuid.uuid4().hex[:6]}",
        user_id=0,
    )
    qd_id = int(booked["qdId"])
    cm_id = int(booked["cmId"])

    barrier = threading.Barrier(workers)
    results: List[Tuple[str, Any]] = []
    lock = threading.Lock()

    def worker(_i: int) -> None:
        try:
            barrier.wait(timeout=30)
            out = complete_pending_qa(
                qd_id,
                qa_status=status,
                next_stage=a["qaNextStage"] if status == "A" else 0,
                qa_remarks=f"race {label}",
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
    print(f"  {len(oks)} success / {len(errs)} reject")
    for _, msg in errs[:3]:
        print(f"    reject sample: {msg}")

    f.check(len(oks) == 1, f"exactly one QA {label} (got {len(oks)})")
    f.check(len(errs) == workers - 1, f"other {workers - 1} rejected")
    already = all("already" in str(e[1]).lower() for e in errs)
    f.check(already, "rejects say already QA'd")

    qa = fetch_one("SELECT QD_STATUS s FROM qa_details WHERE QD_ID=%s", (qd_id,))
    f.check(str((qa or {}).get("s")) == status, f"final QD_STATUS={status}")

    if status == "A":
        txn_n = int(
            (
                fetch_one(
                    "SELECT COUNT(*) n FROM comp_transaction WHERE CT_QAID=%s",
                    (qd_id,),
                )
                or {}
            ).get("n")
            or 0
        )
        f.check(txn_n == 1, f"exactly one Accept txn (got {txn_n})")
    else:
        rej_n = int(
            (
                fetch_one(
                    """
                    SELECT COUNT(*) n FROM comp_rejectdetails
                    WHERE CR_QAID=%s AND CR_SOURCE='Q'
                    """,
                    (qd_id,),
                )
                or {}
            ).get("n")
            or 0
        )
        f.check(rej_n == 1, f"exactly one Q reject row (got {rej_n})")

    # Cleanup Accept stock bump if any
    if status == "A":
        with get_cursor() as cursor:
            cursor.execute(
                """
                SELECT CT_QTY, CT_NEXTSTAGE, CT_COMPID, CT_PLANTID, CT_LOT_DC
                FROM comp_transaction WHERE CT_QAID=%s
                """,
                (qd_id,),
            )
            txn = cursor.fetchone()
            if txn:
                cursor.execute(
                    """
                    SELECT CS_ID, CS_QTY FROM comp_stock
                    WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
                    FOR UPDATE
                    """,
                    (txn["CT_COMPID"], txn["CT_PLANTID"], txn["CT_NEXTSTAGE"]),
                )
                st = cursor.fetchone()
                if st:
                    new_q = max(0, int(float(st["CS_QTY"] or 0)) - int(txn["CT_QTY"]))
                    cursor.execute(
                        "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                        (new_q, st["CS_ID"]),
                    )
                # Remove synthetic lotstock if we created it under race lot
                cursor.execute(
                    "DELETE FROM comp_lotstock WHERE CL_LOTNO=%s",
                    (txn["CT_LOT_DC"],),
                )

    _cleanup_outward_seed(seed, [cm_id])


def race_for_update_blocks_receive(f: Failures, a: Dict[str, Any]) -> None:
    print("\n== FOR UPDATE blocks second receive until first releases ==")
    lot_no = f"LN/IRACE/{uuid.uuid4().hex[:10].upper()}"
    seed = _seed_dispatched_outward(a=a, qty=3, lot_no=lot_no)

    hold_ready = threading.Event()
    second_started = threading.Event()
    timeline: List[str] = []
    lock = threading.Lock()
    booked_cm: List[int] = []

    def holder() -> None:
        with get_cursor() as cursor:
            cursor.execute(
                """
                SELECT d.CD_ID
                FROM comp_inwarddetails d
                INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
                WHERE d.CD_ID = %s
                  AND om.CM_MOVEMENT = 'O'
                FOR UPDATE
                """,
                (seed["cdId"],),
            )
            cursor.fetchone()
            with lock:
                timeline.append("holder_locked")
            hold_ready.set()
            second_started.wait(timeout=15)
            time.sleep(0.4)
            with lock:
                timeline.append("holder_releasing")

    def poster() -> None:
        hold_ready.wait(timeout=15)
        second_started.set()
        with lock:
            timeline.append("poster_start")
        t0 = time.perf_counter()
        try:
            out = receive_dc_line(
                cd_id=seed["cdId"],
                receive_qty=1,
                receive_kg=0.01,
                bins_count=1,
                qa_status="P",
                remarks="blocked-race",
                supplier_dc_no=f"RACE-BLK-{uuid.uuid4().hex[:6]}",
                user_id=0,
            )
            waited = time.perf_counter() - t0
            with lock:
                timeline.append(f"poster_done:{waited:.3f}")
                booked_cm.append(int(out["cmId"]))
        except Exception as exc:
            with lock:
                timeline.append(f"poster_err:{exc}")

    th = threading.Thread(target=holder)
    tp = threading.Thread(target=poster)
    th.start()
    tp.start()
    th.join(timeout=30)
    tp.join(timeout=30)
    print("  timeline:", " -> ".join(timeline))

    f.check("holder_locked" in timeline, "holder acquired FOR UPDATE on outward CD")
    f.check(any(x.startswith("poster_done:") for x in timeline), "poster succeeded")
    waited_s = 0.0
    for item in timeline:
        if item.startswith("poster_done:"):
            waited_s = float(item.split(":")[1])
    f.check(waited_s >= 0.3, f"poster waited on lock (>=0.3s, got {waited_s:.3f}s)")

    _cleanup_outward_seed(seed, booked_cm)


def race_for_update_blocks_qa(f: Failures, a: Dict[str, Any]) -> None:
    print("\n== FOR UPDATE blocks second QA Accept until first releases ==")
    lot_no = f"LN/IRACE/{uuid.uuid4().hex[:10].upper()}"
    seed = _seed_dispatched_outward(a=a, qty=2, lot_no=lot_no)
    booked = receive_dc_line(
        cd_id=seed["cdId"],
        receive_qty=2,
        receive_kg=0.02,
        bins_count=1,
        qa_status="P",
        remarks="qa-block-pre",
        supplier_dc_no=f"RACE-QBLK-{uuid.uuid4().hex[:6]}",
        user_id=0,
    )
    qd_id = int(booked["qdId"])
    cm_id = int(booked["cmId"])

    hold_ready = threading.Event()
    second_started = threading.Event()
    timeline: List[str] = []
    lock = threading.Lock()

    def holder() -> None:
        with get_cursor() as cursor:
            cursor.execute(
                "SELECT QD_ID FROM qa_details WHERE QD_ID=%s FOR UPDATE",
                (qd_id,),
            )
            cursor.fetchone()
            with lock:
                timeline.append("holder_locked")
            hold_ready.set()
            second_started.wait(timeout=15)
            time.sleep(0.4)
            with lock:
                timeline.append("holder_releasing")

    def poster() -> None:
        hold_ready.wait(timeout=15)
        second_started.set()
        with lock:
            timeline.append("poster_start")
        t0 = time.perf_counter()
        try:
            complete_pending_qa(
                qd_id,
                qa_status="A",
                next_stage=a["qaNextStage"],
                qa_remarks="blocked accept",
                user_id=0,
            )
            waited = time.perf_counter() - t0
            with lock:
                timeline.append(f"poster_done:{waited:.3f}")
        except Exception as exc:
            with lock:
                timeline.append(f"poster_err:{exc}")

    th = threading.Thread(target=holder)
    tp = threading.Thread(target=poster)
    th.start()
    tp.start()
    th.join(timeout=30)
    tp.join(timeout=30)
    print("  timeline:", " -> ".join(timeline))

    f.check("holder_locked" in timeline, "holder acquired FOR UPDATE on qa_details")
    f.check(any(x.startswith("poster_done:") for x in timeline), "Accept eventually ran")
    waited_s = 0.0
    for item in timeline:
        if item.startswith("poster_done:"):
            waited_s = float(item.split(":")[1])
    f.check(waited_s >= 0.3, f"Accept waited on lock (>=0.3s, got {waited_s:.3f}s)")

    # undo stock + lotstock from Accept
    with get_cursor() as cursor:
        cursor.execute(
            """
            SELECT CT_QTY, CT_NEXTSTAGE, CT_COMPID, CT_PLANTID, CT_LOT_DC
            FROM comp_transaction WHERE CT_QAID=%s
            """,
            (qd_id,),
        )
        txn = cursor.fetchone()
        if txn:
            cursor.execute(
                """
                SELECT CS_ID, CS_QTY FROM comp_stock
                WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
                FOR UPDATE
                """,
                (txn["CT_COMPID"], txn["CT_PLANTID"], txn["CT_NEXTSTAGE"]),
            )
            st = cursor.fetchone()
            if st:
                new_q = max(0, int(float(st["CS_QTY"] or 0)) - int(txn["CT_QTY"]))
                cursor.execute(
                    "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                    (new_q, st["CS_ID"]),
                )
            cursor.execute(
                "DELETE FROM comp_lotstock WHERE CL_LOTNO=%s", (txn["CT_LOT_DC"],)
            )

    _cleanup_outward_seed(seed, [cm_id])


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
            f"stage={a['stageId']} qaNext={a['qaNextStage']} "
            f"comp={a['compId']} supplier={a['supplierId']}"
        )
        for round_i in range(args.rounds):
            if args.rounds > 1:
                print(f"\n----- round {round_i + 1}/{args.rounds} -----")
            try:
                race_same_outward_receive(f, a, args.workers)
                race_complete_qa(f, a, args.workers, status="A")
                race_complete_qa(f, a, args.workers, status="R")
                race_for_update_blocks_receive(f, a)
                race_for_update_blocks_qa(f, a)
            except Exception:
                traceback.print_exc()
                f.append(f"unhandled exception in round {round_i + 1}")

    print()
    if f:
        print(f"FAILED ({len(f)})")
        for msg in f:
            print(" -", msg)
        return 1
    print("ALL INWARD/QA RACE CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
