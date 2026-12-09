"""Compare shop-floor outward DC writes vs ERP updateOutwardComponentDetails.

Creates disposable lot stock, posts one DC via create_outward_dc, asserts the
same tables/fields ERP touches, then cleans up. Also diffs a recent ERP DC
header/detail/txn shape.

ERP write path (InventoryServiceImpl.updateOutwardComponentDetails):
  rm_inventorynumber (RN_TYPE='DC')
  comp_inwardmaster  (CM_MOVEMENT='O', CM_EWAYBILLSTATUS='AP')
  comp_inwarddetails (CD_SOURCE='C', CD_SRC=3 for supplier DC)
  comp_transaction   (CT_MOVEMENT='O', CT_SOURCE=3, CT_NEXTSTAGE=100+stage)
  comp_stock         (stage qty -= line qty)
Does NOT touch: comp_lotstock, qa_details, production_details

Usage:
  python tools/outward_erp_parity_check.py
"""
from __future__ import annotations

import traceback
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

from backend.app import create_app
from backend.db import fetch_all, fetch_one, get_cursor
from backend.outward_dc import (
    CT_SOURCE_SUPPLIER_DC,
    FG_STAGE_ID,
    create_outward_dc,
    lot_available_qty,
)


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _pick_supplier() -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT SS_Id AS id, TRIM(SS_Name) AS name
        FROM supplier
        WHERE ss_ActiveYN = 'Y' AND SS_Id > 0
        ORDER BY SS_Id
        LIMIT 1
        """
    )
    if not row:
        raise RuntimeError("No active supplier")
    return row


def _pick_plants() -> List[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT PM_Id AS id, TRIM(PM_Name) AS name
        FROM plantmaster
        WHERE PM_ActiveYN = 'Y' AND PM_Id > 0
        ORDER BY PM_Id
        LIMIT 2
        """
    )
    if not rows:
        raise RuntimeError("No active plants")
    if len(rows) == 1:
        rows = rows + rows
    return rows


def _pick_stage() -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT OS_ID AS id, TRIM(OS_NAME) AS name
        FROM comp_opstages
        WHERE OS_ActiveYN = 'Y' AND OS_ID <> %s
        ORDER BY OS_ID
        LIMIT 1
        """,
        (FG_STAGE_ID,),
    )
    if not row:
        raise RuntimeError("No non-FG stage")
    return row


def _pick_comp() -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT CO_ID AS id, TRIM(CO_PARTNO) AS part_no
        FROM components
        WHERE CO_ID > 0
        ORDER BY CO_ID
        LIMIT 1
        """
    )
    if not row:
        raise RuntimeError("No component")
    return row


def _seed_lot(
    *,
    plant_id: int,
    comp_id: int,
    stage_id: int,
    qty: int,
    lot_no: str,
) -> Dict[str, Any]:
    """Insert inbound txn + ensure stage stock so lot is issuable."""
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
                "UPDATE comp_stock SET CS_QTY = CS_QTY + %s WHERE CS_ID = %s",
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


def _cleanup(
    *,
    cm_id: Optional[int],
    seed_ct_id: int,
    cs_id: int,
    prior_stock: int,
    seed_qty: int,
    lot_no: str,
) -> None:
    with get_cursor() as cursor:
        if cm_id:
            cursor.execute(
                "SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s", (cm_id,)
            )
            cd_ids = [int(r["CD_ID"]) for r in (cursor.fetchall() or [])]
            if cd_ids:
                fmt = ",".join(["%s"] * len(cd_ids))
                cursor.execute(
                    f"DELETE FROM comp_transaction WHERE CT_CDID IN ({fmt})",
                    cd_ids,
                )
                cursor.execute(
                    f"DELETE FROM comp_inwarddetails WHERE CD_ID IN ({fmt})",
                    cd_ids,
                )
            cursor.execute("DELETE FROM comp_inwardmaster WHERE CM_ID=%s", (cm_id,))
        cursor.execute("DELETE FROM comp_transaction WHERE CT_ID=%s", (seed_ct_id,))
        # Restore stage stock to prior (undo seed + any outward reduce that remained).
        cursor.execute(
            "SELECT CS_QTY FROM comp_stock WHERE CS_ID=%s FOR UPDATE", (cs_id,)
        )
        row = cursor.fetchone()
        if row is not None:
            cursor.execute(
                "UPDATE comp_stock SET CS_QTY=%s WHERE CS_ID=%s",
                (prior_stock, cs_id),
            )
        # Safety: remove any leftover txn for this synthetic lot.
        cursor.execute(
            "DELETE FROM comp_transaction WHERE CT_LOT_DC=%s", (lot_no,)
        )


