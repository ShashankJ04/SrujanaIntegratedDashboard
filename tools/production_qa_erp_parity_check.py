"""Dry-run in-house production QA vs ERP updateProductionQA (always rolls back).

Compares tables/columns written by ``apply_production_qa`` against live ERP rows
and the ProductionServiceImpl / assignComponentLotStock rules.
"""
from __future__ import annotations

from datetime import date
from pathlib import Path
from typing import Any, Dict, Optional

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


def _pick_pending(*, need_no_lotstock: bool = True) -> Optional[Dict[str, Any]]:
    from backend.db import fetch_all

    rows = fetch_all(
        """
        SELECT
            q.QD_ID AS qd_id,
            q.QD_PDID AS pd_id,
            q.QD_OFFEREDQTY AS offered,
            pd.PD_PLANTID AS plant_id,
            pd.PD_LotNo AS lot_no,
            pd.PD_PRODQTY AS prod_qty,
            pd.PD_SFREJECT AS sf_reject,
            pd.PD_NETQTY AS net_qty,
            pd.PD_OPERATION AS op_no,
            pd.PD_QASTATUS AS pd_qa,
            sp.PS_PARENTCOMPID AS comp_id
        FROM qa_details q
        INNER JOIN production_details pd ON pd.PD_ID = q.QD_PDID
        INNER JOIN scheduled_production sp ON sp.PS_ID = pd.PD_PSID
        WHERE q.QD_SOURCE = %s
          AND q.QD_STATUS = 'P'
          AND q.QD_CRID = 0
          AND q.QD_CMID = 0
          AND pd.PD_OPERATION = 1
          AND q.QD_OFFEREDQTY BETWEEN 1 AND 200
        ORDER BY q.QD_ID DESC
        LIMIT 20
        """,
        (QD_SOURCE_PRODUCTION,),
    )
    for r in rows or []:
        if need_no_lotstock:
            ls = fetch_one(
                "SELECT CL_ID FROM comp_lotstock WHERE CL_LOTNO = %s LIMIT 1",
                (r["lot_no"],),
            )
            if ls:
                continue
        return r
    return (rows or [None])[0]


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
    return int((row or {}).get("id") or FG_STAGE_ID)


def _snap(cursor: Any, *, qd_id: int, pd_id: int, lot_no: str, comp_id: int, plant_id: int, stage: int) -> Dict[str, Any]:
    cursor.execute(
        """
        SELECT QD_ID, QD_PDID, QD_CMID, QD_CRID, QD_SOURCE, QD_OFFEREDQTY, QD_RECEIVEDQTY,
               QD_QTYKG, QD_STATUS, QD_REWORK, QD_NEXTSTAGE, QD_REJTYPE, QD_REMARKS,
               QD_LASTUPDATEDBY
        FROM qa_details WHERE QD_ID = %s
        """,
        (qd_id,),
    )
    qa = cursor.fetchone()
    cursor.execute(
        "SELECT PD_ID, PD_NETQTY, PD_QASTATUS, PD_PRODQTY, PD_SFREJECT FROM production_details WHERE PD_ID = %s",
        (pd_id,),
    )
    pd = cursor.fetchone()
    cursor.execute(
        """
        SELECT CT_ID, CT_MOVEMENT, CT_QTY, CT_PLANTID, CT_OPSTAGE, CT_NEXTSTAGE, CT_FG,
               CT_SOURCE, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID, CT_LOT_DC, CT_COMPID,
               CT_LASTUPDATEDBY
        FROM comp_transaction WHERE CT_QAID = %s
        """,
        (qd_id,),
    )
    txns = list(cursor.fetchall() or [])
    cursor.execute(
        """
        SELECT CL_LOTNO, CL_PLANTID, CL_SUPPLIERID, CL_COMPID, CL_PRODUCTION, CL_FG,
               CL_SCRAP, CL_ADJUSTMENT, CL_DESPATCH, CL_TOTAL, CL_SUSPENSE
        FROM comp_lotstock WHERE CL_LOTNO = %s
        """,
        (lot_no,),
    )
    lot = cursor.fetchone()
    cursor.execute(
        """
        SELECT CS_ID, CS_QTY, CS_COMPID, CS_PLANTID, CS_STAGEID, CS_SUPPLIERID
        FROM comp_stock
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        """,
        (comp_id, plant_id, stage),
    )
    stock = cursor.fetchone()
    return {"qa": qa, "pd": pd, "txns": txns, "lot": lot, "stock": stock}


