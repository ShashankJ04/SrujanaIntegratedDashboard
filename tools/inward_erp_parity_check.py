"""Dry-run post-inward paths and assert ERP table/field parity (rolls back)."""
from __future__ import annotations

import traceback
from typing import Any, Dict, List, Optional, Tuple

from backend.app import create_app
from backend.db import fetch_all, fetch_one, get_cursor
from backend.inward_dc import (
    CR_SRC_SUPPLIER_SF,
    QD_SOURCE_SUPPLIER_DC,
    _QA_STATUS_ACCEPTED,
    _QA_STATUS_DISPOSITION,
    _book_one_line_locked,
    _parse_line_recv,
)
from backend.outward_dc import CT_SOURCE_SUPPLIER_DC, FG_STAGE_ID


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _pick_open_line() -> Optional[Dict[str, Any]]:
    rows = fetch_all(
        """
        SELECT
          d.CD_ID AS cd_id,
          TRIM(c.CO_PARTNO) AS part_no,
          d.CD_QTY AS sent_qty,
          d.CD_KGQTY AS sent_kg,
          om.CM_REPORTNO AS report_no,
          om.CM_PLANT AS out_plant,
          om.CM_DELIVERPLANT AS out_deliver,
          om.CM_EWAYBILLSTATUS AS eway
        FROM comp_inwarddetails d
        INNER JOIN comp_inwardmaster om ON om.CM_ID = d.CD_CMID
        INNER JOIN components c ON c.CO_ID = d.CD_COMPID
        WHERE om.CM_MOVEMENT = 'O'
          AND d.CD_SOURCE = 'C'
          AND om.CM_SUPPLIERID != 0
          AND om.CM_EWAYBILLSTATUS = 'SS'
          AND om.CM_REPORTNO LIKE 'DC/%%'
        ORDER BY d.CD_ID DESC
        LIMIT 40
        """
    )
    from backend.inward_dc import _consumed_by_outward_ids

    if not rows:
        return None
    consumed = _consumed_by_outward_ids([int(r["cd_id"]) for r in rows])
    for r in rows:
        used, _ = consumed.get(int(r["cd_id"]), (0, 0.0))
        open_qty = int(float(r["sent_qty"] or 0)) - int(used)
        if open_qty >= 1:
            r["open_qty"] = open_qty
            return r
    return None


def _stage_id() -> int:
    row = fetch_one(
        "SELECT OS_ID AS id FROM comp_opstages WHERE OS_ID != %s ORDER BY OS_ID LIMIT 1",
        (FG_STAGE_ID,),
    )
    return int((row or {}).get("id") or FG_STAGE_ID)


def _load_snapshot(cursor: Any, cm_id: int, qd_id: int) -> Dict[str, Any]:
    # Must use the same cursor — booking is uncommitted until get_cursor exits.
    cursor.execute(
        """
        SELECT CM_ID, CM_REPORTNO, CM_PLANT, CM_DELIVERPLANT, CM_RECEIVEPLANT,
               CM_MOVEMENT, CM_INSPECTIONYN, CM_SECURITYID, CM_SUPPLIERID
        FROM comp_inwardmaster WHERE CM_ID=%s
        """,
        (cm_id,),
    )
    master = cursor.fetchone()
    cursor.execute(
        """
        SELECT CD_ID, CD_CMID, CD_QTY, CD_KGQTY, CD_OUTWARDID, CD_SOURCE, CD_SRC,
               CD_OPSTAGE, CD_COMPID, CD_LOTNO
        FROM comp_inwarddetails WHERE CD_CMID=%s
        """,
        (cm_id,),
    )
    detail = cursor.fetchone()
    cursor.execute(
        """
        SELECT QD_ID, QD_CMID, QD_STATUS, QD_REWORK, QD_OFFEREDQTY, QD_RECEIVEDQTY,
               QD_QTYKG, QD_NEXTSTAGE, QD_SOURCE, QD_CRID, QD_PDID, QD_REJTYPE
        FROM qa_details WHERE QD_ID=%s
        """,
        (qd_id,),
    )
    qa = cursor.fetchone()
    cursor.execute(
        """
        SELECT CT_ID, CT_MOVEMENT, CT_QTY, CT_PLANTID, CT_OPSTAGE, CT_NEXTSTAGE,
               CT_FG, CT_SOURCE, CT_CDID, CT_QAID, CT_SUPPID
        FROM comp_transaction WHERE CT_QAID=%s
        """,
        (qd_id,),
    )
    txns = cursor.fetchall()
    cursor.execute(
        """
        SELECT CR_ID, CR_SOURCE, CR_SRC, CR_STATUS, CR_QTY, CR_QTYKG, CR_PLANT, CR_QAID
        FROM comp_rejectdetails WHERE CR_CMID=%s
        """,
        (cm_id,),
    )
    rejects = cursor.fetchall()
    cursor.execute(
        """
        SELECT SD_ID, SD_SOURCE, SD_SRC, SD_QTY, SD_QTYKG, SD_PLANTID, SD_REFNO, SD_MOVEMENT
        FROM comp_scrapdetails WHERE SD_REFNO=%s AND SD_SOURCE='S'
        """,
        (cm_id,),
    )
    scraps = cursor.fetchall()
    return {
        "master": master,
        "detail": detail,
        "qa": qa,
        "txns": list(txns or []),
        "rejects": list(rejects or []),
        "scraps": list(scraps or []),
    }