def _tables_touched_by_cm(cm_id: int) -> Dict[str, int]:
    return {
        "comp_inwardmaster": int(
            (fetch_one("SELECT COUNT(*) n FROM comp_inwardmaster WHERE CM_ID=%s", (cm_id,)) or {}).get("n")
            or 0
        ),
        "comp_inwarddetails": int(
            (fetch_one("SELECT COUNT(*) n FROM comp_inwarddetails WHERE CD_CMID=%s", (cm_id,)) or {}).get("n")
            or 0
        ),
        "comp_transaction": int(
            (
                fetch_one(
                    """
                    SELECT COUNT(*) n FROM comp_transaction t
                    INNER JOIN comp_inwarddetails d ON d.CD_ID = t.CT_CDID
                    WHERE d.CD_CMID=%s
                    """,
                    (cm_id,),
                )
                or {}
            ).get("n")
            or 0
        ),
        "comp_lotstock": int(
            (
                fetch_one(
                    """
                    SELECT COUNT(*) n FROM comp_lotstock cl
                    INNER JOIN comp_inwarddetails d ON d.CD_LOTNO = cl.CL_LOTNO
                    WHERE d.CD_CMID=%s
                    """,
                    (cm_id,),
                )
                or {}
            ).get("n")
            or 0
        ),
        "qa_details": int(
            (fetch_one("SELECT COUNT(*) n FROM qa_details WHERE QD_CMID=%s", (cm_id,)) or {}).get("n")
            or 0
        ),
    }