def _assert_accept(
    f: Failures,
    snap: Dict[str, Any],
    *,
    offered: int,
    received: int,
    qty_kg: float,
    next_stage: int,
    sf_reject: int,
    net_before: float,
    stock_before: float,
    remarks: str,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    pd_id: int,
    qd_id: int,
) -> None:
    q = snap["qa"]
    pd = snap["pd"]
    f.check(q["QD_STATUS"] == "A", "qa QD_STATUS=A")
    f.check(q["QD_REWORK"] == "C", "qa QD_REWORK=C (closed)")
    f.check(int(q["QD_NEXTSTAGE"]) == next_stage, f"qa QD_NEXTSTAGE={next_stage}")
    f.check(int(q["QD_RECEIVEDQTY"]) == received, "qa QD_RECEIVEDQTY")
    f.check(abs(float(q["QD_QTYKG"] or 0) - qty_kg) < 0.0005, "qa QD_QTYKG")
    f.check(str(q["QD_REMARKS"] or "") == remarks, "qa QD_REMARKS")
    f.check(int(q["QD_SOURCE"]) == QD_SOURCE_PRODUCTION, "qa QD_SOURCE=1")
    f.check(int(q["QD_CMID"] or 0) == 0, "qa QD_CMID=0")
    f.check(int(q["QD_CRID"] or 0) == 0, "qa QD_CRID=0")
    f.check(int(q["QD_OFFEREDQTY"]) == offered, "qa QD_OFFEREDQTY unchanged")

    expected_net = float(net_before) + received
    f.check(
        abs(float(pd["PD_NETQTY"] or 0) - expected_net) < 0.0005,
        f"PD_NETQTY {pd['PD_NETQTY']} == {expected_net}",
    )
    # Full accept with no rework balance → PD_QASTATUS A
    f.check(pd["PD_QASTATUS"] == "A", "PD_QASTATUS=A after full accept")

    f.check(len(snap["txns"]) == 1, "one comp_transaction")
    t = snap["txns"][0]
    f.check(t["CT_MOVEMENT"] == "I", "CT_MOVEMENT=I")
    f.check(int(t["CT_SOURCE"]) == QD_SOURCE_PRODUCTION, "CT_SOURCE=1")
    f.check(int(t["CT_QTY"]) == received, "CT_QTY=received")
    f.check(int(t["CT_OPSTAGE"]) == 1, "CT_OPSTAGE=1 (blanking)")
    f.check(int(t["CT_NEXTSTAGE"]) == next_stage, "CT_NEXTSTAGE")
    f.check(t["CT_FG"] == ("Y" if next_stage == FG_STAGE_ID else "N"), "CT_FG")
    f.check(int(t["CT_CDID"] or 0) == 0, "CT_CDID=0")
    f.check(int(t["CT_SUPPID"] or 0) == 0, "CT_SUPPID=0")
    f.check(int(t["CT_PDID"]) == pd_id, "CT_PDID")
    f.check(int(t["CT_QAID"]) == qd_id, "CT_QAID")
    f.check(int(t["CT_COMPID"]) == comp_id, "CT_COMPID")
    f.check(int(t["CT_PLANTID"]) == plant_id, "CT_PLANTID")
    f.check(str(t["CT_LOT_DC"] or "") == lot_no, "CT_LOT_DC")

    lot = snap["lot"]
    f.check(lot is not None, "comp_lotstock created")
    if lot:
        expect_prod = received + max(0, int(sf_reject))
        expect_total = received  # ERP keeps total at CT qty before SF bump
        expect_fg = received if next_stage == FG_STAGE_ID else 0
        expect_susp = max(0, offered - received)
        f.check(int(lot["CL_PRODUCTION"]) == expect_prod, f"CL_PRODUCTION={expect_prod}")
        f.check(int(lot["CL_TOTAL"]) == expect_total, f"CL_TOTAL={expect_total} (received, not prod+SF)")
        f.check(int(lot["CL_FG"]) == expect_fg, f"CL_FG={expect_fg}")
        f.check(int(lot["CL_SUSPENSE"]) == expect_susp, f"CL_SUSPENSE={expect_susp}")
        f.check(int(lot["CL_SUPPLIERID"] or 0) == 0, "CL_SUPPLIERID=0")
        f.check(int(lot["CL_COMPID"]) == comp_id, "CL_COMPID")
        f.check(int(lot["CL_PLANTID"]) == plant_id, "CL_PLANTID")

    stock = snap["stock"]
    f.check(stock is not None, "comp_stock stage row present")
    if stock:
        f.check(
            abs(float(stock["CS_QTY"] or 0) - (float(stock_before) + received)) < 0.0005,
            "comp_stock CS_QTY += received",
        )
        f.check(int(stock["CS_SUPPLIERID"] or 0) == 0, "CS_SUPPLIERID=0")


