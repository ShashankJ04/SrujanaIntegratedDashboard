"""Live E2E: Machine DPR → Add to bin → Weigh (+QA Accept) → Outward → Inward.

Creates a small disposable production trail on a real machine/part that already
has RM issued, then asserts number sync across ERP tables and lot trail.

Usage:
  python tools/e2e_shop_floor_run.py
"""
from __future__ import annotations

import json
import sys
import traceback
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app
from backend.auth import create_token
from backend.bin_cards import (
    create_bin_card,
    list_rm_batches_for_bin,
    post_bin_card,
)
from backend.db import fetch_all, fetch_one, get_cursor
from backend.inward_dc import receive_dc_line
from backend.lot_trail import lot_trail
from backend.models import current_shift_context, upsert_dpr_row
from backend.outward_dc import create_outward_dc, lot_available_qty
from backend.production_qa import list_production_qa_stages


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


def _pick_deliver_plant(issue_plant: int) -> int:
    row = fetch_one(
        """
        SELECT PM_Id AS id
        FROM plantmaster
        WHERE PM_ActiveYN = 'Y' AND PM_Id > 0 AND PM_Id <> %s
        ORDER BY PM_Id
        LIMIT 1
        """,
        (issue_plant,),
    )
    if row:
        return int(row["id"])
    return int(issue_plant)


def _machine_anchor() -> Dict[str, Any]:
    """Prefer SE-PPS-01 / KE242860 which already has RM issued in this plant."""
    qr = fetch_one(
        """
        SELECT q.machine_id, q.qr_token, TRIM(m.MCM_Name) AS machine_label,
               m.MCM_PLANTID AS plant_id
        FROM dpr_machine_qr q
        LEFT JOIN machinemaster m ON m.MCM_Id = q.machine_id
        WHERE q.machine_id = '72'
        LIMIT 1
        """
    )
    if not qr:
        qr = fetch_one(
            """
            SELECT q.machine_id, q.qr_token, TRIM(m.MCM_Name) AS machine_label,
                   m.MCM_PLANTID AS plant_id
            FROM dpr_machine_qr q
            LEFT JOIN machinemaster m ON m.MCM_Id = q.machine_id
            ORDER BY q.machine_id
            LIMIT 1
            """
        )
    if not qr:
        raise RuntimeError("No machine QR tokens")
    plant_id = int(qr.get("plant_id") or 0) or 2
    part_no = "KE242860"
    from backend.models import get_dpr_operator_options

    ops = get_dpr_operator_options()
    if not ops:
        raise RuntimeError("No active operator")
    op = ops[0]
    return {
        "machineId": str(qr["machine_id"]),
        "qrToken": str(qr["qr_token"]),
        "machineLabel": qr.get("machine_label") or "",
        "plantId": plant_id,
        "partNo": part_no,
        "operatorId": int(op["id"]),
        "operatorName": op.get("label") or "",
    }


def _resolve_plant_from_card_or_machine(machine_id: str) -> int:
    row = fetch_one(
        """
        SELECT m.MCM_PLANTID AS plant_id
        FROM machinemaster m
        WHERE m.MCM_Id = %s
        LIMIT 1
        """,
        (machine_id,),
    )
    if row and int(row.get("plant_id") or 0) > 0:
        return int(row["plant_id"])
    posted = fetch_one(
        """
        SELECT pd.PD_PlantId AS plant_id
        FROM dpr_bin_cards c
        JOIN production_details pd ON pd.PD_Id = c.pd_id
        WHERE c.machine_id = %s AND c.status = 'posted' AND c.pd_id IS NOT NULL
        ORDER BY c.id DESC
        LIMIT 1
        """,
        (machine_id,),
    )
    if posted and int(posted.get("plant_id") or 0) > 0:
        return int(posted["plant_id"])
    return 2