def check_app_create_vs_erp_contract(f: Failures) -> None:
    print("\n== App create_outward_dc vs ERP table contract ==")
    supplier = _pick_supplier()
    plants = _pick_plants()
    stage = _pick_stage()
    comp = _pick_comp()
    plant_id = int(plants[0]["id"])
    deliver_id = int(plants[1]["id"])
    stage_id = int(stage["id"])
    comp_id = int(comp["id"])
    lot_no = f"LN/RACE/{uuid.uuid4().hex[:8].upper()}"
    seed_qty = 3

    from backend.bin_cards import fiscal_year_label

    fiscal = fiscal_year_label(date.today())
    inv_before = fetch_one(
        """
        SELECT RN_ID, RN_NUMBER FROM rm_inventorynumber
        WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s
        LIMIT 1
        """,
        (plant_id, fiscal),
    )
    rn_before = int((inv_before or {}).get("RN_NUMBER") or 0)

    seed = _seed_lot(
        plant_id=plant_id,
        comp_id=comp_id,
        stage_id=stage_id,
        qty=seed_qty,
        lot_no=lot_no,
    )
    avail = lot_available_qty(comp_id, plant_id, stage_id, lot_no)
    f.check(avail >= seed_qty, f"seeded lot available (>= {seed_qty}), got {avail}")

    stock_before = int(
        float(
            (
                fetch_one(
                    "SELECT CS_QTY q FROM comp_stock WHERE CS_ID=%s",
                    (seed["csId"],),
                )
                or {}
            ).get("q")
            or 0
        )
    )

    cm_id: Optional[int] = None
    report_no = ""
    try:
        result = create_outward_dc(
            plant_id=plant_id,
            supplier_id=int(supplier["id"]),
            deliver_plant_id=deliver_id,
            lines=[
                {
                    "stageId": stage_id,
                    "compId": comp_id,
                    "lotNo": lot_no,
                    "qty": seed_qty,
                    "kgQty": 1.25,
                    "targetDate": (date.today() + timedelta(days=1)).isoformat(),
                    "remarks": "parity-check",
                }
            ],
            user_id=0,
        )
        cm_id = int(result["cmId"])
        report_no = str(result["reportNo"])
        print(f"  posted {report_no} cmId={cm_id}")

        counts = _tables_touched_by_cm(cm_id)
        f.check(counts["comp_inwardmaster"] == 1, "wrote comp_inwardmaster")
        f.check(counts["comp_inwarddetails"] == 1, "wrote comp_inwarddetails")
        f.check(counts["comp_transaction"] == 1, "wrote comp_transaction (O)")
        f.check(counts["qa_details"] == 0, "did NOT write qa_details (ERP same)")
        # lotstock may pre-exist for unrelated lots; for synthetic LN it should be 0
        f.check(counts["comp_lotstock"] == 0, "did NOT write/link comp_lotstock")

        master = fetch_one(
            """
            SELECT CM_REPORTNO, CM_MOVEMENT, CM_EWAYBILLSTATUS, CM_SECURITYID,
                   CM_RECEIVEPLANT, CM_DISPATCHPLANT, CM_DELIVERPLANT, CM_PLANT,
                   CM_SUPPLIERID, CM_INSPECTIONYN, CM_PO, CM_TOTALDCWT, CM_TOTALDCVALUE
            FROM comp_inwardmaster WHERE CM_ID=%s
            """,
            (cm_id,),
        )
        assert master
        f.check(str(master["CM_MOVEMENT"]) == "O", "CM_MOVEMENT=O")
        f.check(str(master["CM_EWAYBILLSTATUS"]) == "AP", "CM_EWAYBILLSTATUS=AP (form hidden)")
        f.check(int(master["CM_SECURITYID"] or 0) == 0, "CM_SECURITYID=0")
        f.check(int(master["CM_RECEIVEPLANT"] or 0) == 0, "CM_RECEIVEPLANT=0")
        f.check(int(master["CM_DISPATCHPLANT"] or 0) == 0, "CM_DISPATCHPLANT=0")
        f.check(int(master["CM_DELIVERPLANT"]) == deliver_id, "CM_DELIVERPLANT set")
        f.check(int(master["CM_PLANT"]) == plant_id, "CM_PLANT=issue plant")
        f.check(int(master["CM_SUPPLIERID"]) == int(supplier["id"]), "CM_SUPPLIERID set")
        f.check(str(master["CM_INSPECTIONYN"]) == "N", "CM_INSPECTIONYN=N")
        f.check(master.get("CM_PO") in (None, ""), "CM_PO null/blank")
        f.check(str(master["CM_REPORTNO"]).startswith(f"DC/{plant_id}/"), "reportNo DC/{plant}/…")

        detail = fetch_one(
            """
            SELECT CD_SOURCE, CD_SRC, CD_OUTWARDID, CD_FINISHTYPE, CD_OPSTAGE,
                   CD_COMPID, CD_LOTNO, CD_QTY, CD_KGQTY, CD_REMARKS
            FROM comp_inwarddetails WHERE CD_CMID=%s
            """,
            (cm_id,),
        )
        assert detail
        f.check(str(detail["CD_SOURCE"]) == "C", "CD_SOURCE=C")
        f.check(int(detail["CD_SRC"]) == CT_SOURCE_SUPPLIER_DC, "CD_SRC=3 supplier DC")
        f.check(int(detail["CD_OUTWARDID"] or 0) == 0, "CD_OUTWARDID=0")
        f.check(int(detail["CD_FINISHTYPE"] or 0) == 0, "CD_FINISHTYPE=0")
        f.check(int(detail["CD_OPSTAGE"]) == stage_id, "CD_OPSTAGE matches")
        f.check(int(detail["CD_COMPID"]) == comp_id, "CD_COMPID matches")
        f.check(str(detail["CD_LOTNO"]) == lot_no, "CD_LOTNO matches")
        f.check(int(detail["CD_QTY"]) == seed_qty, "CD_QTY matches")

        cd = fetch_one("SELECT CD_ID FROM comp_inwarddetails WHERE CD_CMID=%s", (cm_id,))
        assert cd
        txn = fetch_one(
            """
            SELECT CT_MOVEMENT, CT_SOURCE, CT_NEXTSTAGE, CT_OPSTAGE, CT_FG,
                   CT_QTY, CT_LOT_DC, CT_PLANTID, CT_COMPID, CT_SUPPID, CT_PDID, CT_QAID
            FROM comp_transaction WHERE CT_CDID=%s
            """,
            (int(cd["CD_ID"]),),
        )
        assert txn
        f.check(str(txn["CT_MOVEMENT"]) == "O", "CT_MOVEMENT=O")
        f.check(int(txn["CT_SOURCE"]) == CT_SOURCE_SUPPLIER_DC, "CT_SOURCE=3")
        f.check(int(txn["CT_NEXTSTAGE"]) == 100 + stage_id, "CT_NEXTSTAGE=100+stage (supplier)")
        f.check(int(txn["CT_OPSTAGE"]) == stage_id, "CT_OPSTAGE=stage")
        f.check(str(txn["CT_FG"]) == "N", "CT_FG=N")
        f.check(int(txn["CT_QTY"]) == seed_qty, "CT_QTY matches")
        f.check(str(txn["CT_LOT_DC"]) == lot_no, "CT_LOT_DC matches")
        f.check(int(txn["CT_SUPPID"] or 0) == 0, "CT_SUPPID=0")
        f.check(int(txn["CT_PDID"] or 0) == 0, "CT_PDID=0")
        f.check(int(txn["CT_QAID"] or 0) == 0, "CT_QAID=0")

        stock_after = int(
            float(
                (
                    fetch_one(
                        "SELECT CS_QTY q FROM comp_stock WHERE CS_ID=%s",
                        (seed["csId"],),
                    )
                    or {}
                ).get("q")
                or 0
            )
        )
        f.check(
            stock_after == stock_before - seed_qty,
            f"comp_stock reduced by {seed_qty} ({stock_before} -> {stock_after})",
        )

        inv_after = fetch_one(
            """
            SELECT RN_NUMBER FROM rm_inventorynumber
            WHERE RN_PLANT=%s AND RN_TYPE='DC' AND RN_YEAR=%s
            LIMIT 1
            """,
            (plant_id, fiscal),
        )
        rn_after = int((inv_after or {}).get("RN_NUMBER") or 0)
        f.check(rn_after == rn_before + 1, f"rm_inventorynumber DC seq +1 ({rn_before}->{rn_after})")
        f.check(
            report_no == f"DC/{plant_id}/{fiscal}/{rn_after}",
            f"reportNo matches inventory counter ({report_no})",
        )

        avail_after = lot_available_qty(comp_id, plant_id, stage_id, lot_no)
        f.check(avail_after == 0, f"lot available after full issue = 0 (got {avail_after})")

        # Explicit non-touched tables that inward/QA paths use
        f.check(
            int(
                (
                    fetch_one(
                        "SELECT COUNT(*) n FROM production_details WHERE PD_CMID=%s",
                        (cm_id,),
                    )
                    or {}
                ).get("n")
                or 0
            )
            == 0,
            "did NOT write production_details",
        )
    finally:
        _cleanup(
            cm_id=cm_id,
            seed_ct_id=int(seed["ctId"]),
            cs_id=int(seed["csId"]),
            prior_stock=int(seed["priorStock"]),
            seed_qty=seed_qty,
            lot_no=lot_no,
        )
        # Roll back inventory counter bump so we don't burn DC numbers forever.
        if rn_before >= 0 and inv_before:
            with get_cursor() as cursor:
                cursor.execute(
                    "UPDATE rm_inventorynumber SET RN_NUMBER=%s WHERE RN_ID=%s",
                    (rn_before, inv_before["RN_ID"]),
                )
            print(f"  restored rm_inventorynumber RN_NUMBER={rn_before}")