def _assert_returned(
    f: Failures,
    snap: Dict[str, Any],
    *,
    received: int,
    qty_kg: float,
    prod_qty: int,
    net_before: float,
    remarks: str,
    comp_id: int,
    plant_id: int,
) -> None:
    q = snap["qa"]
    pd = snap["pd"]
    f.check(q["QD_STATUS"] == "R", "qa QD_STATUS=R")
    f.check(q["QD_REWORK"] == "Y", "qa QD_REWORK=Y")
    f.check(int(q["QD_NEXTSTAGE"] or 0) == 0, "qa QD_NEXTSTAGE=0")
    f.check(int(q["QD_RECEIVEDQTY"]) == received, "qa QD_RECEIVEDQTY")
    f.check(abs(float(q["QD_QTYKG"] or 0) - qty_kg) < 0.0005, "qa QD_QTYKG")
    f.check(str(q["QD_REMARKS"] or "") == remarks, "qa QD_REMARKS")
    f.check(len(snap["txns"]) == 0, "no comp_transaction on Returned")
    f.check(
        abs(float(pd["PD_NETQTY"] or 0) - float(net_before)) < 0.0005,
        "PD_NETQTY unchanged on Returned",
    )
    # Returned keeps QA balance (REWORK=Y counts received) → ERP does not set PD_QASTATUS=A
    f.check(pd["PD_QASTATUS"] != "A", "PD_QASTATUS not A while return balance open")
    lot = snap["lot"]
    f.check(lot is not None, "comp_lotstock created on Returned if missing")
    if lot:
        f.check(int(lot["CL_PRODUCTION"]) == int(prod_qty), "CL_PRODUCTION=PD_PRODQTY")
        f.check(int(lot["CL_TOTAL"] or 0) == 0, "CL_TOTAL=0 on Returned create")
        f.check(int(lot["CL_FG"] or 0) == 0, "CL_FG=0")
        f.check(int(lot["CL_COMPID"]) == comp_id, "CL_COMPID")
        f.check(int(lot["CL_PLANTID"]) == plant_id, "CL_PLANTID")


def run_accept(
    f: Failures,
    row: Dict[str, Any],
    *,
    partial: bool = False,
    force_sf: Optional[int] = None,
) -> None:
    label = "Accept partial" if partial else "Accept full"
    if force_sf is not None:
        label += f" (sf={force_sf})"
    print(f"\n== {label} ==")
    offered = int(row["offered"])
    received = max(1, offered - 1) if partial and offered > 1 else offered
    qty_kg = 0.123
    next_stage = _stage_id()
    remarks = "parity-accept"
    sf = int(force_sf) if force_sf is not None else int(float(row["sf_reject"] or 0))
    net_before = float(row["net_qty"] or 0)

    with get_cursor() as cursor:
        try:
            cursor.execute(
                """
                SELECT COALESCE(CS_QTY, 0) AS qty FROM comp_stock
                WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
                """,
                (int(row["comp_id"]), int(row["plant_id"]), next_stage),
            )
            stock_row = cursor.fetchone() or {}
            stock_before = float(stock_row.get("qty") or 0)

            apply_production_qa(
                cursor,
                qd_id=int(row["qd_id"]),
                pd_id=int(row["pd_id"]),
                qa={
                    "qaStatus": "A",
                    "qaReceivedQty": received,
                    "qaQtyKg": qty_kg,
                    "qaRemarks": remarks,
                    "nextStage": next_stage,
                },
                offered_qty=offered,
                plant_id=int(row["plant_id"]),
                comp_id=int(row["comp_id"]),
                lot_no=str(row["lot_no"]),
                op_no=1,
                sf_reject=sf,
                prod_qty=int(float(row["prod_qty"] or 0)),
                user_id=43,
                on=date.today(),
            )
            snap = _snap(
                cursor,
                qd_id=int(row["qd_id"]),
                pd_id=int(row["pd_id"]),
                lot_no=str(row["lot_no"]),
                comp_id=int(row["comp_id"]),
                plant_id=int(row["plant_id"]),
                stage=next_stage,
            )
            _assert_accept(
                f,
                snap,
                offered=offered,
                received=received,
                qty_kg=qty_kg,
                next_stage=next_stage,
                sf_reject=sf,
                net_before=net_before,
                stock_before=stock_before,
                remarks=remarks,
                plant_id=int(row["plant_id"]),
                comp_id=int(row["comp_id"]),
                lot_no=str(row["lot_no"]),
                pd_id=int(row["pd_id"]),
                qd_id=int(row["qd_id"]),
            )
        finally:
            cursor.connection.rollback()
            print("  (rolled back)")