def _assert_common(
    f: Failures,
    snap: Dict[str, Any],
    *,
    outward_cd: int,
    recv_nos: int,
    recv_kg: float,
    recv_plant: int,
    out_plant: int,
    out_deliver: int,
) -> None:
    m = snap["master"]
    d = snap["detail"]
    q = snap["qa"]
    f.check(m["CM_MOVEMENT"] == "I", "master movement I")
    f.check(int(m["CM_SECURITYID"] or 0) == 0, "master security id 0")
    f.check(m["CM_RECEIVEPLANT"] in (0, None), "master receive plant 0")
    expected_plant = out_deliver if out_deliver > 0 else out_plant
    f.check(
        int(m["CM_PLANT"]) == expected_plant,
        f"CM_PLANT={m['CM_PLANT']} == recv/deliver {expected_plant} (ERP form)",
    )
    f.check(
        int(m["CM_DELIVERPLANT"]) == expected_plant,
        f"CM_DELIVERPLANT={m['CM_DELIVERPLANT']} == {expected_plant}",
    )
    f.check(d["CD_SOURCE"] == "C", "detail CD_SOURCE C")
    f.check(int(d["CD_SRC"]) == CT_SOURCE_SUPPLIER_DC, "detail CD_SRC 3")
    f.check(int(d["CD_OUTWARDID"]) == outward_cd, "detail links outward id")
    f.check(int(d["CD_QTY"]) == recv_nos, f"detail qty {d['CD_QTY']}=={recv_nos}")
    f.check(abs(float(d["CD_KGQTY"] or 0) - recv_kg) < 0.0005, "detail kg")
    f.check(int(q["QD_SOURCE"]) == QD_SOURCE_SUPPLIER_DC, "qa source 3")
    f.check(int(q["QD_CRID"] or 0) == 0, "qa crid 0")
    f.check(int(q["QD_OFFEREDQTY"]) == recv_nos, "qa offered = receive")
    f.check(int(recv_plant) == expected_plant, "recv_plant helper")


