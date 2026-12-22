"""Internal stock transfer parity vs ERP Stock Transfer / Inward Stock.

Compares stored ERP INT rows, then posts disposable internal outward + inward
writes and asserts the same columns. Cleans up seeded stock afterwards.

Usage:
  python tools/internal_erp_parity_check.py
"""
from __future__ import annotations

import threading
import traceback
import uuid
from datetime import date, datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from backend.app import create_app
from backend.db import fetch_all, fetch_one, get_cursor
from backend.inward_dc import (
    QD_SOURCE_INTERNAL,
    complete_pending_qa,
    get_internal_open_lines,
    list_pending_internal_lines,
    receive_internal_batch,
)
from backend.outward_dc import (
    CT_SOURCE_INTERNAL,
    FG_STAGE_ID,
    create_internal_outward,
    get_dc_report,
    list_posted_internal_transfers,
    list_posted_outward_dcs,
)


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _plants() -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT PM_Id AS id, TRIM(PM_Name) AS name
        FROM plantmaster
        WHERE PM_ActiveYN = 'Y' AND PM_Id > 0
        ORDER BY PM_Id
        LIMIT 2
        """
    )
    if len(rows) < 2:
        raise RuntimeError("Need two active plants")
    return rows


def _comp() -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT CO_ID AS id, TRIM(CO_PARTNO) AS part_no, COALESCE(CO_materialTypeId, 0) AS m_type
        FROM components
        WHERE CO_ID > 0
        ORDER BY CO_ID
        LIMIT 1
        """
    )
    if not row:
        raise RuntimeError("No component")
    return row


def _stage(fg: bool = False) -> int:
    if fg:
        return FG_STAGE_ID
    row = fetch_one(
        """
        SELECT OS_ID AS id FROM comp_opstages
        WHERE OS_ActiveYN = 'Y' AND OS_ID <> %s
        ORDER BY OS_ID LIMIT 1
        """,
        (FG_STAGE_ID,),
    )
    return int((row or {}).get("id") or 1)


