"""Shop-floor tracking API (read-only).

One place to follow material through the floor:

    machine → bin card → lot → outward DC → inward receipt → QA QR → customer dispatch
    (bin tags open weighing or the lot page; a dispatch QR opens /sd/<id>)

Every route here is a GET. Nothing in this module writes to the database; it only
reads through helpers that already exist (bin cards, lot trail, DC report, return
receipt) plus a few SELECTs of its own for the links those helpers do not carry
(which bins a lot came from, QA remarks, search).

Access: signed in, with the shop-floor Track permission (``sf_track`` or any of the
weighing / outward / inward edit keys).
"""

from __future__ import annotations

import re
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from flask import Blueprint, current_app, g, jsonify, request

from .auth import api_login_required, shop_floor_perms
from .db import fetch_all, fetch_one

track_bp = Blueprint("track", __name__, url_prefix="/api/track")

_LOT_RE = re.compile(r"^LN/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_DC_RE = re.compile(r"^DC/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_INT_RE = re.compile(r"^INT/\d+/\d{2}-\d{2}/\d+$", re.IGNORECASE)
_SEARCH_LIMIT = 8


@track_bp.before_request
def _auth() -> Any:
    denied = api_login_required()
    if denied:
        return denied
    if not shop_floor_perms(g.current_user).get("track"):
        return jsonify({"error": "You don't have access to Shop-floor tracking."}), 403
    return None


# ── helpers ─────────────────────────────────────────────────────────


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _num(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _bin_paths(token: str, *, lot_no: str = "") -> Dict[str, str]:
    tok = quote(str(token or ""), safe="")
    lot = str(lot_no or "").strip()
    track = f"/lot/{lot}" if lot else f"/weighing?card={tok}"
    return {
        "track": track,
        "tag": f"/bin/{tok}/tag",
        "weigh": f"/weighing?card={tok}",
        "qr": f"/api/dpr/bin/{tok}/qr.png",
    }


def _machine_link(machine_id: Any, label: Any) -> Dict[str, Any]:
    """Machine name plus its Machine DPR page, when that machine has a QR."""
    from .models import fetch_dpr_machine_qr_row

    mid = str(machine_id or "").strip()
    out: Dict[str, Any] = {"id": mid, "label": str(label or mid), "path": ""}
    if not mid:
        return out
    try:
        row = fetch_dpr_machine_qr_row(mid)
    except Exception:
        row = None
    token = str((row or {}).get("qr_token") or "").strip()
    if token:
        out["path"] = f"/machine/{quote(token, safe='')}"
    return out


def _trail(lot_no: str, *, plant_id: Any = None, comp_id: Any = None) -> Dict[str, Any]:
    """Downstream of a lot: outward DCs, their receipts and QA QRs, stage stock.

    The trail itself is the existing ``lot_trail()``. Each DC line is then given the
    same received / open quantities and dispatch stage the DC report shows, so a lot
    page and a DC page never disagree.
    """
    from .lot_trail import lot_trail

    try:
        trail = lot_trail(
            lot_no,
            plant_id=_int(plant_id) or None,
            comp_id=_int(comp_id) or None,
        )
    except Exception:
        current_app.logger.exception("track: lot trail failed for %s", lot_no)
        return {"lotNo": lot_no, "events": [], "stages": []}
    events = trail.get("events") or []
    if not events:
        return trail
    try:
        from .dc_consumed import consumed_by_outward_ids

        consumed = consumed_by_outward_ids([_int(e.get("lineId")) for e in events])
        for e in events:
            got_qty, got_kg = consumed.get(_int(e.get("lineId")), (0, 0.0))
            e["receivedQty"] = _int(got_qty)
            e["receivedKg"] = round(float(got_kg or 0), 3)
            e["openQty"] = max(0, _int(e.get("qty")) - _int(got_qty))
    except Exception:
        current_app.logger.exception("track: received qty failed for %s", lot_no)
    try:
        from .outward_dc import _posted_dispatch_stage

        nos = sorted({str(e.get("reportNo") or "") for e in events if e.get("reportNo")})
        if nos:
            marks = ", ".join(["%s"] * len(nos))
            rows = fetch_all(
                f"""
                SELECT CM_REPORTNO AS report_no, CM_EWAYBILLSTATUS AS eway_status
                FROM comp_inwardmaster
                WHERE CM_MOVEMENT = 'O' AND CM_REPORTNO IN ({marks})
                """,
                tuple(nos),
            )
            stage_by_no = {
                str(r.get("report_no") or ""): _posted_dispatch_stage(r.get("eway_status"))
                for r in rows or []
            }
            for e in events:
                e.update(stage_by_no.get(str(e.get("reportNo") or ""), {}))
    except Exception:
        current_app.logger.exception("track: dispatch stage failed for %s", lot_no)
    return trail


def _origin_bins(lot_no: str) -> List[Dict[str, Any]]:
    """Posted bin cards that produced this lot (upstream of the lot)."""
    from .bin_cards import _CARD_SELECT, _card_row

    rows = fetch_all(
        _CARD_SELECT
        + """
        WHERE TRIM(b.lot_no) = %s AND b.status = 'posted'
        ORDER BY b.production_date ASC, b.id ASC
        """,
        (lot_no,),
    )
    out: List[Dict[str, Any]] = []
    for row in rows or []:
        card = _card_row(row)
        token = str(card.get("qrToken") or "")
        out.append(
            {
                "qrToken": token,
                "productionDate": card.get("productionDate"),
                "shiftCode": card.get("shiftCode"),
                "partNo": card.get("partNo"),
                "partName": card.get("partName"),
                "operatorLabel": card.get("operatorLabel"),
                "producedQty": card.get("producedQty"),
                "weightKg": card.get("weightKg"),
                "binsCount": card.get("binsCount"),
                "heatNo": card.get("heatNo"),
                "toolNo": card.get("toolNo"),
                "plantId": card.get("plantId"),
                "compId": card.get("compId"),
                "machine": _machine_link(card.get("machineId"), card.get("machineLabel")),
                "paths": _bin_paths(token, lot_no=lot_no) if token else {},
            }
        )
    return out


def _lot_part(lot_no: str) -> Optional[Dict[str, Any]]:
    """Part and plant for a lot, from stock movements or production records."""
    from .outward_dc import _component_for_lot

    try:
        info = _component_for_lot(lot_no)
    except ValueError:
        return None
    except Exception:
        current_app.logger.exception("track: part lookup failed for %s", lot_no)
        return None
    return {
        "partNo": str(info.get("partNo") or ""),
        "partName": str(info.get("partName") or ""),
        "compId": _int(info.get("compId")),
        "plantId": _int(info.get("plantId")),
    }


def _plain(value: Any) -> Any:
    """JSON-safe cell. Dates become YYYY-MM-DD, decimals become numbers."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return value


def _rows(sql: str, params: tuple) -> List[Dict[str, Any]]:
    rows = fetch_all(sql, params)
    out: List[Dict[str, Any]] = []
    for row in rows or []:
        out.append({str(k): _plain(v) for k, v in row.items()})
    return out


def _fold_stage(stage_id: Any) -> int:
    """ERP stores the same stage as id, id+100, id+200 or id+300."""
    try:
        sid = int(stage_id or 0)
    except (TypeError, ValueError):
        return 0
    if sid >= 300:
        return sid - 300
    if sid >= 200:
        return sid - 200
    if sid >= 100:
        return sid - 100
    return sid


def _pieces(value: float) -> Any:
    """Whole piece counts stay ints; anything else keeps 3 decimal places."""
    n = round(float(value or 0), 3)
    if n < 0:
        n = 0.0
    if abs(n - round(n)) < 1e-6:
        return int(round(n))
    return n


def _receipt_still_at_stage(
    movements: List[Dict[str, Any]],
    qd_id: int,
    stage_id: int,
) -> Optional[Dict[str, Any]]:
    """Follow one accepted QA QR at the stage QA sent it to, only as far as it is exact.

    Stock moves are stored on the lot, not on the QR: an out from a stage never
    says whose pieces it took. An out is still exactly this QR's when
      * nothing else was at the stage (all of it is this QR's), or
      * this QR had nothing left there (none of it is), or
      * the out emptied the stage (all of everyone's, this QR's included).
    The first out that takes part of a mixed stage ends the QR's own trail
    (``exact`` False): from there only the lot's moves from the stage are known,
    and they are returned as ``lotOuts`` without any share for this QR.

    Returns None when this QR has no inward onto the stage.
    """
    target = _fold_stage(stage_id)
    qa_id = _int(qd_id)
    if target <= 0 or qa_id <= 0:
        return None
    eps = 1e-6
    mine = 0.0
    other = 0.0
    booked = 0.0
    in_date = ""
    cleared = ""
    exact = True
    mixed_date = ""
    shared_with: List[int] = []
    other_qas: List[int] = []
    outs: List[Dict[str, Any]] = []
    lot_outs: List[Dict[str, Any]] = []

    def out_entry(row: Dict[str, Any], nos: float, qty: float, when: str) -> Dict[str, Any]:
        return {
            "lineId": _int(row.get("lineId")),
            "ctId": _int(row.get("id")),
            "date": when,
            "nos": _pieces(nos),
            # The whole out; this QR's part is nos (matches a dispatch by qty).
            "outNos": _pieces(qty),
        }

    for row in movements:
        if _fold_stage(row.get("nextStageId")) != target:
            continue
        mov = str(row.get("movement") or "").strip().upper()
        qty = float(row.get("qty") or 0)
        if qty <= 0:
            continue
        when = str(row.get("date") or "").strip()
        if mov == "I":
            tagged = _int(row.get("qaId"))
            if tagged == qa_id:
                booked += qty
                mine += qty
                in_date = in_date or when
                cleared = ""
            else:
                other += qty
                if tagged and tagged not in other_qas:
                    other_qas.append(tagged)
            continue
        if mov != "O":
            continue
        if not exact:
            lot_outs.append(out_entry(row, qty, qty, when))
            continue
        if mine <= eps:
            other = max(0.0, other - qty)
            continue
        total = mine + other
        if other <= eps or qty >= total - eps:
            take = min(mine, qty)
            mine -= take
            other = max(0.0, other - (qty - take))
            outs.append(out_entry(row, take, qty, when))
            if mine <= eps:
                cleared = when
            continue
        # Part of a mixed stage left: whose pieces is not recorded.
        exact = False
        mixed_date = when
        shared_with = list(other_qas)
        lot_outs.append(out_entry(row, qty, qty, when))
    if booked <= 0:
        return None
    result: Dict[str, Any] = {
        "traced": True,
        "exact": exact,
        "bookedNos": _pieces(booked),
        "inDate": in_date,
        "outs": outs,
        "movedNos": _pieces(sum(float(o["nos"]) for o in outs)),
    }
    if exact:
        result["stillNos"] = _pieces(mine)
        result["clearedDate"] = cleared if mine <= eps else ""
    else:
        result["stillNos"] = None
        result["mixedDate"] = mixed_date
        result["sharedWith"] = shared_with
        result["lotOuts"] = lot_outs
        # What the whole lot has at the stage now (exact, not this QR's).
        stage_now = 0.0
        for row in movements:
            if _fold_stage(row.get("nextStageId")) != target:
                continue
            mov = str(row.get("movement") or "").strip().upper()
            q = float(row.get("qty") or 0)
            stage_now += q if mov == "I" else -q if mov == "O" else 0.0
        result["lotAtStageNos"] = _pieces(max(0.0, stage_now))
    return result


def _next_dcs(lot_no: str, outs: List[Dict[str, Any]], receipt: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Give each out of a QR's pieces its outward DC and the QA QRs that came back.

    An out with no DC line (lineId 0) moved within the plant and is kept as is.
    A DC's receipts are the whole DC line, which may carry other QRs' pieces too.
    """
    if not any(_int(o.get("lineId")) for o in outs):
        return outs
    trail = _trail(
        lot_no,
        plant_id=receipt.get("plantId"),
        comp_id=receipt.get("compId"),
    )
    by_line = {_int(e.get("lineId")): e for e in trail.get("events") or [] if _int(e.get("lineId"))}
    out: List[Dict[str, Any]] = []
    for o in outs:
        line = by_line.get(_int(o.get("lineId")))
        if not line:
            out.append(o)
            continue
        report_no = str(line.get("reportNo") or "").strip()
        out.append(
            {
                **o,
                "reportNo": report_no,
                "path": line.get("path") or (f"/dc/{report_no}" if report_no else ""),
                "supplierName": str(line.get("supplierName") or "").strip(),
                "process": str(line.get("process") or "").strip(),
                "dcNos": _int(line.get("qty")),
                "openNos": _int(line.get("openQty")) if "openQty" in line else None,
                "returns": [
                    {
                        "qdId": _int(r.get("qdId")),
                        "date": str(r.get("date") or "").strip(),
                        "nos": _int(r.get("qty")),
                        "qaStatus": str(r.get("qaStatus") or "").strip().upper(),
                        "path": f"/return/{_int(r.get('qdId'))}",
                    }
                    for r in line.get("receipts") or []
                    if _int(r.get("qdId"))
                ],
            }
        )
    return out


def _dispatch_outs(lot_no: str, outs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Name the customer invoice for outs that were dispatches.

    Matched the way ERP's own invoice cancel does (DispatchDaoImpl.cancelInvoiceDetails):
    same lot, same day, and the out's quantity equal to the dispatched lot quantity.
    Each dispatch row is used once.
    """
    if not any(not _int(o.get("lineId")) for o in outs):
        return outs
    left = list(_customer_dispatches(lot_no))
    result: List[Dict[str, Any]] = []
    for o in outs:
        if _int(o.get("lineId")):
            result.append(o)
            continue
        hit = next(
            (
                d
                for d in left
                if d.get("date") == o.get("date") and abs(float(d.get("nos") or 0) - float(o.get("outNos") or 0)) < 1e-6
            ),
            None,
        )
        if not hit:
            result.append(o)
            continue
        left.remove(hit)
        result.append(
            {
                **o,
                "kind": "dispatch",
                "sdId": _int(hit.get("dispatchId")),
                "path": hit.get("path") or f"/sd/{_int(hit.get('dispatchId'))}",
                "invoiceNo": hit.get("invoiceNo") or "",
                "customerName": hit.get("customerName") or "",
                "pdirNo": hit.get("pdirNo") or "",
            }
        )
    return result


def _lot_first_fg(movements: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """When the lot first went into finished goods, and the total it has put there.

    This is the whole lot, not one QR: the ledger does not say which QR's
    pieces became finished goods.
    """
    fg_ids = set()
    try:
        ids = {_fold_stage(r.get("nextStageId")) for r in movements}
        fg_ids = {sid for sid, name in _stage_names(list(ids)).items() if name.strip().upper() == "FG"}
    except Exception:
        current_app.logger.exception("track qa: FG stage lookup failed")
        return None
    if not fg_ids:
        return None
    first = ""
    total = 0.0
    for row in movements:
        if str(row.get("movement") or "").strip().upper() != "I":
            continue
        if _fold_stage(row.get("nextStageId")) not in fg_ids:
            continue
        qty = float(row.get("qty") or 0)
        if qty <= 0:
            continue
        first = first or str(row.get("date") or "").strip()
        total += qty
    if total <= 0:
        return None
    return {"date": first, "nos": _pieces(total)}


def _stage_names(ids: List[int]) -> Dict[int, str]:
    clean = sorted({int(i) for i in ids if int(i) > 0})
    if not clean:
        return {}
    marks = ", ".join(["%s"] * len(clean))
    rows = fetch_all(
        f"""
        SELECT OS_ID AS id, TRIM(OS_Name) AS name
        FROM comp_opstages
        WHERE OS_ID IN ({marks})
        """,
        tuple(clean),
    )
    return {int(r["id"]): str(r.get("name") or "").strip() for r in rows or [] if r.get("id")}


def _query(label: str, sql: str, params: tuple) -> List[Dict[str, Any]]:
    try:
        return _rows(sql, params)
    except Exception:
        current_app.logger.exception("track lot dump (%s) failed", label)
        return []


def _weighed_nos(row: Dict[str, Any]) -> float:
    """Good pieces only: ERP PD_PRODQTY is gross (weighed + SF reject + setup wastage).

    DC outward and production QA use weighed qty; reject/wastage never leave as stock.
    """
    gross = float(row.get("producedNos") or 0)
    reject = float(row.get("sfRejectNos") or 0)
    waste = float(row.get("wastageNos") or 0)
    return max(0.0, gross - reject - waste)


def _lot_balance(lot_no: str, *, produced_nos: float, produced_kg: float) -> Dict[str, Any]:
    """Where the lot's quantity is sitting now.

    "Just produced" is a production entry whose production QA is still pending:
    that quantity is in the plant and has not been booked onto a process stage.
    Every other in-plant phase is the net stock ledger (in minus out) at a stage,
    including finished goods. Material at a supplier is not in the plant.
    """
    production = _query(
        "production",
        """
        SELECT
            PD_ID AS id,
            DATE_FORMAT(PD_DATE, '%%Y-%%m-%%d') AS date,
            PD_PRODQTY AS producedNos,
            PD_QTYKG AS producedKg,
            PD_NETQTY AS netQty,
            TRIM(COALESCE(PD_QASTATUS, '')) AS qaStatus,
            TRIM(COALESCE(PD_SHIFT, '')) AS shift,
            TRIM(COALESCE(PD_HEATNO, '')) AS heatNo,
            PD_SFREJECT AS sfRejectNos,
            PD_SWQTY AS wastageNos,
            PD_SCRAPQTY AS scrapKg,
            PD_OPERATION AS operation,
            PD_MCID AS machineId,
            PD_OPID AS operatorId,
            PD_PLANTID AS plantId,
            TRIM(COALESCE(PD_BatchNO, '')) AS batchNo,
            PD_TOOLID AS toolId,
            PD_RMID AS rmId,
            PD_PSID AS scheduleId,
            TRIM(COALESCE(PD_OT_FLAG, '')) AS otFlag,
            PD_PARENTPDID AS parentId
        FROM production_details
        WHERE TRIM(PD_LotNo) = %s
        ORDER BY PD_ID
        """,
        (lot_no,),
    )
    production_qa = _query(
        "production qa",
        """
        SELECT
            q.QD_ID AS id,
            q.QD_PDID AS productionId,
            TRIM(COALESCE(q.QD_STATUS, '')) AS status,
            q.QD_SOURCE AS source,
            q.QD_OFFEREDQTY AS offeredNos,
            q.QD_RECEIVEDQTY AS receivedNos,
            q.QD_QTYKG AS kg,
            q.QD_NEXTSTAGE AS nextStageId,
            DATE_FORMAT(q.QD_DATE, '%%Y-%%m-%%d') AS date,
            TRIM(COALESCE(q.QD_REMARKS, '')) AS remarks,
            TRIM(COALESCE(q.QD_REWORK, '')) AS rework,
            TRIM(COALESCE(os.OS_Name, '')) AS nextStageName
        FROM qa_details q
        INNER JOIN production_details pd ON pd.PD_ID = q.QD_PDID
        LEFT JOIN comp_opstages os ON os.OS_Id = q.QD_NEXTSTAGE
        WHERE TRIM(pd.PD_LotNo) = %s
          AND q.QD_SOURCE = 1
        ORDER BY q.QD_ID
        """,
        (lot_no,),
    )
    movements = _query(
        "movements",
        """
        SELECT
            CT_ID AS id,
            DATE_FORMAT(CT_DATE, '%%Y-%%m-%%d') AS date,
            TRIM(COALESCE(CT_MOVEMENT, '')) AS movement,
            CT_QTY AS qty,
            CT_OPSTAGE AS fromStageId,
            CT_NEXTSTAGE AS nextStageId,
            TRIM(COALESCE(CT_FG, '')) AS finishedGoods,
            CT_SOURCE AS source,
            CT_CDID AS lineId,
            CT_PDID AS productionId,
            CT_QAID AS qaId,
            CT_SUPPID AS supplierId,
            CT_PLANTID AS plantId,
            CT_COMPID AS compId
        FROM comp_transaction
        WHERE TRIM(CT_LOT_DC) = %s
        ORDER BY CT_DATE, CT_ID
        """,
        (lot_no,),
    )
    documents = _query(
        "documents",
        """
        SELECT
            i.CD_ID AS lineId,
            TRIM(im.CM_REPORTNO) AS reportNo,
            TRIM(im.CM_MOVEMENT) AS movement,
            DATE_FORMAT(im.CM_DATE, '%%Y-%%m-%%d') AS date,
            i.CD_QTY AS nos,
            i.CD_KGQTY AS kg,
            i.CD_OPSTAGE AS stageId,
            i.CD_OutwardId AS outwardLineId,
            TRIM(COALESCE(i.CD_SOURCE, '')) AS source,
            TRIM(COALESCE(i.CD_REMARKS, '')) AS remarks,
            TRIM(COALESCE(s.SS_Name, '')) AS supplierName,
            TRIM(COALESCE(os.OS_Name, '')) AS stageName,
            im.CM_ID AS documentId,
            i.CD_COMPID AS compId,
            im.CM_PLANT AS plantId
        FROM comp_inwarddetails i
        INNER JOIN comp_inwardmaster im ON im.CM_ID = i.CD_CMID
        LEFT JOIN supplier s ON s.SS_Id = im.CM_SUPPLIERID
        LEFT JOIN comp_opstages os ON os.OS_Id = i.CD_OPSTAGE
        WHERE TRIM(i.CD_LOTNO) = %s
          AND i.CD_SOURCE = 'C'
        ORDER BY im.CM_DATE, im.CM_ID, i.CD_ID
        """,
        (lot_no,),
    )
    document_qa = _query(
        "document qa",
        """
        SELECT DISTINCT
            q.QD_ID AS id,
            q.QD_CMID AS documentId,
            TRIM(im.CM_REPORTNO) AS reportNo,
            TRIM(im.CM_MOVEMENT) AS movement,
            TRIM(COALESCE(q.QD_STATUS, '')) AS status,
            q.QD_SOURCE AS source,
            q.QD_OFFEREDQTY AS offeredNos,
            q.QD_RECEIVEDQTY AS receivedNos,
            q.QD_QTYKG AS kg,
            q.QD_NEXTSTAGE AS nextStageId,
            DATE_FORMAT(q.QD_DATE, '%%Y-%%m-%%d') AS date,
            TRIM(COALESCE(q.QD_REMARKS, '')) AS remarks,
            TRIM(COALESCE(q.QD_REWORK, '')) AS rework,
            TRIM(COALESCE(os.OS_Name, '')) AS nextStageName
        FROM qa_details q
        INNER JOIN comp_inwardmaster im ON im.CM_ID = q.QD_CMID
        INNER JOIN comp_inwarddetails i ON i.CD_CMID = im.CM_ID
        LEFT JOIN comp_opstages os ON os.OS_Id = q.QD_NEXTSTAGE
        WHERE TRIM(i.CD_LOTNO) = %s
          AND i.CD_SOURCE = 'C'
          AND q.QD_SOURCE = 3
        ORDER BY q.QD_ID
        """,
        (lot_no,),
    )
    rejects = _query(
        "rejects",
        """
        SELECT
            CR_ID AS id,
            DATE_FORMAT(CR_DATE, '%%Y-%%m-%%d') AS date,
            CR_QTY AS nos,
            CR_QTYKG AS kg,
            TRIM(COALESCE(CR_STATUS, '')) AS status,
            TRIM(COALESCE(CR_SOURCE, '')) AS source,
            CR_OPSTAGE AS stageId,
            CR_NEXTSTAGE AS nextStageId,
            CR_PDID AS productionId,
            CR_QAID AS qaId,
            CR_CMID AS documentId,
            CR_PLANT AS plantId,
            CR_COMPID AS compId
        FROM comp_rejectdetails
        WHERE TRIM(CR_LOTNO) = %s
        ORDER BY CR_ID
        """,
        (lot_no,),
    )
    scrap = _query(
        "scrap",
        """
        SELECT
            SD_ID AS id,
            DATE_FORMAT(SD_DATE, '%%Y-%%m-%%d') AS date,
            SD_QTY AS nos,
            SD_QTYKG AS kg,
            TRIM(COALESCE(SD_MOVEMENT, '')) AS movement,
            TRIM(COALESCE(SD_SOURCE, '')) AS source,
            SD_OPSTAGE AS stageId,
            SD_MTID AS materialTypeId,
            SD_REFNO AS refNo,
            SD_PLANTID AS plantId,
            SD_COMPID AS compId,
            SD_SUPPLIER AS supplierId
        FROM comp_scrapdetails
        WHERE TRIM(SD_LOTNO) = %s
        ORDER BY SD_ID
        """,
        (lot_no,),
    )
    pd_ids = [int(r["id"]) for r in production if r.get("id")]
    reasons: List[Dict[str, Any]] = []
    if pd_ids:
        marks = ", ".join(["%s"] * len(pd_ids))
        reasons = _query(
            "rejection reasons",
            f"""
            SELECT
                Rej_PD_ID AS productionId,
                Rejres_Qty AS nos,
                Rejtype_ID AS rejectionTypeId
            FROM rejection_reason_details
            WHERE Rej_PD_ID IN ({marks})
            ORDER BY Rej_PD_ID, Rejtype_ID
            """,
            tuple(pd_ids),
        )
    bins = _query(
        "bins",
        """
        SELECT
            b.id AS id,
            DATE_FORMAT(b.production_date, '%%Y-%%m-%%d') AS date,
            TRIM(COALESCE(b.shift_code, '')) AS shift,
            TRIM(COALESCE(b.part_no, '')) AS partNo,
            b.produced_qty AS producedNos,
            b.weight_kg AS producedKg,
            b.bins_count AS bins,
            TRIM(COALESCE(b.heat_no, '')) AS heatNo,
            TRIM(COALESCE(ct.CT_TOOLNO, '')) AS toolNo,
            b.sf_reject_nos AS sfRejectNos,
            b.sf_reject_kg AS sfRejectKg,
            b.wastage_nos AS wastageNos,
            b.wastage_kg AS wastageKg,
            b.scrap_qty AS scrapKg,
            TRIM(COALESCE(b.status, '')) AS status,
            b.pd_id AS productionId,
            b.machine_id AS machineId,
            TRIM(COALESCE(m.MCM_Name, '')) AS machineName,
            TRIM(COALESCE(o.OP_NAME, '')) AS operatorName,
            b.op_id AS operatorId,
            m.MCM_PLANTID AS plantId,
            b.comp_id AS compId,
            TRIM(COALESCE(b.ot_flag, '')) AS otFlag,
            b.posted_at AS postedAt
        FROM dpr_bin_cards b
        LEFT JOIN operators o ON o.OP_ID = b.op_id
        LEFT JOIN machinemaster m ON m.MCM_Id = b.machine_id
        LEFT JOIN components_tool ct ON ct.CT_ID = b.tool_id
        WHERE TRIM(b.lot_no) = %s
        ORDER BY b.production_date, b.id
        """,
        (lot_no,),
    )
    welding_lots = _query(
        "welding lots",
        """
        SELECT
            lot_id AS id,
            TRIM(COALESCE(part_number, '')) AS partNo,
            TRIM(COALESCE(new_lot_no, '')) AS lotNo,
            bom_id AS bomId,
            TRIM(COALESCE(product_name, '')) AS productName,
            DATE_FORMAT(work_date, '%%Y-%%m-%%d') AS date,
            total_inwarded AS inwardedNos,
            total_qa AS qaNos,
            total_okayed AS okayedNos,
            scrap AS scrapNos,
            plant_id AS plantId
        FROM laser_welding_lot
        WHERE TRIM(new_lot_no) = %s
        ORDER BY lot_id
        LIMIT 50
        """,
        (lot_no,),
    )
    welding_lines = _query(
        "welding lines",
        """
        SELECT
            ln.line_id AS id,
            ln.lot_id AS weldingLotId,
            TRIM(COALESCE(l.new_lot_no, '')) AS weldingLotNo,
            ln.child_lot_id AS childLotId,
            TRIM(COALESCE(ln.part_number, '')) AS partNo,
            TRIM(COALESCE(ln.line_type, '')) AS lineType,
            TRIM(COALESCE(ln.source_lot_no, '')) AS sourceLotNo,
            DATE_FORMAT(ln.production_date, '%%Y-%%m-%%d') AS date,
            ln.inspected_qty AS inspectedNos,
            ln.qa_qty AS qaNos,
            ln.scrap_qty AS scrapNos,
            ln.rework_qty AS reworkNos,
            ln.machine_id AS machineId,
            ln.cd_line_id AS lineId,
            TRIM(COALESCE(ln.scrap_remark, '')) AS scrapRemark,
            TRIM(COALESCE(ln.qa_remark, '')) AS qaRemark,
            TRIM(COALESCE(ln.rework_remark, '')) AS reworkRemark
        FROM laser_welding_line ln
        LEFT JOIN laser_welding_lot l ON l.lot_id = ln.lot_id
        WHERE TRIM(ln.source_lot_no) = %s
        ORDER BY ln.line_id
        LIMIT 200
        """,
        (lot_no,),
    )

    qa_by_pd: Dict[int, Dict[str, Any]] = {}
    for row in production_qa:
        qa_by_pd.setdefault(int(row.get("productionId") or 0), row)

    just_nos = 0.0
    just_kg = 0.0
    if production:
        for row in production:
            qa = qa_by_pd.get(int(row.get("id") or 0))
            status = str((qa or row).get("status" if qa else "qaStatus") or "").strip().upper()
            if status not in ("", "P"):
                continue
            # Offered / weighed only — never SF reject or setup wastage.
            if qa and qa.get("offeredNos") is not None:
                offered = float(qa.get("offeredNos") or 0)
            else:
                offered = _weighed_nos(row)
            just_nos += offered
            just_kg += float(row.get("producedKg") or 0)
    else:
        sent = sum(float(d.get("nos") or 0) for d in documents if str(d.get("movement") or "").upper() == "O")
        if sent <= 0 and produced_nos > 0:
            just_nos = produced_nos
            just_kg = produced_kg

    stage_ids = []
    for row in movements:
        stage_ids.append(_fold_stage(row.get("fromStageId")))
        stage_ids.append(_fold_stage(row.get("nextStageId")))
        stage_ids.append(int(row.get("fromStageId") or 0))
        stage_ids.append(int(row.get("nextStageId") or 0))
    names = {}
    try:
        names = _stage_names(stage_ids)
    except Exception:
        current_app.logger.exception("track lot dump (stage names) failed")

    def stage_label(raw: Any) -> str:
        folded = _fold_stage(raw)
        if folded <= 0:
            return ""
        return names.get(folded) or f"Stage {folded}"

    for row in movements:
        row["fromStage"] = stage_label(row.get("fromStageId"))
        row["nextStage"] = stage_label(row.get("nextStageId"))

    nets: Dict[int, float] = {}
    for row in movements:
        folded = _fold_stage(row.get("nextStageId"))
        if folded <= 0:
            continue
        sign = 1.0 if str(row.get("movement") or "").upper() == "I" else -1.0 if str(row.get("movement") or "").upper() == "O" else 0.0
        nets[folded] = nets.get(folded, 0.0) + sign * float(row.get("qty") or 0)

    phases: List[Dict[str, Any]] = []
    if just_nos > 0:
        phases.append(
            {
                "key": "produced",
                "name": "Just produced",
                "nos": just_nos,
                "kg": round(just_kg, 3),
                "note": (
                    "Production entry is posted. This quantity is still on that entry."
                    if production
                    else "Counted from the bin card. No production entry was found for this lot."
                ),
            }
        )
    for sid in sorted(nets):
        qty = nets[sid]
        if qty <= 0:
            continue
        phases.append(
            {
                "key": "stage",
                "stageId": sid,
                "name": names.get(sid) or f"Stage {sid}",
                "nos": qty,
                "kg": None,
                "note": "",
            }
        )

    # Produced header stays gross (weighed + SF reject + setup wastage).
    # Available / DC / production QA use weighed good pieces only (see _lot_stock).
    posted_bins = [b for b in bins if str(b.get("status") or "").lower() == "posted"]
    if production:
        # ERP PD_PRODQTY is gross; subtract SF reject + setup wastage for weighed.
        gross_nos = sum(float(r.get("producedNos") or 0) for r in production)
        weighed_nos = sum(_weighed_nos(r) for r in production)
    elif posted_bins:
        # Bin produced_qty is already weighed; gross adds reject + wastage.
        weighed_nos = sum(float(b.get("producedNos") or 0) for b in posted_bins)
        gross_nos = sum(
            float(b.get("producedNos") or 0)
            + float(b.get("sfRejectNos") or 0)
            + float(b.get("wastageNos") or 0)
            for b in posted_bins
        )
    else:
        gross_nos = produced_nos
        weighed_nos = produced_nos
    header_kg = sum(float(r.get("producedKg") or 0) for r in production) if production else produced_kg
    in_house = sum(float(p.get("nos") or 0) for p in phases)
    made_on = ""
    for row in bins:
        made_on = str(row.get("date") or "").strip()
        if made_on:
            break
    if not made_on:
        for row in production:
            made_on = str(row.get("date") or "").strip()
            if made_on:
                break

    return {
        "producedNos": gross_nos,
        "producedKg": round(header_kg, 3),
        "grossNos": gross_nos,
        "weighedNos": weighed_nos,
        "madeOn": made_on,
        "inHouseNos": in_house,
        "phases": phases,
        "records": {
            "bins": bins,
            "production": production,
            "productionQa": production_qa,
            "movements": movements,
            "documents": documents,
            "documentQa": document_qa,
            "rejects": rejects,
            "scrap": scrap,
            "rejectionReasons": reasons,
            "weldingLots": welding_lots,
            "weldingLines": welding_lines,
        },
    }


def _qa_open(status: Any) -> bool:
    s = str(status or "").strip().upper()
    return s not in ("A", "R")


def _customer_dispatches(lot_no: str) -> List[Dict[str, Any]]:
    """Customer/FG dispatch lines for this lot — same source as ERP Lot Details.

    ERP ``LotReportDaoImpl.getLotDispatchList`` uses ``SD_Status IN (6, 7)``
    (6 = PDIR done, 7 = dispatched) and joins ``pdir_master`` for the PDIR no.
    """
    rows = _query(
        "customer dispatch",
        """
        SELECT
            scd.SD_ID AS dispatchId,
            DATE_FORMAT(scd.SD_DISPATCHDATE, '%%Y-%%m-%%d') AS date,
            TRIM(COALESCE(scd.SD_INVOICE, '')) AS invoiceNo,
            TRIM(COALESCE(cu.CU_Name, '')) AS customerName,
            TRIM(COALESCE(pm.PM_ReportNo, '')) AS pdirNo,
            dl.DL_QTY AS nos
        FROM scheduled_dispatchedlot dl
        INNER JOIN scheduled_customerdispatch scd ON scd.SD_ID = dl.DL_SDID
        INNER JOIN pdir_master pm ON pm.PM_SDId = scd.SD_ID
        INNER JOIN scheduled_customer sc ON sc.CS_Id = scd.SD_CSID
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        WHERE TRIM(dl.DL_LotNo) = %s
          AND scd.SD_Status IN (6, 7)
        ORDER BY scd.SD_DISPATCHDATE ASC, scd.SD_ID ASC, pm.PM_Id ASC
        """,
        (lot_no,),
    )
    out: List[Dict[str, Any]] = []
    for row in rows or []:
        nos = _int(row.get("nos"))
        if nos <= 0:
            continue
        out.append(
            {
                "dispatchId": _int(row.get("dispatchId")),
                "path": f"/sd/{_int(row.get('dispatchId'))}",
                "date": str(row.get("date") or "").strip(),
                "invoiceNo": str(row.get("invoiceNo") or "").strip(),
                "customerName": str(row.get("customerName") or "").strip(),
                "pdirNo": str(row.get("pdirNo") or "").strip(),
                "nos": nos,
            }
        )
    return out


def _lot_stock(
    balance: Dict[str, Any],
    trail: Dict[str, Any],
    *,
    dispatches: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Birds-eye stock: produced, at supplier (by supplier + DC), in house (QA + stages)."""
    events = trail.get("events") or []
    dispatch_rows = list(dispatches or [])
    by_supplier: Dict[str, Dict[str, Any]] = {}
    at_supplier = 0
    sent_total = 0
    inwarded_total = 0
    needs_qa_nos = 0
    needs_qa_count = 0
    for e in events:
        open_nos = max(0, _int(e.get("openQty")))
        sent_nos = _int(e.get("qty"))
        got_nos = _int(e.get("receivedQty"))
        if "receivedQty" not in e:
            got_nos = sum(_int(r.get("qty")) for r in (e.get("receipts") or []))
            open_nos = max(0, sent_nos - got_nos)
        sent_total += sent_nos
        inwarded_total += got_nos
        at_supplier += open_nos
        name = str(e.get("supplierName") or "").strip() or "Supplier"
        group = by_supplier.get(name)
        if not group:
            group = {"name": name, "openNos": 0, "dcs": []}
            by_supplier[name] = group
        group["openNos"] += open_nos
        report_no = str(e.get("reportNo") or "").strip()
        path = str(e.get("path") or "")
        if report_no and not path:
            path = f"/dc/{report_no}"
        # One row per DC report when the same DC has several lines for this lot.
        hit = next((d for d in group["dcs"] if d.get("reportNo") == report_no), None)
        if hit:
            hit["sentNos"] = _int(hit.get("sentNos")) + sent_nos
            hit["receivedNos"] = _int(hit.get("receivedNos")) + got_nos
            hit["openNos"] = _int(hit.get("openNos")) + open_nos
        else:
            group["dcs"].append(
                {
                    "reportNo": report_no,
                    "path": path,
                    "sentNos": sent_nos,
                    "receivedNos": got_nos,
                    "openNos": open_nos,
                    "process": str(e.get("process") or "").strip(),
                }
            )
        for r in e.get("receipts") or []:
            if not _int(r.get("qdId")):
                continue
            if not _qa_open(r.get("qaStatus")):
                continue
            needs_qa_nos += _int(r.get("qty"))
            needs_qa_count += 1

    suppliers = sorted(by_supplier.values(), key=lambda s: (-_int(s.get("openNos")), str(s.get("name") or "")))
    for group in suppliers:
        group["dcs"] = sorted(
            group["dcs"],
            key=lambda d: (-_int(d.get("openNos")), str(d.get("reportNo") or "")),
        )

    in_house_rows: List[Dict[str, Any]] = []
    for phase in balance.get("phases") or []:
        in_house_rows.append(
            {
                "key": str(phase.get("key") or "stage"),
                "name": str(phase.get("name") or "Stage"),
                "nos": float(phase.get("nos") or 0),
                "kg": phase.get("kg"),
                "note": str(phase.get("note") or ""),
                "stageId": phase.get("stageId"),
                "href": "",
            }
        )
    if needs_qa_nos > 0:
        # Sit after "Just produced", before process stages.
        insert_at = 0
        while insert_at < len(in_house_rows) and in_house_rows[insert_at].get("key") == "produced":
            insert_at += 1
        in_house_rows.insert(
            insert_at,
            {
                "key": "needsQa",
                "name": "Needs QA",
                "nos": float(needs_qa_nos),
                "kg": None,
                "note": (
                    f"{needs_qa_count} return QR waiting for QA"
                    if needs_qa_count == 1
                    else f"{needs_qa_count} return QRs waiting for QA"
                ),
                "stageId": None,
                "href": "",
            },
        )

    in_house_nos = sum(float(r.get("nos") or 0) for r in in_house_rows)
    dispatched_nos = sum(_int(r.get("nos")) for r in dispatch_rows)
    # Produced = gross. Available = weighed good pieces not yet sent
    # (SF rejection + setup wastage are not stock for DC outward or production QA).
    produced = float(balance.get("producedNos") or 0)
    weighed = float(balance.get("weighedNos") if balance.get("weighedNos") is not None else produced)
    available_nos = max(0.0, weighed - float(sent_total))
    production_qa_pending = any(str(r.get("key") or "") == "produced" for r in in_house_rows)
    return {
        "producedNos": produced,
        "producedKg": balance.get("producedKg") or 0,
        "grossNos": float(balance.get("grossNos") or produced),
        "weighedNos": weighed,
        "madeOn": balance.get("madeOn") or "",
        "availableNos": available_nos,
        "sentNos": sent_total,
        "inwardedNos": inwarded_total,
        "productionQaPending": production_qa_pending,
        "atSupplierNos": at_supplier,
        "inHouseNos": in_house_nos,
        "dispatchedNos": dispatched_nos,
        "dispatches": dispatch_rows,
        "suppliers": suppliers,
        "inHouse": in_house_rows,
    }


# ── routes ──────────────────────────────────────────────────────────


@track_bp.get("/lot/<path:lot_no>")
def track_lot(lot_no: str) -> Any:
    """A lot: the bins it came from (upstream) and every DC, receipt and QA QR after it."""
    lot = str(lot_no or "").strip().strip("/")
    if not lot:
        return jsonify({"error": "Lot number is required"}), 400
    try:
        origin = _origin_bins(lot)
        part = _lot_part(lot)
        if not part and origin:
            first = origin[0]
            part = {
                "partNo": str(first.get("partNo") or ""),
                "partName": str(first.get("partName") or ""),
                "compId": _int(first.get("compId")),
                "plantId": _int(first.get("plantId")),
            }
        trail = _trail(
            lot,
            plant_id=(part or {}).get("plantId"),
            comp_id=(part or {}).get("compId"),
        )
        produced_nos = sum(float(b.get("producedQty") or 0) for b in origin)
        produced_kg = round(sum(float(b.get("weightKg") or 0) for b in origin), 3)
        balance = _lot_balance(lot, produced_nos=produced_nos, produced_kg=produced_kg)
        stock = _lot_stock(balance, trail, dispatches=_customer_dispatches(lot))
        if not origin and not part and not trail.get("events") and not balance["records"]["production"] and not balance["records"]["documents"]:
            return jsonify({"error": f"Lot {lot} not found"}), 404
        return jsonify(
            {
                "kind": "lot",
                "lotNo": lot,
                "part": part,
                "origin": origin,
                "producedQty": stock["producedNos"],
                "weightKg": stock["producedKg"],
                "inHouseNos": stock["inHouseNos"],
                "phases": balance["phases"],
                "stock": stock,
                "records": balance["records"],
                "trail": trail,
                "paths": {"track": f"/lot/{lot}"},
            }
        )
    except Exception:
        current_app.logger.exception("track lot failed for %s", lot)
        return jsonify({"error": "Could not load this lot"}), 500


@track_bp.get("/qa/<int:qd_id>")
def track_qa(qd_id: int) -> Any:
    """A QA QR (one inward receipt): the DC and lot it came from, and the QA outcome."""
    from .inward_dc import get_return_receipt

    try:
        receipt = get_return_receipt(qd_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("track qa failed")
        return jsonify({"error": "Could not load this QA QR"}), 500
    extra: Dict[str, Any] = {}
    try:
        extra = (
            fetch_one(
                """
                SELECT
                    TRIM(COALESCE(q.QD_REMARKS, '')) AS qa_remarks,
                    DATE_FORMAT(q.QD_DATE, '%%d-%%m-%%Y') AS qa_date,
                    TRIM(COALESCE(ns.OS_Name, '')) AS next_stage_name
                FROM qa_details q
                LEFT JOIN comp_opstages ns ON ns.OS_Id = q.QD_NEXTSTAGE
                WHERE q.QD_ID = %s
                LIMIT 1
                """,
                (int(qd_id),),
            )
            or {}
        )
    except Exception:
        current_app.logger.exception("track qa extras failed")
    report_no = str(receipt.get("reportNo") or "").strip()
    lot_no = str(receipt.get("lotNo") or "").strip()
    stage_name = str(extra.get("next_stage_name") or receipt.get("nextStageName") or "").strip()
    stage_stock = None
    lot_fg = None
    # Accepted stock is live only while it is still at the stage QA named.
    # Later outs on the lot consume the oldest QR at that stage first.
    if str(receipt.get("qaStatus") or "").strip().upper() == "A" and lot_no:
        movements = _query(
            "qa stage stock",
            """
            SELECT
                CT_ID AS id,
                DATE_FORMAT(CT_DATE, '%%Y-%%m-%%d') AS date,
                TRIM(COALESCE(CT_MOVEMENT, '')) AS movement,
                CT_QTY AS qty,
                CT_NEXTSTAGE AS nextStageId,
                CT_QAID AS qaId,
                CT_CDID AS lineId
            FROM comp_transaction
            WHERE TRIM(CT_LOT_DC) = %s
            ORDER BY CT_DATE, CT_ID
            """,
            (lot_no,),
        )
        allocated = _receipt_still_at_stage(movements, int(qd_id), _int(receipt.get("nextStage")))
        if allocated:
            stage_stock = {
                **allocated,
                "outs": _dispatch_outs(lot_no, _next_dcs(lot_no, allocated.get("outs") or [], receipt)),
                "lotOuts": _dispatch_outs(lot_no, _next_dcs(lot_no, allocated.get("lotOuts") or [], receipt)),
                "stageId": _fold_stage(receipt.get("nextStage")),
                "stageName": stage_name,
            }
        lot_fg = _lot_first_fg(movements)
    laser_welding = None
    try:
        from .lw_floor import tag_track

        tag_qty = _int(receipt.get("receivedQty")) or _int(receipt.get("qty"))
        laser_welding = tag_track(int(qd_id), tag_qty)
    except Exception:
        current_app.logger.exception("track qa laser welding failed")
    return jsonify(
        {
            "kind": "qa",
            "receipt": receipt,
            "qaRemarks": str(extra.get("qa_remarks") or ""),
            "qaDate": str(extra.get("qa_date") or ""),
            "nextStageName": stage_name,
            "stageStock": stage_stock,
            "lotFg": lot_fg,
            "laserWelding": laser_welding,
            "paths": {
                "track": f"/return/{int(qd_id)}",
                "print": f"/return/{int(qd_id)}/print",
                "qr": f"/api/inward/return/{int(qd_id)}/qr.png",
                "dc": f"/dc/{report_no}" if report_no else "",
                "lot": f"/lot/{lot_no}" if lot_no else "",
                "inward": f"/inward?posted={quote(report_no, safe='')}" if report_no else "",
            },
        }
    )


@track_bp.get("/schedule/<int:cs_id>")
def track_schedule(cs_id: int) -> Any:
    """One customer schedule line: ERP schedule fields and every dispatch under it."""
    from .schedule_dispatch import get_schedule_dispatches

    try:
        item = get_schedule_dispatches(cs_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("track schedule failed")
        return jsonify({"error": "Could not load this schedule"}), 500
    return jsonify(
        {
            "kind": "schedule",
            "schedule": item,
            "paths": {
                "track": item.get("path") or f"/cs/{int(cs_id)}",
                "qr": item.get("qr") or f"/api/dispatch/schedule/{int(cs_id)}/qr.png",
                "dispatch": (
                    f"/dispatch?cs={int(cs_id)}&on={item.get('sdateIso')}"
                    if item.get("sdateIso")
                    else f"/dispatch?cs={int(cs_id)}"
                ),
            },
        }
    )


@track_bp.get("/dispatch/<int:sd_id>")
def track_dispatch(sd_id: int) -> Any:
    """One customer dispatch: status, FG lots, and the QR that opens this page."""
    from .schedule_dispatch import get_posted_dispatch

    try:
        item = get_posted_dispatch(sd_id)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("track dispatch failed")
        return jsonify({"error": "Could not load this dispatch"}), 500
    cards = str(item.get("noCards") or "").strip()
    has_cards = bool(cards and cards != "0")
    return jsonify(
        {
            "kind": "dispatch",
            "dispatch": item,
            "paths": {
                "track": item.get("path") or f"/sd/{int(sd_id)}",
                "print": f"/dispatch/cards/{int(sd_id)}" if has_cards else "",
                "qr": item.get("qr") or f"/api/dispatch/{int(sd_id)}/qr.png",
                "dispatch": f"/dispatch?sd={int(sd_id)}",
            },
        }
    )


@track_bp.get("/lwbin/<string:code>")
def track_lwbin(code: str) -> Any:
    """A laser welding bin QR: what is in it, where it came from, and every step after it."""
    from .lw_floor import bin_track

    try:
        return jsonify(bin_track(code))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception:
        current_app.logger.exception("track lwbin failed")
        return jsonify({"error": "Could not load this bin"}), 500


@track_bp.get("/search")
def track_search() -> Any:
    """Find a lot, DC, QA QR or bin by number, part or supplier. Newest first."""
    q = str(request.args.get("q") or "").strip()
    if len(q) < 2:
        return jsonify({"query": q, "results": []})
    like = f"%{q}%"
    results: List[Dict[str, Any]] = []
    seen = set()

    def add(kind: str, code: str, title: str, sub: str, path: str, status: str = "") -> None:
        key = (kind, code)
        if not code or key in seen:
            return
        seen.add(key)
        results.append(
            {
                "kind": kind,
                "code": code,
                "title": title,
                "sub": sub,
                "path": path,
                "status": status,
            }
        )

    def run(label: str, fn: Any) -> None:
        # One slow or failing source must not hide the others.
        try:
            fn()
        except Exception:
            current_app.logger.exception("track search (%s) failed", label)

    def exact() -> None:
        # A complete number always gets a row, even if the lists below miss it.
        tail = "/".join(q.split("/")[1:])
        if _LOT_RE.match(q):
            lot = f"LN/{tail}"
            add("lot", lot, lot, "Lot", f"/lot/{lot}")
        if _DC_RE.match(q):
            dc = f"DC/{tail}"
            add("dc", dc, dc, "Delivery challan", f"/dc/{dc}")
        if _INT_RE.match(q):
            dc = f"INT/{tail}"
            add("dc", dc, dc, "Internal transfer", f"/dc/{dc}")
        if "/" not in q and " " not in q and len(q) >= 16:
            from .bin_cards import bin_qr_href, get_bin_card_by_token

            card = get_bin_card_by_token(q)
            href = bin_qr_href(q) if card else None
            if card and href:
                sub = " · ".join(
                    x
                    for x in [
                        str(card.get("partNo") or "").strip(),
                        str(card.get("lotNo") or "").strip() or "Waiting at the scale",
                    ]
                    if x
                )
                add(
                    "bin",
                    q,
                    str(card.get("partNo") or "Bin").strip() or "Bin",
                    sub,
                    href,
                    str(card.get("status") or ""),
                )

    def lots() -> None:
        rows = fetch_all(
            """
            SELECT b.lot_no AS lot_no,
                   MIN(b.part_no) AS part_no,
                   MAX(b.production_date) AS made_on,
                   SUM(COALESCE(b.produced_qty, 0)) AS qty
            FROM dpr_bin_cards b
            WHERE b.status = 'posted'
              AND b.lot_no IS NOT NULL AND b.lot_no <> ''
              AND (b.lot_no LIKE %s OR b.part_no LIKE %s)
            GROUP BY b.lot_no
            ORDER BY MAX(b.id) DESC
            LIMIT %s
            """,
            (like, like, _SEARCH_LIMIT),
        )
        for r in rows or []:
            lot = str(r.get("lot_no") or "").strip()
            qty = _int(r.get("qty"))
            sub = " · ".join(
                x for x in [str(r.get("part_no") or "").strip(), f"{qty} nos" if qty else ""] if x
            )
            add("lot", lot, lot, sub or "Lot", f"/lot/{lot}")

    def dcs() -> None:
        rows = fetch_all(
            """
            SELECT m.CM_REPORTNO AS report_no,
                   DATE_FORMAT(m.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
                   TRIM(s.SS_Name) AS supplier_name
            FROM comp_inwardmaster m
            LEFT JOIN supplier s ON s.SS_Id = m.CM_SUPPLIERID
            WHERE m.CM_MOVEMENT = 'O'
              AND m.CM_REPORTNO LIKE 'DC/%%'
              AND (m.CM_REPORTNO LIKE %s OR s.SS_Name LIKE %s)
            ORDER BY m.CM_ID DESC
            LIMIT %s
            """,
            (like, like, _SEARCH_LIMIT),
        )
        for r in rows or []:
            rn = str(r.get("report_no") or "").strip()
            sub = " · ".join(
                x
                for x in [
                    str(r.get("supplier_name") or "").strip(),
                    str(r.get("date_disp") or "").strip(),
                ]
                if x
            )
            add("dc", rn, rn, sub or "Delivery challan", f"/dc/{rn}")

    def internals() -> None:
        rows = fetch_all(
            """
            SELECT m.CM_REPORTNO AS report_no,
                   DATE_FORMAT(m.CM_DATE, '%%d-%%m-%%Y') AS date_disp,
                   TRIM(fr.PM_Name) AS from_name,
                   TRIM(sh.PM_Name) AS to_name
            FROM comp_inwardmaster m
            LEFT JOIN plantmaster fr ON fr.PM_Id = m.CM_PLANT
            LEFT JOIN plantmaster sh ON sh.PM_Id = m.CM_RECEIVEPLANT
            WHERE m.CM_MOVEMENT = 'O'
              AND m.CM_SUPPLIERID = 0
              AND m.CM_REPORTNO LIKE 'INT/%%'
              AND (
                m.CM_REPORTNO LIKE %s
                OR fr.PM_Name LIKE %s
                OR sh.PM_Name LIKE %s
              )
            ORDER BY m.CM_ID DESC
            LIMIT %s
            """,
            (like, like, like, _SEARCH_LIMIT),
        )
        for r in rows or []:
            rn = str(r.get("report_no") or "").strip()
            route = " → ".join(
                x
                for x in [
                    str(r.get("from_name") or "").strip(),
                    str(r.get("to_name") or "").strip(),
                ]
                if x
            )
            sub = " · ".join(
                x for x in [route, str(r.get("date_disp") or "").strip()] if x
            )
            add("dc", rn, rn, sub or "Internal transfer", f"/dc/{rn}")

    def qa() -> None:
        if not q.isdigit():
            return
        from .inward_dc import get_return_receipt

        try:
            r = get_return_receipt(int(q))
        except ValueError:
            return
        sub = " · ".join(
            x for x in [str(r.get("partNo") or ""), str(r.get("reportNo") or "")] if x
        )
        add(
            "qa",
            str(r["qdId"]),
            f"QA QR {r['qdId']}",
            sub or "Inward receipt",
            f"/return/{int(r['qdId'])}",
            str(r.get("qaStatus") or ""),
        )

    def dispatches() -> None:
        id_exact = int(q) if q.isdigit() else 0
        rows = fetch_all(
            """
            SELECT
              scd.SD_ID AS sd_id,
              scd.SD_STATUS AS status,
              TRIM(COALESCE(cu.CU_Name, '')) AS cust_name,
              TRIM(COALESCE(co.CO_PartNo, '')) AS part_no,
              TRIM(COALESCE(scd.SD_INVOICE, '')) AS invoice,
              DATE_FORMAT(COALESCE(scd.SD_DISPATCHDATE, sc.CS_DATE), '%%d-%%m-%%Y') AS ddate
            FROM scheduled_customerdispatch scd
            INNER JOIN scheduled_customer sc ON sc.CS_ID = scd.SD_CSID
            INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
            INNER JOIN schedule_details det ON det.SC_Id = sc.CS_SCID
            INNER JOIN components co ON co.CO_Id = det.SC_COMPID
            WHERE (%s > 0 AND scd.SD_ID = %s)
               OR co.CO_PartNo LIKE %s
               OR cu.CU_Name LIKE %s
               OR scd.SD_INVOICE LIKE %s
               OR scd.SD_CONTROLNO LIKE %s
            ORDER BY (scd.SD_ID = %s) DESC, scd.SD_ID DESC
            LIMIT %s
            """,
            (id_exact, id_exact, like, like, like, like, id_exact, _SEARCH_LIMIT),
        )
        from .schedule_dispatch import _status_label

        for r in rows or []:
            sid = _int(r.get("sd_id"))
            if sid <= 0:
                continue
            sub = " · ".join(
                x
                for x in [
                    str(r.get("part_no") or "").strip(),
                    str(r.get("cust_name") or "").strip(),
                    str(r.get("invoice") or "").strip(),
                    str(r.get("ddate") or "").strip(),
                ]
                if x
            )
            add(
                "dispatch",
                str(sid),
                f"Dispatch {sid}",
                sub or "Customer dispatch",
                f"/sd/{sid}",
                _status_label(_int(r.get("status"))),
            )

    def lw_lots() -> None:
        rows = fetch_all(
            """
            SELECT TRIM(new_lot_no) AS lot_no,
                   TRIM(COALESCE(part_number, '')) AS part_no,
                   TRIM(COALESCE(product_name, '')) AS product_name
            FROM laser_welding_lot
            WHERE new_lot_no IS NOT NULL AND new_lot_no <> ''
              AND (new_lot_no LIKE %s OR part_number LIKE %s)
            ORDER BY lot_id DESC
            LIMIT %s
            """,
            (like, like, _SEARCH_LIMIT),
        )
        for r in rows or []:
            lot = str(r.get("lot_no") or "").strip()
            sub = " · ".join(
                x for x in [str(r.get("part_no") or "").strip(), str(r.get("product_name") or "").strip()] if x
            )
            add("lot", lot, lot, sub or "Laser welding lot", f"/lot/{lot}")

    def lw_bins() -> None:
        from . import lw_floor

        raw = q
        if raw.lower().startswith("/lwbin/"):
            raw = raw.rsplit("/", 1)[-1]
        if not lw_floor._BIN_CODE_RE.match(raw):
            return
        try:
            b = lw_floor.get_bin_for_print(raw)
        except ValueError:
            return
        sub = " · ".join(
            x for x in [str(b.get("partNo") or "").strip(), str(b.get("lotNo") or "").strip(), f"{b.get('kindLabel') or 'LW'} bin"] if x
        )
        add("bin", str(b.get("code") or raw), str(b.get("partNo") or "LW bin"), sub, str(b.get("path") or f"/lwbin/{raw}"))

    def bins() -> None:
        rows = fetch_all(
            """
            SELECT b.qr_token, b.part_no, b.status, b.lot_no, b.production_date,
                   COALESCE(m.MCM_Name, b.machine_id) AS machine_name
            FROM dpr_bin_cards b
            LEFT JOIN machinemaster m ON m.MCM_Id = b.machine_id
            WHERE b.qr_token IS NOT NULL AND b.qr_token <> ''
              AND (b.part_no LIKE %s OR b.qr_token = %s)
              AND b.status = 'pending'
            ORDER BY b.id DESC
            LIMIT %s
            """,
            (like, q, _SEARCH_LIMIT),
        )
        for r in rows or []:
            tok = str(r.get("qr_token") or "").strip()
            made = r.get("production_date")
            made_s = made.isoformat()[:10] if hasattr(made, "isoformat") else str(made or "")[:10]
            sub = " · ".join(
                x for x in [str(r.get("machine_name") or "").strip(), made_s] if x
            )
            add(
                "bin",
                tok,
                str(r.get("part_no") or "Bin").strip() or "Bin",
                sub or "Bin waiting at the scale",
                f"/weighing?card={quote(tok, safe='')}",
                "pending",
            )

    run("exact", exact)
    run("qa", qa)
    run("lots", lots)
    run("lw lots", lw_lots)
    run("lw bins", lw_bins)
    run("dcs", dcs)
    run("internals", internals)
    run("dispatches", dispatches)
    run("bins", bins)
    return jsonify({"query": q, "results": results})