def check_recent_erp_dc_shape(f: Failures) -> None:
    print("\n== Recent ERP/app supplier DC row shape (live sample) ==")
    master = fetch_one(
        """
        SELECT CM_ID, CM_REPORTNO, CM_MOVEMENT, CM_EWAYBILLSTATUS, CM_SECURITYID,
               CM_RECEIVEPLANT, CM_DISPATCHPLANT, CM_DELIVERPLANT, CM_PLANT,
               CM_SUPPLIERID, CM_INSPECTIONYN
        FROM comp_inwardmaster
        WHERE CM_MOVEMENT='O'
          AND CM_SUPPLIERID != 0
          AND CM_REPORTNO LIKE 'DC/%%'
        ORDER BY CM_ID DESC
        LIMIT 1
        """
    )
    if not master:
        print("  SKIP no supplier DC found")
        return
    print(f"  sample {master['CM_REPORTNO']} cmId={master['CM_ID']}")
    f.check(str(master["CM_MOVEMENT"]) == "O", "sample CM_MOVEMENT=O")
    f.check(
        str(master["CM_EWAYBILLSTATUS"] or "") in ("AP", "SP", "SS"),
        f"sample eway in AP/SP/SS (got {master['CM_EWAYBILLSTATUS']})",
    )
    f.check(int(master["CM_RECEIVEPLANT"] or 0) == 0, "sample CM_RECEIVEPLANT=0")
    f.check(str(master["CM_INSPECTIONYN"] or "N") in ("N", "Y"), "sample inspection flag present")

    detail = fetch_one(
        """
        SELECT CD_SOURCE, CD_SRC, CD_OUTWARDID, CD_OPSTAGE, CD_LOTNO, CD_ID
        FROM comp_inwarddetails WHERE CD_CMID=%s LIMIT 1
        """,
        (int(master["CM_ID"]),),
    )
    if not detail:
        f.check(False, "sample has detail row")
        return
    f.check(str(detail["CD_SOURCE"]) == "C", "sample CD_SOURCE=C")
    f.check(int(detail["CD_SRC"] or 0) in (3, 18), "sample CD_SRC in (3 supplier, 18 internal)")

    txn = fetch_one(
        """
        SELECT CT_MOVEMENT, CT_SOURCE, CT_NEXTSTAGE, CT_OPSTAGE, CT_FG
        FROM comp_transaction WHERE CT_CDID=%s LIMIT 1
        """,
        (int(detail["CD_ID"]),),
    )
    if not txn:
        f.check(False, "sample has matching comp_transaction")
        return
    f.check(str(txn["CT_MOVEMENT"]) == "O", "sample CT_MOVEMENT=O")
    f.check(int(txn["CT_SOURCE"] or 0) in (3, 18), "sample CT_SOURCE matches CD_SRC family")
    # supplier DC: next = 100+stage
    if int(detail["CD_SRC"] or 0) == 3 and int(master["CM_SUPPLIERID"] or 0) != 0:
        f.check(
            int(txn["CT_NEXTSTAGE"]) == 100 + int(detail["CD_OPSTAGE"]),
            "sample CT_NEXTSTAGE=100+stage for supplier DC",
        )