def run_case(
    f: Failures,
    line: Dict[str, Any],
    *,
    name: str,
    payload: Dict[str, Any],
    expect: Dict[str, Any],
) -> None:
    print(f"\n== {name} ==")
    parsed = _parse_line_recv(payload)
    from datetime import date

    with get_cursor() as cursor:
        try:
            result = _book_one_line_locked(
                cursor,
                parsed=parsed,
                on=date.today(),
                uid=0,
                supplier_report="CDrw_parity_test.pdf",
            )
            snap = _load_snapshot(cursor, int(result["cmId"]), int(result["qdId"]))
            out_plant = int(line["out_plant"] or 0)
            out_deliver = int(line["out_deliver"] or 0)
            recv_plant = out_deliver if out_deliver > 0 else out_plant
            _assert_common(
                f,
                snap,
                outward_cd=int(line["cd_id"]),
                recv_nos=int(payload["receiveQty"]),
                recv_kg=float(payload.get("receiveKg") or 0),
                recv_plant=recv_plant,
                out_plant=out_plant,
                out_deliver=out_deliver,
            )
            q = snap["qa"]
            m = snap["master"]
            f.check(q["QD_STATUS"] == expect["status"], f"qa status {q['QD_STATUS']}")
            f.check(q["QD_REWORK"] == expect["rework"], f"qa rework {q['QD_REWORK']}")
            f.check(
                int(q["QD_RECEIVEDQTY"] or 0) == expect["received"],
                f"qa received {q['QD_RECEIVEDQTY']}=={expect['received']}",
            )
            f.check(
                abs(float(q["QD_QTYKG"] or 0) - float(expect["qd_kg"])) < 0.0005,
                f"qa kg {q['QD_QTYKG']}=={expect['qd_kg']}",
            )
            f.check(
                int(q["QD_NEXTSTAGE"] or 0) == expect["next"],
                f"qa next {q['QD_NEXTSTAGE']}=={expect['next']}",
            )
            f.check(
                (m["CM_INSPECTIONYN"] or "N") == expect["insp"],
                f"inspection {m['CM_INSPECTIONYN']}=={expect['insp']}",
            )
            f.check(len(snap["txns"]) == expect["txn_n"], f"txn count {len(snap['txns'])}")
            if expect["txn_n"]:
                t = snap["txns"][0]
                f.check(t["CT_MOVEMENT"] == "I", "txn movement I")
                f.check(int(t["CT_SOURCE"]) == QD_SOURCE_SUPPLIER_DC, "txn source 3")
                f.check(int(t["CT_PLANTID"]) == recv_plant, "txn plant = recv plant")
                f.check(int(t["CT_QTY"]) == expect["received"], "txn qty")
                f.check(int(t["CT_NEXTSTAGE"]) == expect["next"], "txn next stage")
                f.check(
                    t["CT_FG"] == ("Y" if expect["next"] == FG_STAGE_ID else "N"),
                    "txn FG flag",
                )
            q_rej = [r for r in snap["rejects"] if r["CR_SOURCE"] == "Q"]
            s_rej = [r for r in snap["rejects"] if r["CR_SOURCE"] == "S"]
            f.check(len(q_rej) == expect["q_rej_n"], f"QA reject rows {len(q_rej)}")
            f.check(len(s_rej) == expect["s_rej_n"], f"SF reject rows {len(s_rej)}")
            f.check(len(snap["scraps"]) == expect["scrap_n"], f"scrap rows {len(snap['scraps'])}")
            if expect["scrap_n"]:
                sc = snap["scraps"][0]
                f.check(sc["SD_SOURCE"] == "S", "scrap source S")
                f.check(int(sc["SD_SRC"]) == CT_SOURCE_SUPPLIER_DC, "scrap src 3")
                f.check(int(sc["SD_PLANTID"]) == recv_plant, "scrap plant = recv")
                f.check(sc["SD_MOVEMENT"] == "I", "scrap movement I")
            if expect["q_rej_n"]:
                rj = q_rej[0]
                f.check(rj["CR_STATUS"] == "P", "QA reject pending")
                f.check(int(rj["CR_SRC"]) == QD_SOURCE_SUPPLIER_DC, "QA reject src 3")
                f.check(int(rj["CR_PLANT"]) == recv_plant, "QA reject plant")
            if expect["s_rej_n"]:
                rj = s_rej[0]
                f.check(int(rj["CR_SRC"]) == CR_SRC_SUPPLIER_SF, "SF reject src 13")
                f.check(int(rj["CR_PLANT"]) == recv_plant, "SF reject plant")
        finally:
            # Always roll back — never leave parity posts in ERP.
            cursor.connection.rollback()
            print("  (rolled back)")