def main() -> int:
    f = Failures()
    app = create_app()
    summary: Dict[str, Any] = {"startedAt": datetime.now().isoformat(timespec="seconds")}

    with app.app_context():
        ctx = current_shift_context()
        live_date = str(ctx["reviewDate"])
        shift_code = str(ctx.get("shiftCode") or "3")
        # Prefer Gen/G if we previously used that for this part; else current shift
        print(f"\n=== E2E shop-floor run ===")
        print(f"live_date={live_date} shift={shift_code} today={date.today().isoformat()}")

        anchor = _machine_anchor()
        mid = anchor["machineId"]
        part = anchor["partNo"]
        plant_id = _resolve_plant_from_card_or_machine(mid)
        anchor["plantId"] = plant_id
        print(f"machine={mid} ({anchor['machineLabel']}) part={part} plant={plant_id}")

        batches = list_rm_batches_for_bin(mid, part, live_date)
        heats = batches.get("heats") or []
        tools = batches.get("tools") or []
        f.check(len(heats) >= 1, f"RM batches available ({len(heats)})")
        f.check(len(tools) >= 1, f"tools available ({len(tools)})")
        if not heats or not tools:
            print("Cannot continue without RM/tool — abort")
            return 1
        heat = heats[0]
        tool = tools[0]
        print(f"RM batch rdId={heat['rdId']} heat={heat['heatNo']} pieces={heat.get('pieces')}")
        print(f"tool id={tool.get('id') or tool.get('toolId')} no={tool.get('toolNo') or tool.get('name')}")

        stages = list_production_qa_stages(blanking=True)
        stage = next((s for s in stages if int(s["id"]) != 6), None)
        f.check(bool(stage), "non-FG QA next stage available")
        if not stage:
            return 1
        next_stage = int(stage["id"])
        print(f"QA nextStage={next_stage} ({stage['name']})")

        # --- 1) Machine DPR upsert for live date ---
        print("\n[1] Machine DPR upsert")
        review_id = upsert_dpr_row(
            review_date=live_date,
            machine_id=mid,
            part_no=part,
            planned_qty=50,
            produced_qty=8,
            remarks="E2E shop-floor run",
            updated_by="e2e",
            row_id=None,
            op_id=anchor["operatorId"],
            tool_no=str(tool.get("toolNo") or tool.get("name") or "").strip() or None,
            update_tool_no=True,
            shift_code=shift_code,
            machine_status=None,
            ot_flag="N",
            ot_from=None,
            ot_to=None,
            update_status_ot=False,
        )
        f.check(int(review_id) > 0, f"DPR review id={review_id}")
        review = fetch_one(
            "SELECT id, planned_qty, produced_qty, shift_code, part_no FROM dpr_daily_review WHERE id=%s",
            (review_id,),
        )
        f.check(float(review["planned_qty"]) == 50, "planned_qty=50")
        f.check(float(review["produced_qty"]) == 8, "produced_qty=8")
        summary["reviewId"] = int(review_id)

        # --- 2) Add to bin ---
        print("\n[2] Add to bin")
        from backend.bin_cards import get_rejection_types

        rej_types = get_rejection_types()
        f.check(len(rej_types) >= 1, f"rejection types available ({len(rej_types)})")
        rej_id = int(rej_types[0]["id"])
        sf_nos = 1
        waste_nos = 1
        weighed = 5
        weight_kg = 0.12
        expected_erp_qty = weighed + sf_nos + waste_nos  # 7 — SF comes from reasons sum
        losses = {
            "wastageNos": waste_nos,
            "wastageKg": 0,
            "scrapQty": 0.05,
            "reasons": [{"rejectionTypeId": rej_id, "quantity": sf_nos}],
        }
        client_tok = f"e2e-{uuid.uuid4().hex[:16]}"
        card = create_bin_card(
            machine_id=mid,
            production_date=live_date,
            operator_id=anchor["operatorId"],
            part_no=part,
            machine_qty=5,
            created_by=43,
            shift_code=shift_code,
            losses=losses,
            heat_no=heat["heatNo"],
            rd_id=heat["rdId"],
            ot_flag="N",
            ecs_id=8,
            review_id=review_id,
            qr_token=client_tok,
        )
        card_id = int(card.get("id") or card.get("cardId") or 0)
        qr_token = str(card.get("qrToken") or card.get("qr_token") or client_tok)
        f.check(card_id > 0, f"pending card id={card_id}")
        f.check(str(card.get("status") or "pending") in ("pending", ""), "card pending")
        db_card = fetch_one("SELECT * FROM dpr_bin_cards WHERE id=%s", (card_id,))
        f.check(str(db_card["status"]) == "pending", "DB status pending")
        f.check(float(db_card["machine_qty"] or 0) == 5, "machine_qty=5")
        f.check(int(db_card["sf_reject_nos"] or 0) == sf_nos, "draft SF nos from reasons")
        f.check(int(db_card["wastage_nos"] or 0) == waste_nos, "draft wastage nos")
        summary["cardId"] = card_id
        summary["qrToken"] = qr_token

        # --- 3) Weigh / post with Accept QA ---
        print("\n[3] Weighing post + Accept QA")
        tool_id = int(tool.get("id") or tool.get("toolId") or 0)
        post = post_bin_card(
            card_id,
            {
                "binsCount": 1,
                "producedQty": weighed,
                "weightKg": weight_kg,
                "heatNo": heat["heatNo"],
                "rdId": heat["rdId"],
                "toolId": tool_id,
                "ecsId": 8,
                "wastageNos": waste_nos,
                "wastageKg": 0,
                "scrapQty": 0.05,
                "reasons": [{"rejectionTypeId": rej_id, "quantity": sf_nos}],
                "qaStatus": "A",
                "qaRemarks": "E2E accept",
                "nextStage": next_stage,
                "qaReceivedQty": weighed,
                "qaQtyKg": weight_kg,
            },
            user_id=43,
            updated_by="e2e",
        )
        lot_no = str(post.get("lotNumber") or post.get("lotNo") or post.get("lot_no") or "")
        pd_id = int(post.get("pdId") or post.get("pd_id") or 0)
        f.check(bool(lot_no), f"lot assigned {lot_no}")
        f.check(pd_id > 0, f"pd_id={pd_id}")
        summary["lotNo"] = lot_no
        summary["pdId"] = pd_id

        pd = fetch_one(
            """
            SELECT PD_Id, PD_LotNo, PD_PRODQTY, PD_QTYKG, PD_RDID, PD_SHIFT, PD_ECSID, PD_PlantId
            FROM production_details WHERE PD_Id=%s
            """,
            (pd_id,),
        )
        plant_id = int(pd.get("PD_PlantId") or plant_id)
        f.check(str(pd["PD_LotNo"]) == lot_no, "PD_LotNo matches card")
        f.check(int(float(pd["PD_PRODQTY"])) == expected_erp_qty, f"PD_PRODQTY={expected_erp_qty} (weighed+SF+wastage)")
        f.check(abs(float(pd["PD_QTYKG"]) - weight_kg) < 0.0005, f"PD_QTYKG={weight_kg}")
        f.check(int(pd["PD_RDID"]) == int(heat["rdId"]), "PD_RDID locked to RM batch")

        posted_card = fetch_one("SELECT * FROM dpr_bin_cards WHERE id=%s", (card_id,))
        comp_id = int(posted_card["comp_id"])
        f.check(str(posted_card["status"]) == "posted", "card status posted")
        f.check(int(float(posted_card["produced_qty"])) == weighed, "card produced_qty=weighed")
        f.check(int(posted_card["sf_reject_nos"] or 0) == sf_nos, "card SF nos")
        f.check(int(posted_card["wastage_nos"] or 0) == waste_nos, "card wastage nos")

        review_after = fetch_one(
            """
            SELECT produced_qty, production_entry_qty
            FROM dpr_daily_review WHERE id=%s
            """,
            (review_id,),
        )
        f.check(float(review_after["produced_qty"]) == 8, "review produced_qty stays manual (8)")
        f.check(
            float(review_after["production_entry_qty"]) == expected_erp_qty,
            f"review production_entry_qty={expected_erp_qty} (weighed+SF+wastage)",
        )

        qa = fetch_one(
            """
            SELECT QD_ID, QD_STATUS, QD_OFFEREDQTY, QD_RECEIVEDQTY, QD_QTYKG, QD_NEXTSTAGE, QD_SOURCE
            FROM qa_details WHERE QD_PDID=%s ORDER BY QD_ID DESC LIMIT 1
            """,
            (pd_id,),
        )
        f.check(qa is not None, "qa_details row exists")
        f.check(str(qa["QD_STATUS"]) == "A", "QA Accepted")
        f.check(int(qa["QD_OFFEREDQTY"]) == weighed, "QA offered = weighed good only")
        f.check(int(qa["QD_RECEIVEDQTY"]) == weighed, "QA received = weighed")
        f.check(int(qa["QD_NEXTSTAGE"]) == next_stage, "QA next stage set")
        f.check(int(qa["QD_SOURCE"]) == 1, "QA source production=1")
        summary["qdId"] = int(qa["QD_ID"])

        # stock at next stage should include weighed qty
        stock = fetch_one(
            """
            SELECT CS_QTY FROM comp_stock
            WHERE CS_COMPID=%s AND CS_PLANTID=%s AND CS_STAGEID=%s
            """,
            (comp_id, plant_id, next_stage),
        )
        f.check(stock is not None and float(stock["CS_QTY"]) >= weighed, f"stage stock >= {weighed}")

        avail = lot_available_qty(comp_id, plant_id, next_stage, lot_no)
        f.check(int(avail) >= weighed, f"lot available at stage >= {weighed} (got {avail})")

        # --- 4) Outward DC ---
        print("\n[4] Outward DC")
        supplier = _pick_supplier()
        deliver = _pick_deliver_plant(plant_id)
        out_qty = weighed
        out_kg = weight_kg
        target = (date.today() + timedelta(days=1)).isoformat()
        dc = create_outward_dc(
            plant_id=plant_id,
            supplier_id=int(supplier["id"]),
            deliver_plant_id=deliver,
            lines=[
                {
                    "stageId": next_stage,
                    "compId": comp_id,
                    "lotNo": lot_no,
                    "qty": out_qty,
                    "kgQty": out_kg,
                    "targetDate": target,
                }
            ],
            user_id=43,
            cm_date=date.today().isoformat(),
        )
        report_no = str(dc.get("reportNo") or dc.get("report_no") or "")
        cm_id = int(dc.get("cmId") or dc.get("cm_id") or 0)
        f.check(bool(report_no), f"DC reportNo={report_no}")
        f.check(cm_id > 0, f"DC cmId={cm_id}")
        summary["reportNo"] = report_no
        summary["cmId"] = cm_id

        # ERP gate: Accounts (AP) → Security (SP) → Security Submit (SS).
        # Shop-floor inward only accepts SS DCs (mirrors ERP All Pending).
        print("  simulating ERP security dispatch AP→SS …")
        with get_cursor() as cursor:
            cursor.execute(
                "UPDATE comp_inwardmaster SET CM_EWAYBILLSTATUS='SS' WHERE CM_ID=%s",
                (cm_id,),
            )
        eway = fetch_one(
            "SELECT CM_EWAYBILLSTATUS AS s FROM comp_inwardmaster WHERE CM_ID=%s",
            (cm_id,),
        )
        f.check(str(eway["s"]) == "SS", "DC dispatched (SS) for inward")

        out_line = fetch_one(
            """
            SELECT CD_ID, CD_QTY, CD_KGQTY, CD_LOTNO, CD_OPSTAGE, CD_COMPID
            FROM comp_inwarddetails
            WHERE CD_CMID=%s AND CD_SOURCE='C'
            ORDER BY CD_ID DESC LIMIT 1
            """,
            (cm_id,),
        )
        f.check(out_line is not None, "outward detail line")
        f.check(int(out_line["CD_QTY"]) == out_qty, f"outward qty={out_qty}")
        f.check(str(out_line["CD_LOTNO"]).strip() == lot_no, "outward lot matches")
        cd_id = int(out_line["CD_ID"])
        summary["outwardCdId"] = cd_id

        avail_after = lot_available_qty(comp_id, plant_id, next_stage, lot_no)
        f.check(int(avail_after) == int(avail) - out_qty, f"lot avail reduced by {out_qty} ({avail}->{avail_after})")

        # --- 5) Inward receive ---
        print("\n[5] Inward receive + Accept QA")
        # pick a further stage if possible for inward accept
        inward_stage = next(
            (s for s in stages if int(s["id"]) not in (6, next_stage)),
            stage,
        )
        recv = receive_dc_line(
            cd_id=cd_id,
            receive_qty=out_qty,
            receive_kg=out_kg,
            sf_qty=0,
            sf_kg=0,
            scrap_qty=0,
            scrap_kg=0,
            remarks="E2E inward",
            qa_remarks="E2E inward accept",
            qa_received_qty=out_qty,
            qa_received_kg=out_kg,
            qa_status="A",
            next_stage=int(inward_stage["id"]),
            bins_count=1,
            recv_date=date.today().isoformat(),
            user_id=43,
            supplier_dc_no="E2E-SUP-DC",
        )
        inward_cm = int(recv.get("cmId") or recv.get("cm_id") or 0)
        inward_qd = int(recv.get("qdId") or recv.get("qd_id") or 0)
        f.check(inward_cm > 0, f"inward cmId={inward_cm}")
        f.check(inward_qd > 0, f"inward qdId={inward_qd}")
        summary["inwardCmId"] = inward_cm
        summary["inwardQdId"] = inward_qd

        inward_detail = fetch_one(
            """
            SELECT CD_ID, CD_QTY, CD_KGQTY, CD_OUTWARDID, CD_LOTNO
            FROM comp_inwarddetails WHERE CD_CMID=%s ORDER BY CD_ID DESC LIMIT 1
            """,
            (inward_cm,),
        )
        f.check(int(inward_detail["CD_OUTWARDID"]) == cd_id, "inward links outward CD_ID")
        f.check(int(inward_detail["CD_QTY"]) == out_qty, "inward qty = outward qty")
        f.check(abs(float(inward_detail["CD_KGQTY"]) - out_kg) < 0.0005, "inward kg = outward kg")

        # open balance on outward should be 0
        consumed = fetch_one(
            """
            SELECT COALESCE(SUM(i.CD_QTY),0) AS got
            FROM comp_inwarddetails i
            JOIN comp_inwardmaster m ON m.CM_ID = i.CD_CMID
            WHERE i.CD_OUTWARDID=%s AND m.CM_MOVEMENT='I'
            """,
            (cd_id,),
        )
        f.check(int(float(consumed["got"])) == out_qty, "consumed against outward = full qty")

        # --- 6) Lot trail + HTTP API smoke ---
        print("\n[6] Lot trail + HTTP APIs")
        trail = lot_trail(lot_no, plant_id=plant_id, comp_id=comp_id)
        f.check(bool(trail), "lot_trail returned")
        events = trail.get("events") or []
        print(f"  trail events={len(events)} stages={len(trail.get('stages') or [])}")
        f.check(any(e.get("reportNo") == report_no for e in events), "trail includes outward DC")
        f.check(
            any(
                any(r.get("qty") == out_qty for r in (e.get("receipts") or []))
                for e in events
                if e.get("reportNo") == report_no
            ),
            "trail outward has inward receipt qty",
        )

        token = create_token({"user_id": 43, "login": "vivaan", "name": "E2E"})
        client = app.test_client()

        r = client.get(
            f"/api/dpr/machine/{anchor['qrToken']}/today",
            query_string={"date": live_date, "shift": shift_code},
        )
        f.check(r.status_code == 200, f"GET machine today HTTP {r.status_code}")
        body = r.get_json() or {}
        rows = body.get("rows") or []
        f.check(any(int(x.get("id") or 0) == int(review_id) for x in rows), "machine today includes E2E review")

        r = client.get(
            f"/api/dpr/bin/{qr_token}",
            headers={},
        )
        # bin GET needs auth cookie
        client.set_cookie("auth_token", token)
        r = client.get(f"/api/dpr/bin/{qr_token}")
        f.check(r.status_code == 200, f"GET bin token HTTP {r.status_code}")
        bin_body = r.get_json() or {}
        f.check(str(bin_body.get("lotNo") or bin_body.get("lot_no") or "") == lot_no or lot_no in json.dumps(bin_body, default=str), "bin API shows lot")

        r = client.get(f"/api/outward/dc/{report_no}")
        f.check(r.status_code == 200, f"GET outward DC HTTP {r.status_code}")

        r = client.get(f"/api/inward/dc/{report_no}")
        f.check(r.status_code == 200, f"GET inward pending DC HTTP {r.status_code}")

        r = client.get(f"/api/lots/{lot_no}/trail")
        f.check(r.status_code == 200, f"GET lot trail HTTP {r.status_code}")

        r = client.get(f"/api/track/lot/{lot_no}")
        # track may 200 or redirect
        f.check(r.status_code in (200, 302, 404) or r.status_code < 500, f"track lot HTTP {r.status_code}")

        summary["failures"] = list(f)
        summary["ok"] = len(f) == 0
        print("\n=== SUMMARY ===")
        print(json.dumps(summary, indent=2, default=str))
        if f:
            print(f"\nFAILED {len(f)} checks:")
            for msg in f:
                print(" -", msg)
            return 1
        print("\nALL CHECKS PASSED")
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(2)