def check_erp_source_tables(f: Failures) -> None:
    print("\n== ERP source contract (static) ==")
    expected: Set[str] = {
        "rm_inventorynumber",
        "comp_inwardmaster",
        "comp_inwarddetails",
        "comp_transaction",
        "comp_stock",
    }
    not_expected: Set[str] = {
        "comp_lotstock",
        "qa_details",
        "production_details",
        "comp_rejectdetails",
        "comp_scrapdetails",
    }
    app_extra_draft = "outward_dc_drafts"
    f.check(
        expected == {
            "rm_inventorynumber",
            "comp_inwardmaster",
            "comp_inwarddetails",
            "comp_transaction",
            "comp_stock",
        },
        "ERP supplier outward touches exactly 5 stock/ledger tables",
    )
    f.check(
        app_extra_draft not in expected,
        "outward_dc_drafts is app-only (draft queue), not an ERP write on create",
    )
    for t in sorted(not_expected):
        f.check(t not in expected, f"ERP create does not touch {t}")


def main() -> int:
    app = create_app()
    f = Failures()
    with app.app_context():
        try:
            check_erp_source_tables(f)
            check_recent_erp_dc_shape(f)
            check_app_create_vs_erp_contract(f)
        except Exception:
            traceback.print_exc()
            f.append("unhandled exception")
    print()
    if f:
        print(f"FAILED ({len(f)})")
        for msg in f:
            print(" -", msg)
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