def main() -> None:
    app = create_app()
    fails = Failures()
    with app.app_context():
        line = _pick_open_line()
        if not line:
            print("No open SS supplier DC line found; cannot dry-run book.")
            raise SystemExit(2)
        print(
            f"Using open line cd={line['cd_id']} {line['part_no']} "
            f"dc={line['report_no']} open={line['open_qty']} "
            f"outP={line['out_plant']} outD={line['out_deliver']}"
        )
        stage = _stage_id()
        base = {
            "cdId": int(line["cd_id"]),
            "receiveQty": 1,
            "receiveKg": 0.01,
            "sfQty": 0,
            "sfKg": 0,
            "scrapQty": 0,
            "scrapKg": 0,
            "remarks": "parity-check",
        }

        # 1) Receive only (ERP updateInwardWIPComponents, QA pending)
        run_case(
            fails,
            line,
            name="receive-only (P)",
            payload={**base, "qaStatus": "P"},
            expect={
                "status": "P",
                "rework": "P",
                "received": 0,
                "qd_kg": 0.0,
                "next": 0,
                "insp": "N",
                "txn_n": 0,
                "q_rej_n": 0,
                "s_rej_n": 0,
                "scrap_n": 0,
            },
        )

        # 2) ACCEPTED on-the-spot (inward + updatePendingQA A)
        run_case(
            fails,
            line,
            name="accepted (A)",
            payload={
                **base,
                "qaStatus": "A",
                "nextStage": stage,
                "qaRemarks": "parity accept",
            },
            expect={
                "status": _QA_STATUS_ACCEPTED,
                "rework": "C",
                "received": 1,
                "qd_kg": 0.01,
                "next": stage,
                "insp": "Y",
                "txn_n": 1,
                "q_rej_n": 0,
                "s_rej_n": 0,
                "scrap_n": 0,
            },
        )

        # 3) Disposition on-the-spot
        run_case(
            fails,
            line,
            name="disposition (R)",
            payload={
                **base,
                "qaStatus": "R",
                "qaRemarks": "parity disposition",
            },
            expect={
                "status": _QA_STATUS_DISPOSITION,
                "rework": "Y",
                "received": 1,
                "qd_kg": 0.01,
                "next": 0,
                "insp": "Y",
                "txn_n": 0,
                "q_rej_n": 1,
                "s_rej_n": 0,
                "scrap_n": 0,
            },
        )

        # 4) Receive + scrap
        if int(line["open_qty"]) >= 2:
            run_case(
                fails,
                line,
                name="receive+scrap",
                payload={
                    **base,
                    "scrapQty": 1,
                    "scrapKg": 0.01,
                    "qaStatus": "P",
                },
                expect={
                    "status": "P",
                    "rework": "P",
                    "received": 0,
                    "qd_kg": 0.0,
                    "next": 0,
                    "insp": "N",
                    "txn_n": 0,
                    "q_rej_n": 0,
                    "s_rej_n": 0,
                    "scrap_n": 1,
                },
            )
        else:
            print("\n== receive+scrap ==\n  SKIP open qty < 2")

        # Validation checks (no DB write)
        print("\n== validation checks ==")
        try:
            _parse_line_recv({**base, "receiveQty": 0, "scrapQty": 0})
            fails.check(False, "reject empty receive+scrap")
        except ValueError:
            fails.check(True, "reject empty receive+scrap")
        try:
            _parse_line_recv({**base, "qaStatus": "A", "nextStage": 0, "qaRemarks": "x"})
            fails.check(False, "ACCEPTED requires next stage")
        except ValueError:
            fails.check(True, "ACCEPTED requires next stage")
        try:
            _parse_line_recv({**base, "qaStatus": "A", "nextStage": stage, "qaRemarks": ""})
            fails.check(False, "ACCEPTED requires QA remarks")
        except ValueError:
            fails.check(True, "ACCEPTED requires QA remarks")

        # Historical plant mismatch report
        print("\n== historical plant audit (supplier DC, last 60d) ==")
        bad = fetch_all(
            """
            SELECT im.CM_ID, im.CM_REPORTNO, im.CM_PLANT, im.CM_DELIVERPLANT,
                   om.CM_PLANT AS out_plant, om.CM_DELIVERPLANT AS out_deliver
            FROM comp_inwardmaster im
            INNER JOIN comp_inwarddetails d ON d.CD_CMID = im.CM_ID
            INNER JOIN comp_inwarddetails od ON od.CD_ID = d.CD_OUTWARDID
            INNER JOIN comp_inwardmaster om ON om.CM_ID = od.CD_CMID
            WHERE im.CM_MOVEMENT='I' AND d.CD_SOURCE='C' AND d.CD_SRC=3
              AND om.CM_DELIVERPLANT > 0
              AND om.CM_PLANT <> om.CM_DELIVERPLANT
              AND im.CM_PLANT = om.CM_PLANT
              AND im.CM_DATE >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)
            ORDER BY im.CM_ID DESC
            LIMIT 20
            """
        )
        print(f"cross-plant rows with CM_PLANT=issue plant (pre-fix pattern): {len(bad)}")
        for r in bad[:5]:
            print(" ", r)

    print("\n==== SUMMARY ====")
    if fails:
        print(f"{len(fails)} failure(s):")
        for msg in fails:
            print(" -", msg)
        raise SystemExit(1)
    print("All parity checks passed.")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        raise