def run_returned(f: Failures, row: Dict[str, Any]) -> None:
    print("\n== Returned ==")
    offered = int(row["offered"])
    received = offered
    qty_kg = 0.01
    remarks = "parity-return"
    net_before = float(row["net_qty"] or 0)
    prod_qty = int(float(row["prod_qty"] or 0))
    next_stage = _stage_id()

    with get_cursor() as cursor:
        try:
            apply_production_qa(
                cursor,
                qd_id=int(row["qd_id"]),
                pd_id=int(row["pd_id"]),
                qa={
                    "qaStatus": "R",
                    "qaReceivedQty": received,
                    "qaQtyKg": qty_kg,
                    "qaRemarks": remarks,
                    "nextStage": 0,
                },
                offered_qty=offered,
                plant_id=int(row["plant_id"]),
                comp_id=int(row["comp_id"]),
                lot_no=str(row["lot_no"]),
                op_no=1,
                sf_reject=int(float(row["sf_reject"] or 0)),
                prod_qty=prod_qty,
                user_id=43,
                on=date.today(),
            )
            snap = _snap(
                cursor,
                qd_id=int(row["qd_id"]),
                pd_id=int(row["pd_id"]),
                lot_no=str(row["lot_no"]),
                comp_id=int(row["comp_id"]),
                plant_id=int(row["plant_id"]),
                stage=next_stage,
            )
            _assert_returned(
                f,
                snap,
                received=received,
                qty_kg=qty_kg,
                prod_qty=prod_qty,
                net_before=net_before,
                remarks=remarks,
                comp_id=int(row["comp_id"]),
                plant_id=int(row["plant_id"]),
            )
        finally:
            cursor.connection.rollback()
            print("  (rolled back)")


def compare_erp_reference_shape(f: Failures) -> None:
    print("\n== ERP reference Accept row shape ==")
    ref = fetch_one(
        """
        SELECT q.QD_STATUS, q.QD_REWORK, q.QD_SOURCE, q.QD_CMID, q.QD_CRID,
               t.CT_MOVEMENT, t.CT_SOURCE, t.CT_CDID, t.CT_SUPPID, t.CT_OPSTAGE, t.CT_FG
        FROM qa_details q
        INNER JOIN comp_transaction t ON t.CT_QAID = q.QD_ID
        WHERE q.QD_SOURCE = 1 AND q.QD_STATUS = 'A' AND q.QD_CRID = 0
        ORDER BY q.QD_ID DESC
        LIMIT 1
        """
    )
    if not ref:
        print("  SKIP no ERP accept reference")
        return
    f.check(ref["QD_STATUS"] == "A" and ref["QD_REWORK"] == "C", "ERP qa A/C")
    f.check(int(ref["QD_SOURCE"]) == 1, "ERP qa source 1")
    f.check(ref["CT_MOVEMENT"] == "I" and int(ref["CT_SOURCE"]) == 1, "ERP txn I/1")
    f.check(int(ref["CT_CDID"] or 0) == 0 and int(ref["CT_SUPPID"] or 0) == 0, "ERP txn cd/supp 0")
    f.check(int(ref["CT_OPSTAGE"]) == 1, "ERP txn opstage 1")


def main() -> int:
    f = Failures()
    compare_erp_reference_shape(f)
    row = _pick_pending(need_no_lotstock=True)
    if not row:
        print("No pending production QA without lotstock — cannot sample Accept/Returned")
        return 1
    print(
        f"\nUsing pending QD_ID={row['qd_id']} lot={row['lot_no']} "
        f"offered={row['offered']} sf={row['sf_reject']}"
    )
    run_accept(f, row, partial=False)
    run_accept(f, row, partial=False, force_sf=5)  # ERP: CL_TOTAL=recv, CL_PRODUCTION=recv+SF
    run_returned(f, row)
    if int(row["offered"]) > 1:
        run_accept(f, row, partial=True)
    print(f"\n{'PASS' if not f else 'FAIL'}: {len(f)} failure(s)")
    for msg in f:
        print(" -", msg)
    return 0 if not f else 1


if __name__ == "__main__":
    raise SystemExit(main())