def _seed_lot(*, plant_id: int, comp_id: int, stage_id: int, qty: int, lot_no: str) -> Dict[str, Any]:
    now = datetime.now().replace(microsecond=0)
    fg = "Y" if stage_id == FG_STAGE_ID else "N"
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
                %s, %s, %s, 3,
                %s, 0, 0, 0, 0,
                %s, 0, %s
            )
            """,
            (plant_id, comp_id, qty, stage_id, stage_id, fg, lot_no, now, now),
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
                "UPDATE comp_stock SET CS_QTY = CS_QTY + %s WHERE CS_ID = %s",
                (qty, stock["CS_ID"]),
            )
            cs_id = int(stock["CS_ID"])
            prior = int(float(stock["CS_QTY"] or 0))
        else:
            cursor.execute(
                """
                INSERT INTO comp_stock (CS_COMPID, CS_PLANTID, CS_SUPPLIERID, CS_STAGEID, CS_QTY)
                VALUES (%s, %s, 0, %s, %s)
                """,
                (comp_id, plant_id, stage_id, qty),
            )
            cs_id = int(cursor.lastrowid)
            prior = 0
    return {"ctId": ct_id, "csId": cs_id, "priorStock": prior, "seedQty": qty}


def _stock_qty(comp_id: int, plant_id: int, stage_id: int) -> int:
    row = fetch_one(
        """
        SELECT CS_QTY AS qty FROM comp_stock
        WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
        """,
        (comp_id, plant_id, stage_id),
    )
    return int(float((row or {}).get("qty") or 0))


def _cleanup_lot(lot_no: str, seeds: List[Dict[str, Any]]) -> None:
    with get_cursor() as cursor:
        cursor.execute(
            """
            SELECT d.CD_ID AS cd_id, d.CD_CMID AS cm_id, m.CM_MOVEMENT AS movement
            FROM comp_inwarddetails d
            INNER JOIN comp_inwardmaster m ON m.CM_ID = d.CD_CMID
            WHERE d.CD_LOTNO = %s
            """,
            (lot_no,),
        )
        rows = list(cursor.fetchall() or [])
        cm_ids = sorted({int(r["cm_id"]) for r in rows})
        cd_ids = [int(r["cd_id"]) for r in rows]
        if cm_ids:
            fmt = ",".join(["%s"] * len(cm_ids))
            cursor.execute(f"SELECT QD_ID FROM qa_details WHERE QD_CMID IN ({fmt})", cm_ids)
            qd_ids = [int(r["QD_ID"]) for r in (cursor.fetchall() or [])]
            if qd_ids:
                qfmt = ",".join(["%s"] * len(qd_ids))
                cursor.execute(f"DELETE FROM inward_return_bins WHERE qd_id IN ({qfmt})", qd_ids)
                cursor.execute(f"DELETE FROM comp_rejectdetails WHERE CR_QAID IN ({qfmt})", qd_ids)
                cursor.execute(f"DELETE FROM qa_details WHERE QD_ID IN ({qfmt})", qd_ids)
            cursor.execute(f"DELETE FROM comp_transaction WHERE CT_LOT_DC=%s", (lot_no,))
            if cd_ids:
                cfmt = ",".join(["%s"] * len(cd_ids))
                cursor.execute(f"DELETE FROM comp_inwarddetails WHERE CD_ID IN ({cfmt})", cd_ids)
            cursor.execute(f"DELETE FROM comp_inwardmaster WHERE CM_ID IN ({fmt})", cm_ids)
        else:
            cursor.execute("DELETE FROM comp_transaction WHERE CT_LOT_DC=%s", (lot_no,))
        cursor.execute("DELETE FROM comp_lotstock WHERE CL_LOTNO=%s", (lot_no,))
        for seed in seeds:
            cursor.execute(
                "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                (seed["priorStock"], seed["csId"]),
            )


def check_erp_samples(f: Failures) -> None:
    print("\n== Recent ERP INT outward / inward shape ==")
    out = fetch_one(
        """
        SELECT CM_ID, CM_REPORTNO, CM_SUPPLIERID, CM_PLANT, CM_RECEIVEPLANT,
               CM_DELIVERPLANT, CM_EWAYBILLSTATUS, CM_MOVEMENT
        FROM comp_inwardmaster
        WHERE CM_MOVEMENT='O' AND CM_SUPPLIERID=0 AND CM_REPORTNO LIKE 'INT/%%'
        ORDER BY CM_ID DESC LIMIT 1
        """
    )
    f.check(bool(out), "found ERP internal outward")
    if out:
        f.check(int(out["CM_SUPPLIERID"] or 0) == 0, "outward CM_SUPPLIERID=0")
        f.check(int(out["CM_DELIVERPLANT"] or 0) == 0, "outward CM_DELIVERPLANT=0")
        f.check(int(out["CM_RECEIVEPLANT"] or 0) > 0, "outward CM_RECEIVEPLANT set")
        f.check(out["CM_EWAYBILLSTATUS"] in (None, ""), "outward eway is NULL")
        d = fetch_one(
            "SELECT CD_SOURCE, CD_SRC, CD_OPSTAGE FROM comp_inwarddetails WHERE CD_CMID=%s LIMIT 1",
            (int(out["CM_ID"]),),
        )
        f.check(str((d or {}).get("CD_SOURCE")) == "C", "outward CD_SOURCE=C")
        f.check(int((d or {}).get("CD_SRC") or 0) == 18, "outward CD_SRC=18")
        txn = fetch_one(
            """
            SELECT CT_SOURCE, CT_NEXTSTAGE, CT_OPSTAGE, CT_FG
            FROM comp_transaction t
            INNER JOIN comp_inwarddetails d ON d.CD_ID = t.CT_CDID
            WHERE d.CD_CMID=%s LIMIT 1
            """,
            (int(out["CM_ID"]),),
        )
        if txn:
            f.check(int(txn["CT_SOURCE"] or 0) == 18, "outward CT_SOURCE=18")
            f.check(
                int(txn["CT_NEXTSTAGE"]) == int(txn["CT_OPSTAGE"]),
                "outward CT_NEXTSTAGE equals operation stage",
            )

    inn = fetch_one(
        """
        SELECT CM_ID, CM_REPORTNO, CM_SUPPLIERID, CM_PLANT, CM_RECEIVEPLANT, CM_DELIVERPLANT
        FROM comp_inwardmaster
        WHERE CM_MOVEMENT='I' AND CM_SUPPLIERID=0 AND CM_REPORTNO LIKE 'INT/%%'
        ORDER BY CM_ID DESC LIMIT 1
        """
    )
    f.check(bool(inn), "found ERP internal inward")
    if inn:
        f.check(int(inn["CM_SUPPLIERID"] or 0) == 0, "inward CM_SUPPLIERID=0")
        f.check(int(inn["CM_DELIVERPLANT"] or 0) == 0, "inward CM_DELIVERPLANT=0")
        f.check(int(inn["CM_RECEIVEPLANT"] or 0) > 0, "inward CM_RECEIVEPLANT is sending unit")
        d = fetch_one(
            "SELECT CD_SOURCE, CD_SRC, CD_OUTWARDID FROM comp_inwarddetails WHERE CD_CMID=%s LIMIT 1",
            (int(inn["CM_ID"]),),
        )
        f.check(int((d or {}).get("CD_SRC") or 0) == 18, "inward CD_SRC=18")
        f.check(int((d or {}).get("CD_OUTWARDID") or 0) > 0, "inward CD_OUTWARDID set")
        q = fetch_one(
            "SELECT QD_SOURCE FROM qa_details WHERE QD_CMID=%s AND QD_CRID=0 LIMIT 1",
            (int(inn["CM_ID"]),),
        )
        f.check(int((q or {}).get("QD_SOURCE") or 0) == 18, "inward QD_SOURCE=18")


def check_supplier_lists_exclude_internal(f: Failures) -> None:
    print("\n== Supplier lists stay supplier-only ==")
    posted = list_posted_outward_dcs(kind="supplier")
    f.check(
        all(not str(r.get("reportNo") or "").upper().startswith("INT/") for r in posted),
        "supplier posted outward has no INT numbers",
    )
    internal = list_posted_internal_transfers()
    f.check(
        all(str(r.get("reportNo") or "").upper().startswith("INT/") for r in internal),
        "internal posted outward is INT only",
    )


def _line(comp: Dict[str, Any], lot_no: str, stage_id: int, qty: int) -> Dict[str, Any]:
    return {
        "compId": int(comp["id"]),
        "lotNo": lot_no,
        "stageId": stage_id,
        "qty": qty,
        "kgQty": 1.5,
        "materialType": int(comp.get("m_type") or 0),
        "remarks": "parity",
    }


def check_writes(f: Failures) -> None:
    print("\n== App internal outward + inward writes ==")
    plants = _plants()
    src = int(plants[0]["id"])
    dst = int(plants[1]["id"])
    comp = _comp()
    stage_id = _stage(False)
    lot = f"LN/INT/{uuid.uuid4().hex[:8].upper()}"
    seeds: List[Dict[str, Any]] = []
    try:
        seeds.append(_seed_lot(plant_id=src, comp_id=int(comp["id"]), stage_id=stage_id, qty=10, lot_no=lot))
        before = _stock_qty(int(comp["id"]), src, stage_id)

        try:
            create_internal_outward(
                plant_id=src,
                receive_plant_id=src,
                lines=[_line(comp, lot, stage_id, 1)],
            )
            f.check(False, "reject same from/to unit")
        except ValueError:
            f.check(True, "reject same from/to unit")

        try:
            create_internal_outward(
                plant_id=src,
                receive_plant_id=dst,
                lines=[_line(comp, lot, stage_id, 1), _line(comp, lot, stage_id, 1)],
            )
            f.check(False, "reject duplicate lot")
        except ValueError as exc:
            f.check("already entered" in str(exc).lower(), f"reject duplicate lot ({exc})")

        try:
            create_internal_outward(
                plant_id=src,
                receive_plant_id=dst,
                lines=[_line(comp, lot, stage_id, 99)],
            )
            f.check(False, "reject stock shortage")
        except ValueError as exc:
            f.check("not available" in str(exc).lower(), f"reject stock shortage ({exc})")

        created = create_internal_outward(
            plant_id=src,
            receive_plant_id=dst,
            lines=[_line(comp, lot, stage_id, 4)],
        )
        rn = created["reportNo"]
        f.check(rn.startswith(f"INT/{src}/"), f"INT number for issuing unit ({rn})")
        report = get_dc_report(rn)
        f.check(bool(report.get("internal")), "report marked internal")
        master = fetch_one(
            """
            SELECT CM_SUPPLIERID, CM_PLANT, CM_RECEIVEPLANT, CM_DELIVERPLANT, CM_EWAYBILLSTATUS
            FROM comp_inwardmaster WHERE CM_ID=%s
            """,
            (created["cmId"],),
        )
        f.check(int(master["CM_SUPPLIERID"]) == 0, "posted supplier 0")
        f.check(int(master["CM_RECEIVEPLANT"]) == dst, "posted receive plant is destination")
        f.check(int(master["CM_DELIVERPLANT"] or 0) == 0, "posted deliver plant 0")
        f.check(master["CM_EWAYBILLSTATUS"] in (None, ""), "posted eway NULL")
        detail = fetch_one(
            "SELECT CD_ID, CD_SRC, CD_SOURCE, CD_TARGETDT FROM comp_inwarddetails WHERE CD_CMID=%s",
            (created["cmId"],),
        )
        f.check(int(detail["CD_SRC"]) == 18, "posted CD_SRC=18")
        f.check(detail["CD_TARGETDT"] in (None, ""), "internal line has no target date")
        txn = fetch_one(
            "SELECT CT_SOURCE, CT_NEXTSTAGE, CT_OPSTAGE, CT_FG FROM comp_transaction WHERE CT_CDID=%s",
            (int(detail["CD_ID"]),),
        )
        f.check(int(txn["CT_SOURCE"]) == CT_SOURCE_INTERNAL, "posted CT_SOURCE=18")
        f.check(int(txn["CT_NEXTSTAGE"]) == stage_id, "posted next stage equals op stage")
        after = _stock_qty(int(comp["id"]), src, stage_id)
        f.check(after == before - 4, f"issuing stock reduced ({before} -> {after})")

        pending = list_pending_internal_lines(report_no=rn)
        f.check(len(pending) == 1, "pending lists the new transfer line")
        open_dc = get_internal_open_lines(rn)
        f.check(len(open_dc["openLines"]) == 1, "open lines before receipt")

        dest_before = _stock_qty(int(comp["id"]), dst, stage_id)
        recv = receive_internal_batch(
            lines=[
                {
                    "cdId": int(detail["CD_ID"]),
                    "receiveQty": 3,
                    "receiveKg": 1.0,
                    "binsCount": 1,
                    "qaStatus": "P",
                }
            ]
        )
        inward_no = recv["inwardReportNo"]
        f.check(str(inward_no).startswith(f"INT/{dst}/"), f"inward INT for receiving unit ({inward_no})")
        inn = fetch_one(
            """
            SELECT CM_ID, CM_PLANT, CM_RECEIVEPLANT, CM_SUPPLIERID, CM_INSPECTIONYN
            FROM comp_inwardmaster WHERE CM_REPORTNO=%s AND CM_MOVEMENT='I'
            """,
            (inward_no,),
        )
        f.check(int(inn["CM_PLANT"]) == dst, "inward CM_PLANT is receiving unit")
        f.check(int(inn["CM_RECEIVEPLANT"]) == src, "inward CM_RECEIVEPLANT is sending unit")
        qa = fetch_one(
            "SELECT QD_ID, QD_SOURCE, QD_STATUS FROM qa_details WHERE QD_CMID=%s",
            (int(inn["CM_ID"]),),
        )
        f.check(int(qa["QD_SOURCE"]) == QD_SOURCE_INTERNAL, "receipt QD_SOURCE=18")
        f.check(str(qa["QD_STATUS"]) == "P", "receipt left QA pending")
        pending_after = list_pending_internal_lines(report_no=rn)
        f.check(len(pending_after) == 0, "partial receipt closes the pending line")

        try:
            receive_internal_batch(
                lines=[
                    {
                        "cdId": int(detail["CD_ID"]),
                        "receiveQty": 1,
                        "receiveKg": 0.2,
                        "binsCount": 1,
                    }
                ]
            )
            f.check(False, "second receipt rejected")
        except ValueError as exc:
            f.check("already received" in str(exc).lower(), f"second receipt rejected ({exc})")

        complete_pending_qa(
            int(qa["QD_ID"]),
            qa_status="A",
            next_stage=stage_id,
            qa_remarks="parity accept",
        )
        dest_after = _stock_qty(int(comp["id"]), dst, stage_id)
        f.check(dest_after == dest_before + 3, f"accepted stock added at receiving unit ({dest_before} -> {dest_after})")
        qa2 = fetch_one(
            "SELECT QD_STATUS, QD_SOURCE, QD_DATE, QD_RECEIVEDQTY FROM qa_details WHERE QD_ID=%s",
            (int(qa["QD_ID"]),),
        )
        f.check(str(qa2["QD_STATUS"]) == "A", "later QA completion accepted")
        f.check(int(qa2["QD_SOURCE"]) == 18, "completed QA keeps QD_SOURCE=18")
        f.check(
            qa2["QD_DATE"].time().isoformat() != "00:00:00",
            f"completed QA date keeps time of day ({qa2['QD_DATE']})",
        )
        accepted_txn = fetch_one(
            "SELECT CT_SOURCE, CT_QTY FROM comp_transaction WHERE CT_QAID=%s AND CT_MOVEMENT='I'",
            (int(qa["QD_ID"]),),
        )
        f.check(
            bool(accepted_txn) and int(accepted_txn["CT_SOURCE"]) == 0,
            f"accepted inward transaction CT_SOURCE=0 ({accepted_txn})",
        )
        inward_detail = fetch_one(
            "SELECT CD_REMARKS FROM comp_inwarddetails WHERE CD_CMID=%s",
            (int(inn["CM_ID"]),),
        )
        f.check(inward_detail["CD_REMARKS"] == "", "blank inward remarks stored as empty string")
    finally:
        _cleanup_lot(lot, seeds)
        # Destination seed restore only covers source seed; dest stock change is undone
        # by deleting QA txn and resetting dest stage if we added a dest seed row.
        # Recalc dest by subtracting accepted qty if still present.
        # Safer: restore dest stock from current minus accepted if lot txns gone.
        # Cleanup already deleted lot txns; dest CS_QTY may still include +3.
        # Restore dest by matching remaining lot absence: subtract if dest increased.
        # We stored dest_before only inside try; recompute by reading current and
        # writing dest_before if the variable exists.
        if "dest_before" in locals():
            with get_cursor() as cursor:
                cursor.execute(
                    """
                    SELECT CS_ID FROM comp_stock
                    WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
                    """,
                    (int(comp["id"]), dst, stage_id),
                )
                row = cursor.fetchone()
                if row:
                    cursor.execute(
                        "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                        (dest_before, row["CS_ID"]),
                    )


def check_fg_and_qa_on_receipt(f: Failures) -> None:
    print("\n== FG line, QA on receipt, disposition ==")
    plants = _plants()
    src = int(plants[0]["id"])
    dst = int(plants[1]["id"])
    comp = _comp()
    lot_fg = f"LN/INTFG/{uuid.uuid4().hex[:8].upper()}"
    lot_r = f"LN/INTR/{uuid.uuid4().hex[:8].upper()}"
    seeds: List[Dict[str, Any]] = []
    dest_fg_before = _stock_qty(int(comp["id"]), dst, FG_STAGE_ID)
    try:
        seeds.append(
            _seed_lot(
                plant_id=src,
                comp_id=int(comp["id"]),
                stage_id=FG_STAGE_ID,
                qty=5,
                lot_no=lot_fg,
            )
        )
        created = create_internal_outward(
            plant_id=src,
            receive_plant_id=dst,
            lines=[_line(comp, lot_fg, FG_STAGE_ID, 2)],
        )
        detail = fetch_one(
            "SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s",
            (created["cmId"],),
        )
        txn = fetch_one(
            "SELECT CT_FG, CT_NEXTSTAGE FROM comp_transaction WHERE CT_CDID=%s",
            (int(detail["CD_ID"]),),
        )
        f.check(str(txn["CT_FG"]) == "Y", "FG outward CT_FG=Y")
        recv = receive_internal_batch(
            lines=[
                {
                    "cdId": int(detail["CD_ID"]),
                    "receiveQty": 2,
                    "receiveKg": 1.0,
                    "binsCount": 1,
                    "qaStatus": "A",
                    "nextStage": FG_STAGE_ID,
                    "qaRemarks": "accepted",
                }
            ]
        )
        f.check(str(recv["receipts"][0]["qaStatus"]) == "A", "QA accepted on receipt")
        dest_fg_after = _stock_qty(int(comp["id"]), dst, FG_STAGE_ID)
        f.check(dest_fg_after == dest_fg_before + 2, "FG accepted into receiving unit")
        fg_txn = fetch_one(
            "SELECT CT_SOURCE FROM comp_transaction WHERE CT_QAID=%s AND CT_MOVEMENT='I'",
            (int(recv["receipts"][0]["qdId"]),),
        )
        f.check(
            bool(fg_txn) and int(fg_txn["CT_SOURCE"]) == 0,
            f"acceptance on receipt writes CT_SOURCE=0 ({fg_txn})",
        )

        stage_id = _stage(False)
        seeds.append(
            _seed_lot(
                plant_id=src,
                comp_id=int(comp["id"]),
                stage_id=stage_id,
                qty=5,
                lot_no=lot_r,
            )
        )
        created_r = create_internal_outward(
            plant_id=src,
            receive_plant_id=dst,
            lines=[_line(comp, lot_r, stage_id, 2)],
        )
        detail_r = fetch_one(
            "SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s",
            (created_r["cmId"],),
        )
        recv_r = receive_internal_batch(
            lines=[
                {
                    "cdId": int(detail_r["CD_ID"]),
                    "receiveQty": 2,
                    "receiveKg": 1.0,
                    "binsCount": 1,
                    "qaStatus": "R",
                    "qaRemarks": "hold for disposition",
                }
            ]
        )
        qd = int(recv_r["receipts"][0]["qdId"])
        rej = fetch_one(
            "SELECT CR_SRC, CR_SOURCE, CR_STATUS FROM comp_rejectdetails WHERE CR_QAID=%s",
            (qd,),
        )
        f.check(bool(rej), "disposition wrote reject row")
        if rej:
            f.check(int(rej["CR_SRC"]) == 0, "disposition CR_SRC=0, matching ERP internal QA form")
            f.check(str(rej["CR_SOURCE"]) == "Q", "disposition CR_SOURCE=Q")
    finally:
        _cleanup_lot(lot_fg, [seeds[0]] if seeds else [])
        if len(seeds) > 1:
            _cleanup_lot(lot_r, [seeds[1]])
        with get_cursor() as cursor:
            cursor.execute(
                """
                SELECT CS_ID FROM comp_stock
                WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
                """,
                (int(comp["id"]), dst, FG_STAGE_ID),
            )
            row = cursor.fetchone()
            if row:
                cursor.execute(
                    "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                    (dest_fg_before, row["CS_ID"]),
                )


def check_concurrent_receipts(f: Failures) -> None:
    print("\n== Concurrent receipts of one internal line ==")
    plants = _plants()
    src = int(plants[0]["id"])
    dst = int(plants[1]["id"])
    comp = _comp()
    stage_id = _stage(False)
    lot = f"LN/INTC/{uuid.uuid4().hex[:8].upper()}"
    seeds: List[Dict[str, Any]] = []
    try:
        seeds.append(
            _seed_lot(
                plant_id=src,
                comp_id=int(comp["id"]),
                stage_id=stage_id,
                qty=6,
                lot_no=lot,
            )
        )
        created = create_internal_outward(
            plant_id=src,
            receive_plant_id=dst,
            lines=[_line(comp, lot, stage_id, 3)],
        )
        detail = fetch_one(
            "SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s",
            (created["cmId"],),
        )
        cd_id = int(detail["CD_ID"])
        results: List[Any] = []
        errors: List[str] = []

        def worker() -> None:
            app = create_app()
            with app.app_context():
                try:
                    results.append(
                        receive_internal_batch(
                            lines=[
                                {
                                    "cdId": cd_id,
                                    "receiveQty": 3,
                                    "receiveKg": 1.0,
                                    "binsCount": 1,
                                }
                            ]
                        )
                    )
                except Exception as exc:
                    errors.append(str(exc))

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        f.check(len(results) == 1, f"exactly one concurrent receipt succeeded ({len(results)})")
        f.check(len(errors) == 1, f"the other concurrent receipt failed ({errors})")
        inn = fetch_all(
            """
            SELECT i.CD_ID FROM comp_inwarddetails i
            INNER JOIN comp_inwardmaster m ON m.CM_ID = i.CD_CMID
            WHERE i.CD_OUTWARDID=%s AND m.CM_MOVEMENT='I'
            """,
            (cd_id,),
        )
        f.check(len(inn) == 1, "only one inward detail linked to the outward line")
    finally:
        _cleanup_lot(lot, seeds)


def main() -> int:
    app = create_app()
    f = Failures()
    with app.app_context():
        try:
            check_erp_samples(f)
            check_supplier_lists_exclude_internal(f)
            check_writes(f)
            check_fg_and_qa_on_receipt(f)
            check_concurrent_receipts(f)
        except Exception:
            traceback.print_exc()
            f.append("unhandled exception")
    print()
    if f:
        print(f"FAILED ({len(f)})")
        for msg in f:
            print(" -", msg)
        return 1
    print("ALL INTERNAL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
