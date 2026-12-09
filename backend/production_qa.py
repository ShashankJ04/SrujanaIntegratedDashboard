"""In-house production QA — ERP ``updateProductionQA`` / ``productionQAList.htm``.

Used when weighing posts with optional Accept / Returned on the same transaction
as ``insertProductionEntry`` (``QD_SOURCE=1``).
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Dict, List, Optional

from .db import fetch_all

FG_STAGE_ID = 6
QD_SOURCE_PRODUCTION = 1


def list_production_qa_stages(*, blanking: bool = True) -> List[Dict[str, Any]]:
    """Next-stage options for production QA (ERP ``osList`` + blanking filter).

    ERP ``getStage`` for ``opNo == 1`` skips stages whose ``OS_OPSTAGE == 2``.
    """
    rows = fetch_all(
        """
        SELECT
            OS_ID AS id,
            TRIM(OS_NAME) AS name,
            COALESCE(OS_OPSTAGE, 0) AS op_stage
        FROM comp_opstages
        WHERE OS_ID IS NOT NULL
          AND OS_ActiveYN = 'Y'
        ORDER BY OS_ID
        """
    ) or []
    out: List[Dict[str, Any]] = []
    for row in rows:
        stage_id = int(row.get("id") or 0)
        name = str(row.get("name") or "").strip()
        if stage_id <= 0 or not name:
            continue
        if blanking and int(row.get("op_stage") or 0) == 2:
            continue
        out.append({"id": stage_id, "name": name})
    return out


def _as_int(raw: Any, *, name: str = "value") -> int:
    try:
        return int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be a number") from None


def parse_weigh_qa_payload(
    payload: Dict[str, Any], *, offered_qty: int, default_kg: float
) -> Dict[str, Any]:
    """Optional on-post QA. Blank / P → leave pending for ERP productionQAList."""
    status = str(
        payload.get("qaStatus") or payload.get("qdStatus") or ""
    ).strip().upper()
    if not status or status == "P":
        return {"qaStatus": "P"}

    if status not in ("A", "R"):
        raise ValueError("Select QA status (ACCEPTED or RETURNED)")

    remarks = str(payload.get("qaRemarks") or payload.get("qdRemarks") or "").strip()
    if not remarks:
        raise ValueError("QA remarks are required")

    recv_raw = payload.get("qaReceivedQty")
    if recv_raw in (None, ""):
        received = int(offered_qty)
    else:
        received = _as_int(recv_raw, name="QA received qty")
    if received < 0:
        raise ValueError("QA received qty cannot be negative")
    if received > int(offered_qty):
        raise ValueError("QA received qty cannot exceed offered qty")

    kg_raw = payload.get("qaQtyKg")
    if kg_raw in (None, ""):
        qty_kg = float(default_kg or 0)
    else:
        try:
            qty_kg = float(kg_raw)
        except (TypeError, ValueError):
            raise ValueError("QA received kg must be a number") from None
    if qty_kg < 0:
        raise ValueError("QA received kg cannot be negative")

    next_stage = 0
    if status == "A":
        next_stage = _as_int(
            payload.get("nextStage") or payload.get("qdNextStage") or 0,
            name="next stage",
        )
        if next_stage <= 0:
            raise ValueError("Next Stage is required when ACCEPTED")
    return {
        "qaStatus": status,
        "qaRemarks": remarks,
        "qaReceivedQty": received,
        "qaQtyKg": qty_kg,
        "nextStage": next_stage,
    }


def _increase_stage_stock(
    cursor: Any, comp_id: int, plant_id: int, stage_id: int, qty: int
) -> None:
    if qty <= 0:
        return
    cursor.execute(
        """
        SELECT CS_ID, CS_QTY
        FROM comp_stock
        WHERE CS_COMPID = %s AND CS_PLANTID = %s AND CS_STAGEID = %s
        FOR UPDATE
        """,
        (comp_id, plant_id, stage_id),
    )
    row = cursor.fetchone()
    if row:
        current = int(float(row.get("CS_QTY") or 0))
        cursor.execute(
            "UPDATE comp_stock SET CS_QTY = %s WHERE CS_ID = %s",
            (current + qty, row["CS_ID"]),
        )
        return
    cursor.execute(
        """
        INSERT INTO comp_stock (CS_COMPID, CS_PLANTID, CS_SUPPLIERID, CS_STAGEID, CS_QTY)
        VALUES (%s, %s, 0, %s, %s)
        """,
        (comp_id, plant_id, stage_id, qty),
    )


def _upsert_lot_stock_after_accept(
    cursor: Any,
    *,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    received_qty: int,
    next_stage: int,
    offered_qty: int,
    sf_reject: int,
) -> None:
    """ERP ``assignComponentLotStock`` + suspense (offered − received).

    On a brand-new lot row ERP also adds ``PD_SFReject`` into ``CL_PRODUCTION``.
    """
    cursor.execute(
        """
        SELECT *
        FROM comp_lotstock
        WHERE CL_LOTNO = %s
        FOR UPDATE
        """,
        (lot_no,),
    )
    row = cursor.fetchone()
    suspense_add = max(0, int(offered_qty) - int(received_qty))
    if not row:
        # ERP assignComponentLotStock: production/total start as CT qty (received),
        # then updateProductionQA adds PD_SFReject into production only — total stays received.
        production = int(received_qty) + max(0, int(sf_reject))
        fg = received_qty if next_stage == FG_STAGE_ID else 0
        cursor.execute(
            """
            INSERT INTO comp_lotstock (
                CL_PLANTID, CL_SUPPLIERID, CL_COMPID, CL_LOTNO,
                CL_PRODUCTION, CL_FG, CL_SCRAP, CL_ADJUSTMENT, CL_DESPATCH,
                CL_TOTAL, CL_SUSPENSE
            ) VALUES (
                %s, 0, %s, %s,
                %s, %s, 0, 0, 0,
                %s, %s
            )
            """,
            (
                plant_id,
                comp_id,
                lot_no,
                production,
                fg,
                int(received_qty),
                suspense_add,
            ),
        )
        return

    production = int(row.get("CL_PRODUCTION") or 0)
    adjustment = int(row.get("CL_ADJUSTMENT") or 0)
    scrap = int(row.get("CL_SCRAP") or 0)
    despatch = int(row.get("CL_DESPATCH") or 0)
    fg = int(row.get("CL_FG") or 0)
    suspense = int(row.get("CL_SUSPENSE") or 0) + suspense_add
    if next_stage == FG_STAGE_ID:
        fg += received_qty
    total = (production + adjustment) - (scrap + despatch)
    if total < 0:
        total = 0
    cursor.execute(
        """
        UPDATE comp_lotstock
        SET CL_FG = %s, CL_TOTAL = %s, CL_SUSPENSE = %s
        WHERE CL_LOTNO = %s
        """,
        (fg, total, suspense, lot_no),
    )


def _ensure_lot_stock_on_return(
    cursor: Any,
    *,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    prod_qty: int,
) -> None:
    """ERP Returned path: create lotstock with production = PD_PRODQTY if missing."""
    cursor.execute(
        """
        SELECT CL_ID
        FROM comp_lotstock
        WHERE CL_LOTNO = %s
        FOR UPDATE
        """,
        (lot_no,),
    )
    if cursor.fetchone():
        return
    # ERP Returned path only sets CL_PRODUCTION = PD_PRODQTY (CL_TOTAL stays 0).
    cursor.execute(
        """
        INSERT INTO comp_lotstock (
            CL_PLANTID, CL_SUPPLIERID, CL_COMPID, CL_LOTNO,
            CL_PRODUCTION, CL_FG, CL_SCRAP, CL_ADJUSTMENT, CL_DESPATCH,
            CL_TOTAL, CL_SUSPENSE
        ) VALUES (
            %s, 0, %s, %s,
            %s, 0, 0, 0, 0,
            0, 0
        )
        """,
        (plant_id, comp_id, lot_no, prod_qty),
    )


def _update_production_details_qa_status(cursor: Any, pd_id: int) -> None:
    """ERP ``updateProductionDetailsStatus`` — set PD_QASTATUS='A' when balance is 0."""
    cursor.execute(
        """
        SELECT PD_Id
        FROM production_details
        WHERE PD_Id = %s
        FOR UPDATE
        """,
        (int(pd_id),),
    )
    if not cursor.fetchone():
        return
    cursor.execute(
        """
        SELECT COALESCE(
            SUM(
                CASE
                    WHEN QD_Status = 'P' THEN QD_OfferedQty
                    WHEN QD_Status = 'R' AND QD_Rework = 'Y' THEN QD_ReceivedQTy
                    ELSE 0
                END
            ),
            0
        ) AS balance
        FROM qa_details
        WHERE QD_CRID = 0
          AND QD_PDID = %s
          AND QD_Rework NOT IN ('C')
        """,
        (int(pd_id),),
    )
    qa_row = cursor.fetchone() or {}
    balance = float(qa_row.get("balance") or 0)
    cursor.execute(
        """
        SELECT PR_BalanceQty AS balance
        FROM production_rework
        WHERE PR_PDID = %s
        ORDER BY PR_Id DESC
        LIMIT 1
        """,
        (int(pd_id),),
    )
    rw_row = cursor.fetchone()
    if rw_row is not None:
        balance += float(rw_row.get("balance") or 0)
    if balance > 0:
        return
    cursor.execute(
        "UPDATE production_details SET PD_QASTATUS = 'A' WHERE PD_Id = %s",
        (int(pd_id),),
    )


def apply_production_qa(
    cursor: Any,
    *,
    qd_id: int,
    pd_id: int,
    qa: Dict[str, Any],
    offered_qty: int,
    plant_id: int,
    comp_id: int,
    lot_no: str,
    op_no: int,
    sf_reject: int,
    prod_qty: int,
    user_id: int,
    on: date,
) -> None:
    """Apply Accept/Returned on the caller's open cursor (same txn as weigh post).

    Locks ``qa_details`` + ``production_details`` with ``FOR UPDATE``, then only
    mutates when ``QD_STATUS='P'`` (rowcount check) — same pattern as inward
    complete-QA. Must be called inside ``post_bin_card``'s locked transaction.
    """
    status = str(qa.get("qaStatus") or "P").upper()
    if status == "P":
        return

    cursor.execute(
        """
        SELECT QD_ID, QD_STATUS, QD_PDID
        FROM qa_details
        WHERE QD_ID = %s
        FOR UPDATE
        """,
        (int(qd_id),),
    )
    qd_row = cursor.fetchone()
    if not qd_row:
        raise ValueError("Production QA row not found")
    if str(qd_row.get("QD_STATUS") or "").upper() != "P":
        raise ValueError("Production QA could not be updated")
    if int(qd_row.get("QD_PDID") or 0) != int(pd_id):
        raise ValueError("Production QA does not match production entry")

    cursor.execute(
        """
        SELECT PD_Id
        FROM production_details
        WHERE PD_Id = %s
        FOR UPDATE
        """,
        (int(pd_id),),
    )
    if not cursor.fetchone():
        raise ValueError("Production entry not found")

    received = int(qa["qaReceivedQty"])
    qty_kg = float(qa["qaQtyKg"])
    remarks = str(qa.get("qaRemarks") or "")
    next_stage = int(qa.get("nextStage") or 0)
    uid = int(user_id or 0)
    now_ts = datetime.now()

    if status == "A":
        if next_stage <= 0:
            raise ValueError("Stage not found.")
        cursor.execute(
            """
            UPDATE production_details
            SET PD_NETQTY = PD_NETQTY + %s
            WHERE PD_Id = %s
            """,
            (received, int(pd_id)),
        )
        cursor.execute(
            """
            UPDATE qa_details
            SET QD_STATUS = 'A',
                QD_REWORK = 'C',
                QD_NEXTSTAGE = %s,
                QD_RECEIVEDQTY = %s,
                QD_QTYKG = %s,
                QD_REMARKS = %s,
                QD_LASTUPDATEDBY = %s,
                QD_DATE = %s
            WHERE QD_ID = %s
              AND QD_STATUS = 'P'
            """,
            (next_stage, received, qty_kg, remarks, uid, on, int(qd_id)),
        )
        if cursor.rowcount != 1:
            raise ValueError("Production QA could not be updated")

        fg_flag = "Y" if next_stage == FG_STAGE_ID else "N"
        cursor.execute(
            """
            INSERT INTO comp_transaction (
                CT_PLANTID, CT_COMPID, CT_MOVEMENT, CT_QTY,
                CT_OPSTAGE, CT_NEXTSTAGE, CT_FG, CT_SOURCE,
                CT_LOT_DC, CT_CDID, CT_PDID, CT_QAID, CT_SUPPID,
                CT_DATE, CT_LASTUPDATEDBY, CT_LASTUPDATED
            ) VALUES (
                %s, %s, 'I', %s,
                %s, %s, %s, %s,
                %s, 0, %s, %s, 0,
                %s, %s, %s
            )
            """,
            (
                plant_id,
                comp_id,
                received,
                int(op_no),
                next_stage,
                fg_flag,
                QD_SOURCE_PRODUCTION,
                lot_no,
                int(pd_id),
                int(qd_id),
                now_ts,
                uid,
                now_ts,
            ),
        )
        _increase_stage_stock(cursor, comp_id, plant_id, next_stage, received)
        _upsert_lot_stock_after_accept(
            cursor,
            plant_id=plant_id,
            comp_id=comp_id,
            lot_no=lot_no,
            received_qty=received,
            next_stage=next_stage,
            offered_qty=offered_qty,
            sf_reject=sf_reject,
        )
    else:
        cursor.execute(
            """
            UPDATE qa_details
            SET QD_STATUS = 'R',
                QD_REWORK = 'Y',
                QD_NEXTSTAGE = 0,
                QD_RECEIVEDQTY = %s,
                QD_QTYKG = %s,
                QD_REMARKS = %s,
                QD_LASTUPDATEDBY = %s,
                QD_DATE = %s
            WHERE QD_ID = %s
              AND QD_STATUS = 'P'
            """,
            (received, qty_kg, remarks, uid, on, int(qd_id)),
        )
        if cursor.rowcount != 1:
            raise ValueError("Production QA could not be updated")
        _ensure_lot_stock_on_return(
            cursor,
            plant_id=plant_id,
            comp_id=comp_id,
            lot_no=lot_no,
            prod_qty=prod_qty,
        )

    _update_production_details_qa_status(cursor, int(pd_id))
