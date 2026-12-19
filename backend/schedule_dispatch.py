"""Shop-floor Schedule Dispatch — mirrors ERP scheduleDispatch.htm.

ERP handlers (DispatchController / DispatchServiceImpl):
  getPreDispatchList.htm  → list open customer schedule lines
  getFGLotList.htm        → FG lot availability (comp_transaction − held dispatches)
  updateDispatchDate.htm  → insert scheduled_customerdispatch (SD_Status=2 Pre Dispatch)
                            + scheduled_dispatchedlot lines; moves row to PDIR queue
  updateShortSupply.htm   → insert scheduled_customerdispatch (SD_Status=1 Scheduled,
                            SD_NO_CARDS='0') with short-supply reason only

No ERP Java / HTTP — same MySQL tables only.
"""

from __future__ import annotations

import re
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .db import execute_insert, fetch_all, fetch_one, get_cursor
from .dpr_qr_util import get_app_port_for_qr, get_machine_ip_for_qr

_LN_EMBED_RE = re.compile(r"(LN/\d+/\d{2}-\d{2}/\d+)", re.IGNORECASE)
_RETURN_EMBED_RE = re.compile(r"/return/(\d+)/?", re.IGNORECASE)
_RETURN_BARE_RE = re.compile(r"^/?return/(\d+)/?$", re.IGNORECASE)

# ERP dispatch_status
SD_STATUS_SCHEDULED = 1  # short supply
SD_STATUS_PRE_DISPATCH = 2  # after schedule dispatch submit → PDIR queue
SD_STATUS_PDIR_RETURNED = 8
SD_STATUS_DISPATCH_CANCELLED = 9
SD_STATUS_INVOICE_CANCELLED = 10
SD_STATUS_CUSTOMER_RETURN = 11
# Cancelled headers stay on the posted list. The schedule qty stays consumed.
VOID_DISPATCH_STATUSES = (SD_STATUS_DISPATCH_CANCELLED, SD_STATUS_INVOICE_CANCELLED)

FG_STAGE_IDS = (6, 106, 206, 306)
HELD_DISPATCH_STATUSES = (2, 3, 4, 5)

SHORT_SUPPLY_REASONS: Tuple[Tuple[int, str], ...] = (
    (1, "Production Delay"),
    (2, "Forming Delay"),
    (3, "Plating Delay"),
    (4, "RM Delay"),
    (5, "Tool Issue"),
    (6, "Quality Issue"),
    (7, "Other"),
)


def _int(v: Any, default: int = 0) -> int:
    if v is None or v == "":
        return default
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, Decimal):
        return int(v)
    try:
        return int(float(str(v).strip().replace(",", "")))
    except (TypeError, ValueError):
        return default


def _str(v: Any) -> str:
    return str(v or "").strip()


def build_schedule_path(cs_id: Any) -> str:
    """Tracking page for one customer schedule line. Parent of its dispatches."""
    return f"/cs/{_int(cs_id)}"


def build_schedule_scan_url(config: Any, cs_id: Any) -> str:
    """Absolute LAN URL encoded in the schedule QR."""
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    return f"http://{host}:{port}{build_schedule_path(cs_id)}"


def build_dispatch_path(sd_id: Any) -> str:
    """Tracking page for one posted dispatch. Same role as /dc, /lot and /return."""
    return f"/sd/{_int(sd_id)}"


def build_dispatch_scan_url(config: Any, sd_id: Any) -> str:
    """Absolute LAN URL encoded in the dispatch QR."""
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    return f"http://{host}:{port}{build_dispatch_path(sd_id)}"


def schedule_exists(cs_id: Any) -> bool:
    cid = _int(cs_id)
    if cid <= 0:
        return False
    row = fetch_one(
        "SELECT CS_ID AS csId FROM scheduled_customer WHERE CS_ID = %s LIMIT 1",
        (cid,),
    )
    return bool(row)


def dispatch_exists(sd_id: Any) -> bool:
    sid = _int(sd_id)
    if sid <= 0:
        return False
    row = fetch_one(
        "SELECT SD_ID AS sdId FROM scheduled_customerdispatch WHERE SD_ID = %s LIMIT 1",
        (sid,),
    )
    return bool(row)


def _schedule_close_buffer_days() -> int:
    row = fetch_one(
        """
        SELECT EP_VALUE AS val
        FROM erp_properties
        WHERE EP_NAME = 'Schedule_close_buffer'
        LIMIT 1
        """
    )
    days = _int((row or {}).get("val"), 7)
    return days if days > 0 else 7


def list_dispatch_options() -> Dict[str, Any]:
    plants = fetch_all(
        """
        SELECT PM_Id AS id, TRIM(PM_Name) AS name
        FROM plantmaster
        WHERE PM_Id IS NOT NULL AND PM_Id > 0
          AND PM_ActiveYN = 'Y'
        ORDER BY PM_Id
        """
    )
    if not plants:
        plants = [{"id": 1, "name": "Unit 1"}, {"id": 2, "name": "Unit 2"}]

    reasons = fetch_all(
        """
        SELECT SS_ID AS id, TRIM(SS_NAME) AS name
        FROM schedule_shortsupplylu
        WHERE COALESCE(SS_ACTIVEYN, 'Y') = 'Y'
        ORDER BY SS_ID
        """
    )
    if not reasons:
        reasons = [{"id": i, "name": n} for i, n in SHORT_SUPPLY_REASONS]

    return {
        "plants": [{"id": _int(r["id"]), "name": _str(r.get("name")) or f"Unit {_int(r['id'])}"} for r in plants],
        "shortSupplyReasons": [
            {"id": _int(r["id"]), "name": _str(r.get("name"))} for r in reasons if _int(r.get("id")) > 0
        ],
        "bufferDays": _schedule_close_buffer_days(),
        "today": date.today().isoformat(),
    }


def _parse_filter_date(raw: Any) -> date:
    text = _str(raw)
    if not text:
        return date.today()
    try:
        return date.fromisoformat(text[:10])
    except ValueError as exc:
        raise ValueError("Invalid filter date") from exc


def _status_label(status: int) -> str:
    labels = {
        1: "Short supply",
        2: "Pre Dispatch",
        3: "PDIR",
        4: "Invoice",
        5: "Gate",
        6: "Dispatched",
        7: "Shipped",
        8: "PDIR returned",
        9: "Dispatch cancelled",
        10: "Invoice cancelled",
        11: "Customer return",
    }
    return labels.get(status, f"Status {status}")


def _card_qtys(no_cards: str, lot_size: int) -> List[int]:
    """Same split as ERP printCard.htm.

    A plain count (``4``) prints that many cards of ``lotSize // count``.
    A pair ``n/qty,n/qty`` prints the first group's qty on every card except
    the last, which uses the second group's qty.
    """
    text = no_cards.strip()
    if not text or text == "0":
        return []
    if "," in text:
        parts = [p.strip() for p in text.split(",")]
        if len(parts) < 2:
            raise ValueError("Card count is not in the ERP format")

        def _pair(part: str) -> Tuple[int, int]:
            bits = part.split("/")
            if len(bits) != 2:
                raise ValueError("Card count is not in the ERP format")
            count = int(bits[0].strip())
            qty = int(bits[1].strip())
            if count < 0 or qty < 0:
                raise ValueError("Card count is not in the ERP format")
            return count, qty

        first_n, first_qty = _pair(parts[0])
        second_n, second_qty = _pair(parts[1])
        total = first_n + second_n
        if total < 1 or total > 2000:
            raise ValueError("Card count is not in the ERP format")
        qtys = [first_qty] * total
        qtys[-1] = second_qty
        return qtys
    try:
        count = int(text)
    except ValueError as exc:
        raise ValueError("Card count is not a number") from exc
    if count <= 0:
        return []
    if count > 2000:
        raise ValueError("Card count is too large to print")
    each = lot_size // count
    return [each] * count


def dispatch_print_cards(sd_id: Any) -> Dict[str, Any]:
    """Accepted-tag fields for ERP printCard.htm (fresh dispatch, type F)."""
    sid = _int(sd_id)
    if sid <= 0:
        raise ValueError("Missing dispatch")
    row = fetch_one(
        """
        SELECT
          SD_LOTSIZE AS lotSize,
          SD_NO_CARDS AS noCards,
          SD_UNITWT AS unitWt,
          COALESCE(SD_INVOICE, '') AS invoice,
          DATE_FORMAT(SD_DISPATCHDATE, '%%d-%%m-%%Y') AS dispatchDt,
          CU_Name AS custName,
          CO_PartNo AS partNo,
          CO_PartName AS partName,
          CASE
            WHEN CO_CUSTPOPARTNO = 'PO NOT RECEIVED' THEN ''
            ELSE COALESCE(CO_CUSTPOPARTNO, '')
          END AS custPOPartNo
        FROM scheduled_customerdispatch
        INNER JOIN scheduled_customer ON CS_Id = SD_CSID
        INNER JOIN schedule_details ON SC_Id = CS_SCID
        INNER JOIN components ON CO_Id = SC_CompId
        INNER JOIN customer ON CU_Id = CO_CustId
        WHERE SD_Id = %s
        LIMIT 1
        """,
        (sid,),
    )
    if not row:
        raise ValueError("Dispatch not found")
    qtys = _card_qtys(_str(row.get("noCards")), _int(row.get("lotSize")))
    if not qtys:
        raise ValueError("This dispatch has no cards to print")
    total = len(qtys)
    return {
        "sdId": sid,
        "custName": _str(row.get("custName")),
        "partNo": _str(row.get("partNo")),
        "partName": _str(row.get("partName")),
        "custPOPartNo": _str(row.get("custPOPartNo")),
        "invoice": _str(row.get("invoice")),
        "dispatchDt": _str(row.get("dispatchDt")),
        "unitWt": _str(row.get("unitWt")),
        "cards": [{"n": i + 1, "qty": qty, "total": total} for i, qty in enumerate(qtys)],
    }


def _status_tone(status: int) -> str:
    if status in VOID_DISPATCH_STATUSES:
        return "void"
    if status == SD_STATUS_CUSTOMER_RETURN:
        return "return"
    if status == SD_STATUS_SCHEDULED:
        return "short"
    return "posted"


def list_pre_dispatch(
    plant_id: Any,
    *,
    on_date: Any = None,
    range_kind: Any = "month",
    all_open: bool = False,
) -> Dict[str, Any]:
    """Open schedule lines for a unit, narrowed by day/month on CS_DATE.

    Unit filter matches ERP ``getPreDispatchList``: ``DISPATCH_PLANT_ID`` (not
    manufacturing ``CS_PlantId``). FG qty is also joined on that dispatch plant.

    When ``all_open`` is true (QR resolve), skip the day/month filter and return
    every open line still inside the schedule buffer window.
    """
    plant = _int(plant_id)
    if plant <= 0:
        raise ValueError("Choose a unit")
    buffer = _schedule_close_buffer_days()
    filt = _parse_filter_date(on_date)
    kind = _str(range_kind).lower() or "month"
    if kind not in ("day", "month"):
        kind = "month"

    if all_open:
        date_sql = "1=1"
        date_params: Tuple[Any, ...] = ()
    elif kind == "day":
        date_sql = "DATE(sc.CS_Date) = %s"
        date_params = (filt.isoformat(),)
    else:
        date_sql = "YEAR(sc.CS_Date) = %s AND MONTH(sc.CS_Date) = %s"
        date_params = (filt.year, filt.month)

    rows = fetch_all(
        f"""
        SELECT
          sc.CS_ID AS csId,
          sc.CS_SCID AS csScId,
          sc.DISPATCH_PLANT_ID AS csPlantId,
          co.CO_ParentId AS compId,
          sc.CS_CUSTID AS csCustId,
          sc.CS_QTY AS csQty,
          DATE_FORMAT(sc.CS_DATE, '%%d-%%m-%%Y') AS sdate,
          DATE_FORMAT(sc.CS_LASTUPDATED, '%%Y-%%m-%%d %%H:%%i:%%s') AS sLastUpdated,
          cu.CU_Name AS custName,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName,
          (sc.CS_QTY - COALESCE(t.qty, 0)) AS aqty,
          COALESCE(t.status, 0) AS status,
          COALESCE(t.shortReason, '') AS shortReason,
          COALESCE(fg.fgQty, 0) AS fgQty
        FROM scheduled_customer sc
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        INNER JOIN schedule_details sd ON sd.SC_Id = sc.CS_SCID
        INNER JOIN schedule_master sm ON sm.SM_ID = sd.SC_SMID
        LEFT JOIN (
          SELECT
            COALESCE(SUM(SD_LOTSIZE), 0) AS qty,
            SD_CSID,
            MAX(SD_Status) AS status,
            COALESCE(GROUP_CONCAT(DISTINCT ss_name ORDER BY ss_id SEPARATOR ', '), '') AS shortReason
          FROM scheduled_customerdispatch
          LEFT JOIN schedule_shortsupplylu ON ss_id = sd_ssid
          GROUP BY SD_CSID
        ) t ON t.SD_CSID = sc.CS_ID
        INNER JOIN components co ON co.CO_Id = sd.SC_COMPID
        LEFT JOIN (
          SELECT stock.CS_CompId AS compId, stock.CS_PlantId AS plantId,
                 COALESCE(SUM(stock.CS_Qty), 0) AS fgQty
          FROM comp_stock stock
          WHERE stock.CS_StageId = 6
          GROUP BY stock.CS_CompId, stock.CS_PlantId
        ) fg ON fg.compId = co.CO_ParentId AND fg.plantId = sc.DISPATCH_PLANT_ID
        WHERE sc.DISPATCH_PLANT_ID = %s
          AND DATE_ADD(CURDATE(), INTERVAL %s DAY) >= sc.CS_Date
          AND {date_sql}
          AND sc.CS_Schedulestate IN (1, 2)
          AND sm.SM_Status = 'S'
        HAVING aqty > 0 AND status != %s
        ORDER BY sc.CS_DATE ASC, cu.CU_Name ASC, co.CO_PartNo ASC
        """,
        (plant, buffer, *date_params, SD_STATUS_PDIR_RETURNED),
    )

    items: List[Dict[str, Any]] = []
    for r in rows:
        items.append(
            {
                "csId": _int(r.get("csId")),
                "csScId": _int(r.get("csScId")),
                "csPlantId": _int(r.get("csPlantId")),
                "compId": _int(r.get("compId")),
                "csCustId": _int(r.get("csCustId")),
                "csQty": _int(r.get("csQty")),
                "aqty": _int(r.get("aqty")),
                "fgQty": _int(r.get("fgQty")),
                "status": _int(r.get("status")),
                "sdate": _str(r.get("sdate")),
                "sLastUpdated": _str(r.get("sLastUpdated")),
                "custName": _str(r.get("custName")),
                "partNo": _str(r.get("partNo")),
                "partName": _str(r.get("partName")),
                "shortReason": _str(r.get("shortReason")),
                "plantName": f"Unit {plant}",
            }
        )
    return {
        "plantId": plant,
        "bufferDays": buffer,
        "date": filt.isoformat(),
        "range": kind,
        "items": items,
        "count": len(items),
    }


def list_posted_dispatches(
    plant_id: Any,
    *,
    on_date: Any = None,
    range_kind: Any = "month",
) -> Dict[str, Any]:
    """Submitted schedule dispatches for a unit (short supply + pre-dispatch and later)."""
    plant = _int(plant_id)
    if plant <= 0:
        raise ValueError("Choose a unit")
    filt = _parse_filter_date(on_date)
    kind = _str(range_kind).lower() or "month"
    if kind not in ("day", "month"):
        kind = "month"

    # Prefer dispatch date; fall back to schedule requested date.
    date_col = "COALESCE(DATE(scd.SD_DISPATCHDATE), DATE(sc.CS_DATE))"
    if kind == "day":
        date_sql = f"{date_col} = %s"
        date_params: Tuple[Any, ...] = (filt.isoformat(),)
    else:
        date_sql = f"YEAR({date_col}) = %s AND MONTH({date_col}) = %s"
        date_params = (filt.year, filt.month)

    rows = fetch_all(
        f"""
        SELECT
          scd.SD_ID AS sdId,
          scd.SD_CSID AS csId,
          scd.SD_LOTSIZE AS lotSize,
          scd.SD_NO_CARDS AS noCards,
          scd.SD_CONTROLNO AS controlNo,
          scd.SD_UNITWT AS unitWt,
          scd.SD_STATUS AS status,
          scd.SD_SSID AS shortSupplyId,
          COALESCE(scd.SD_INVOICE, '') AS invoice,
          DATE_FORMAT(COALESCE(scd.SD_DISPATCHDATE, sc.CS_DATE), '%%d-%%m-%%Y') AS ddate,
          DATE_FORMAT(sc.CS_DATE, '%%d-%%m-%%Y') AS sdate,
          sc.DISPATCH_PLANT_ID AS csPlantId,
          sc.CS_QTY AS csQty,
          co.CO_ParentId AS compId,
          cu.CU_Name AS custName,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName,
          COALESCE(ss.SS_NAME, '') AS shortReason
        FROM scheduled_customerdispatch scd
        INNER JOIN scheduled_customer sc ON sc.CS_ID = scd.SD_CSID
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        INNER JOIN schedule_details sd ON sd.SC_Id = sc.CS_SCID
        INNER JOIN components co ON co.CO_Id = sd.SC_COMPID
        LEFT JOIN schedule_shortsupplylu ss ON ss.SS_ID = scd.SD_SSID
        WHERE sc.DISPATCH_PLANT_ID = %s
          AND {date_sql}
        ORDER BY scd.SD_ID DESC
        LIMIT 500
        """,
        (plant, *date_params),
    )

    items: List[Dict[str, Any]] = []
    for r in rows:
        status = _int(r.get("status"))
        items.append(
            {
                "sdId": _int(r.get("sdId")),
                "csId": _int(r.get("csId")),
                "lotSize": _int(r.get("lotSize")),
                "noCards": _str(r.get("noCards")),
                "controlNo": _str(r.get("controlNo")),
                "unitWt": _str(r.get("unitWt")),
                "status": status,
                "statusLabel": _status_label(status),
                "tone": _status_tone(status),
                "shortSupplyId": _int(r.get("shortSupplyId")),
                "shortReason": _str(r.get("shortReason")),
                "invoice": _str(r.get("invoice")),
                "ddate": _str(r.get("ddate")),
                "sdate": _str(r.get("sdate")),
                "csPlantId": _int(r.get("csPlantId")),
                "csQty": _int(r.get("csQty")),
                "compId": _int(r.get("compId")),
                "custName": _str(r.get("custName")),
                "partNo": _str(r.get("partNo")),
                "partName": _str(r.get("partName")),
                "plantName": f"Unit {plant}",
            }
        )
    return {
        "plantId": plant,
        "date": filt.isoformat(),
        "range": kind,
        "items": items,
        "count": len(items),
    }


def get_posted_dispatch(sd_id: Any) -> Dict[str, Any]:
    """Read-only view of a submitted schedule dispatch + its lot lines."""
    sid = _int(sd_id)
    if sid <= 0:
        raise ValueError("Missing dispatch id")
    row = fetch_one(
        """
        SELECT
          scd.SD_ID AS sdId,
          scd.SD_CSID AS csId,
          scd.SD_LOTSIZE AS lotSize,
          scd.SD_NO_CARDS AS noCards,
          scd.SD_CONTROLNO AS controlNo,
          scd.SD_UNITWT AS unitWt,
          scd.SD_STATUS AS status,
          scd.SD_SSID AS shortSupplyId,
          COALESCE(scd.SD_INVOICE, '') AS invoice,
          DATE_FORMAT(COALESCE(scd.SD_DISPATCHDATE, sc.CS_DATE), '%%d-%%m-%%Y') AS ddate,
          DATE_FORMAT(sc.CS_DATE, '%%d-%%m-%%Y') AS sdate,
          DATE_FORMAT(sc.CS_DATE, '%%Y-%%m-%%d') AS sdateIso,
          sc.DISPATCH_PLANT_ID AS csPlantId,
          sc.CS_QTY AS csQty,
          (sc.CS_QTY - COALESCE(used.qty, 0)) AS aqty,
          co.CO_ParentId AS compId,
          cu.CU_Name AS custName,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName,
          COALESCE(sm.SM_NAME, '') AS scheduleName,
          COALESCE(ss.SS_NAME, '') AS shortReason
        FROM scheduled_customerdispatch scd
        INNER JOIN scheduled_customer sc ON sc.CS_ID = scd.SD_CSID
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        INNER JOIN schedule_details sd ON sd.SC_Id = sc.CS_SCID
        INNER JOIN schedule_master sm ON sm.SM_ID = sd.SC_SMID
        INNER JOIN components co ON co.CO_Id = sd.SC_COMPID
        LEFT JOIN schedule_shortsupplylu ss ON ss.SS_ID = scd.SD_SSID
        LEFT JOIN (
          SELECT SD_CSID AS usedCsId, COALESCE(SUM(SD_LOTSIZE), 0) AS qty
          FROM scheduled_customerdispatch
          GROUP BY SD_CSID
        ) used ON used.usedCsId = sc.CS_ID
        WHERE scd.SD_ID = %s
        LIMIT 1
        """,
        (sid,),
    )
    if not row:
        raise ValueError("Dispatch not found")
    status = _int(row.get("status"))
    active_sql = "" if status in VOID_DISPATCH_STATUSES else "AND COALESCE(DL_ACTIVEYN, 'Y') = 'Y'"
    lots = fetch_all(
        f"""
        SELECT DL_LOTNO AS lotNo, DL_QTY AS qty, COALESCE(DL_ACTIVEYN, 'Y') AS activeYn
        FROM scheduled_dispatchedlot
        WHERE DL_SDID = %s
          {active_sql}
        ORDER BY DL_ID
        """,
        (sid,),
    )
    return {
        "sdId": _int(row.get("sdId")),
        "csId": _int(row.get("csId")),
        "lotSize": _int(row.get("lotSize")),
        "noCards": _str(row.get("noCards")),
        "controlNo": _str(row.get("controlNo")),
        "unitWt": _str(row.get("unitWt")),
        "status": status,
        "statusLabel": _status_label(status),
        "tone": _status_tone(status),
        "shortSupplyId": _int(row.get("shortSupplyId")),
        "shortReason": _str(row.get("shortReason")),
        "invoice": _str(row.get("invoice")),
        "ddate": _str(row.get("ddate")),
        "sdate": _str(row.get("sdate")),
        "sdateIso": _str(row.get("sdateIso")),
        "csPlantId": _int(row.get("csPlantId")),
        "csQty": _int(row.get("csQty")),
        "aqty": _int(row.get("aqty")),
        "compId": _int(row.get("compId")),
        "custName": _str(row.get("custName")),
        "partNo": _str(row.get("partNo")),
        "partName": _str(row.get("partName")),
        "scheduleName": _str(row.get("scheduleName")),
        "schedulePath": build_schedule_path(row.get("csId")),
        "path": build_dispatch_path(sid),
        "qr": f"/api/dispatch/{sid}/qr.png",
        "lots": [
            {
                "lotNo": _str(l.get("lotNo")),
                "qty": _int(l.get("qty")),
                "active": _str(l.get("activeYn") or "Y").upper() != "N",
            }
            for l in lots or []
            if _str(l.get("lotNo"))
        ],
    }


def get_schedule_dispatches(cs_id: Any) -> Dict[str, Any]:
    """One customer schedule line and every dispatch posted against it."""
    cid = _int(cs_id)
    if cid <= 0:
        raise ValueError("Missing schedule id")
    row = fetch_one(
        """
        SELECT
          sc.CS_ID AS csId,
          sc.DISPATCH_PLANT_ID AS csPlantId,
          sc.MANUFACTURING_PLANT_ID AS mfgPlantId,
          sc.CS_QTY AS csQty,
          sc.CS_SCHEDULESTATE AS scheduleState,
          (sc.CS_QTY - COALESCE(used.qty, 0)) AS aqty,
          COALESCE(used.qty, 0) AS dispatchedQty,
          DATE_FORMAT(sc.CS_DATE, '%%d-%%m-%%Y') AS sdate,
          DATE_FORMAT(sc.CS_DATE, '%%Y-%%m-%%d') AS sdateIso,
          COALESCE(sc.CS_REMARKS, '') AS remarks,
          sm.SM_NAME AS scheduleName,
          sm.SM_MONTH AS scheduleMonth,
          sm.SM_YEAR AS scheduleYear,
          sd.SC_CUSTQTY AS custQty,
          DATE_FORMAT(sd.SC_CUSTDT, '%%d-%%m-%%Y') AS custDate,
          COALESCE(sd.SC_CUSTOMERREMARKS, '') AS custRemarks,
          COALESCE(sd.SC_PRODUCTIONREMARKS, '') AS prodRemarks,
          COALESCE(sd.SC_NPD, '') AS npd,
          co.CO_ParentId AS compId,
          co.CO_WEIGHT AS partWt,
          CASE
            WHEN co.CO_CUSTPOPARTNO = 'PO NOT RECEIVED' THEN ''
            ELSE COALESCE(co.CO_CUSTPOPARTNO, '')
          END AS custPOPartNo,
          cu.CU_Name AS custName,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName,
          COALESCE(dp.PM_Name, '') AS dispatchPlant,
          COALESCE(mp.PM_Name, '') AS mfgPlant
        FROM scheduled_customer sc
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        INNER JOIN schedule_details sd ON sd.SC_Id = sc.CS_SCID
        INNER JOIN schedule_master sm ON sm.SM_ID = sd.SC_SMID
        INNER JOIN components co ON co.CO_Id = sd.SC_COMPID
        LEFT JOIN plantmaster dp ON dp.PM_Id = sc.DISPATCH_PLANT_ID
        LEFT JOIN plantmaster mp ON mp.PM_Id = sc.MANUFACTURING_PLANT_ID
        LEFT JOIN (
          SELECT SD_CSID AS usedCsId, COALESCE(SUM(SD_LOTSIZE), 0) AS qty
          FROM scheduled_customerdispatch
          GROUP BY SD_CSID
        ) used ON used.usedCsId = sc.CS_ID
        WHERE sc.CS_ID = %s
        LIMIT 1
        """,
        (cid,),
    )
    if not row:
        raise ValueError("Schedule not found")

    rows = fetch_all(
        """
        SELECT
          scd.SD_ID AS sdId,
          scd.SD_CSID AS csId,
          scd.SD_LOTSIZE AS lotSize,
          scd.SD_NO_CARDS AS noCards,
          scd.SD_CONTROLNO AS controlNo,
          scd.SD_UNITWT AS unitWt,
          scd.SD_STATUS AS status,
          scd.SD_SSID AS shortSupplyId,
          COALESCE(scd.SD_INVOICE, '') AS invoice,
          DATE_FORMAT(COALESCE(scd.SD_DISPATCHDATE, sc.CS_DATE), '%%d-%%m-%%Y') AS ddate,
          DATE_FORMAT(sc.CS_DATE, '%%d-%%m-%%Y') AS sdate,
          sc.DISPATCH_PLANT_ID AS csPlantId,
          sc.CS_QTY AS csQty,
          co.CO_ParentId AS compId,
          cu.CU_Name AS custName,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName,
          COALESCE(ss.SS_NAME, '') AS shortReason
        FROM scheduled_customerdispatch scd
        INNER JOIN scheduled_customer sc ON sc.CS_ID = scd.SD_CSID
        INNER JOIN customer cu ON cu.CU_Id = sc.CS_CUSTID
        INNER JOIN schedule_details det ON det.SC_Id = sc.CS_SCID
        INNER JOIN components co ON co.CO_Id = det.SC_COMPID
        LEFT JOIN schedule_shortsupplylu ss ON ss.SS_ID = scd.SD_SSID
        WHERE scd.SD_CSID = %s
        ORDER BY scd.SD_ID DESC
        """,
        (cid,),
    )
    ids = [_int(r.get("sdId")) for r in rows if _int(r.get("sdId")) > 0]
    lots_by_sd: Dict[int, List[Dict[str, Any]]] = {}
    if ids:
        marks = ",".join(["%s"] * len(ids))
        lot_rows = fetch_all(
            f"""
            SELECT
              DL_SDID AS sdId,
              DL_LOTNO AS lotNo,
              DL_QTY AS qty,
              COALESCE(DL_ACTIVEYN, 'Y') AS activeYn
            FROM scheduled_dispatchedlot
            WHERE DL_SDID IN ({marks})
            ORDER BY DL_ID
            """,
            tuple(ids),
        )
        for lot in lot_rows or []:
            lots_by_sd.setdefault(_int(lot.get("sdId")), []).append(lot)

    dispatches: List[Dict[str, Any]] = []
    for r in rows:
        status = _int(r.get("status"))
        sid = _int(r.get("sdId"))
        keep_inactive = status in VOID_DISPATCH_STATUSES
        lots = []
        for lot in lots_by_sd.get(sid, []):
            active = _str(lot.get("activeYn") or "Y").upper() != "N"
            if not keep_inactive and not active:
                continue
            lot_no = _str(lot.get("lotNo"))
            if not lot_no:
                continue
            lots.append({"lotNo": lot_no, "qty": _int(lot.get("qty")), "active": active})
        dispatches.append(
            {
                "sdId": sid,
                "csId": _int(r.get("csId")),
                "lotSize": _int(r.get("lotSize")),
                "noCards": _str(r.get("noCards")),
                "controlNo": _str(r.get("controlNo")),
                "unitWt": _str(r.get("unitWt")),
                "status": status,
                "statusLabel": _status_label(status),
                "tone": _status_tone(status),
                "shortSupplyId": _int(r.get("shortSupplyId")),
                "shortReason": _str(r.get("shortReason")),
                "invoice": _str(r.get("invoice")),
                "ddate": _str(r.get("ddate")),
                "sdate": _str(r.get("sdate")),
                "csPlantId": _int(r.get("csPlantId")),
                "csQty": _int(r.get("csQty")),
                "compId": _int(r.get("compId")),
                "custName": _str(r.get("custName")),
                "partNo": _str(r.get("partNo")),
                "partName": _str(r.get("partName")),
                "path": build_dispatch_path(sid),
                "qr": f"/api/dispatch/{sid}/qr.png",
                "lots": lots,
            }
        )

    plant = _int(row.get("csPlantId"))
    dispatch_plant = _str(row.get("dispatchPlant")) or f"Unit {plant}"
    mfg_id = _int(row.get("mfgPlantId"))
    mfg_plant = _str(row.get("mfgPlant")) or (f"Unit {mfg_id}" if mfg_id else "")
    return {
        "csId": cid,
        "csPlantId": plant,
        "csQty": _int(row.get("csQty")),
        "aqty": _int(row.get("aqty")),
        "dispatchedQty": _int(row.get("dispatchedQty")),
        "sdate": _str(row.get("sdate")),
        "sdateIso": _str(row.get("sdateIso")),
        "scheduleName": _str(row.get("scheduleName")),
        "scheduleMonth": _int(row.get("scheduleMonth")),
        "scheduleYear": _int(row.get("scheduleYear")),
        "scheduleState": _int(row.get("scheduleState")),
        "remarks": _str(row.get("remarks")),
        "custQty": _int(row.get("custQty")),
        "custDate": _str(row.get("custDate")),
        "custRemarks": _str(row.get("custRemarks")),
        "prodRemarks": _str(row.get("prodRemarks")),
        "npd": _str(row.get("npd")).upper() == "Y",
        "partWt": _str(row.get("partWt")),
        "custPOPartNo": _str(row.get("custPOPartNo")),
        "compId": _int(row.get("compId")),
        "custName": _str(row.get("custName")),
        "partNo": _str(row.get("partNo")),
        "partName": _str(row.get("partName")),
        "plantName": dispatch_plant,
        "mfgPlantName": mfg_plant,
        "path": build_schedule_path(cid),
        "qr": f"/api/dispatch/schedule/{cid}/qr.png",
        "dispatches": dispatches,
        "count": len(dispatches),
    }


def list_fg_lots(comp_id: Any, plant_id: Any) -> Dict[str, Any]:
    """Parity with ERP StockDaoImpl.getFGLotList."""
    comp = _int(comp_id)
    plant = _int(plant_id)
    if comp <= 0:
        raise ValueError("Missing component")
    if plant <= 0:
        raise ValueError("Missing plant")

    stage_list = ",".join(str(s) for s in FG_STAGE_IDS)
    held_list = ",".join(str(s) for s in HELD_DISPATCH_STATUSES)

    rows = fetch_all(
        f"""
        SELECT
          (
            SUM(CASE WHEN CT_Movement = 'I' THEN CT_QTY WHEN CT_Movement = 'O' THEN -CT_QTY END)
            - (COALESCE(MAX(t.qty), 0) + COALESCE(MAX(r.rqty), 0))
          ) AS qtyNo,
          CT_Lot_dc AS lotNo
        FROM comp_transaction
        LEFT JOIN (
          SELECT SUM(DL_QTY) AS qty, DL_LotNo AS lotNo, CO_ParentId
          FROM scheduled_dispatchedLot
          INNER JOIN scheduled_customerdispatch ON SD_ID = DL_SDID
          INNER JOIN scheduled_customer ON SD_CSID = CS_Id
          INNER JOIN schedule_details ON SC_Id = CS_SCID
          INNER JOIN components ON CO_Id = SC_CompId
          WHERE SD_Status IN ({held_list})
          GROUP BY DL_LotNo, CO_ParentId
        ) t ON t.lotNo = CT_Lot_dc AND t.CO_ParentId = CT_CompId
        LEFT JOIN (
          SELECT SUM(RL_Qty) AS rqty, RL_LotNo AS rlotNo, CO_ParentId
          FROM return_dispatchedlot
          INNER JOIN return_customerdispatch ON RL_RCId = RC_ID
          INNER JOIN comp_dispatchreturn ON RC_DRID = DR_ID
          INNER JOIN components ON CO_Id = DR_CompId
          WHERE RC_Status IN ({held_list})
          GROUP BY RL_LotNo, CO_ParentId
        ) r ON r.rlotNo = CT_Lot_DC AND r.CO_ParentId = CT_CompId
        WHERE CT_PlantId = %s
          AND CT_CompId = %s
          AND CT_NextStage IN ({stage_list})
          AND CT_Lot_DC IS NOT NULL
        GROUP BY CT_Lot_DC
        HAVING qtyNo > 0
        ORDER BY CT_Lot_DC
        """,
        (plant, comp),
    )

    lots = [
        {"lotNo": _str(r.get("lotNo")), "qtyNo": _int(r.get("qtyNo"))}
        for r in rows
        if _str(r.get("lotNo"))
    ]
    return {"compId": comp, "plantId": plant, "lots": lots}


def _schedule_line(cs_id: int) -> Dict[str, Any]:
    row = fetch_one(
        """
        SELECT
          CS_ID AS csId,
          DISPATCH_PLANT_ID AS csPlantId,
          CS_QTY AS csQty,
          CO_ParentId AS compId,
          CU_Name AS custName,
          CO_PartNo AS partNo,
          CO_PartName AS partName,
          DATE_FORMAT(CS_DATE, '%%d-%%m-%%Y') AS sdate,
          (CS_QTY - COALESCE(t.qty, 0)) AS aqty
        FROM scheduled_customer
        INNER JOIN customer ON CU_Id = CS_CUSTID
        INNER JOIN schedule_details ON SC_Id = CS_SCID
        INNER JOIN components ON CO_Id = SC_COMPID
        LEFT JOIN (
          SELECT SD_CSID, COALESCE(SUM(SD_LOTSIZE), 0) AS qty
          FROM scheduled_customerdispatch
          GROUP BY SD_CSID
        ) t ON t.SD_CSID = CS_ID
        WHERE CS_ID = %s
        """,
        (cs_id,),
    )
    if not row:
        raise ValueError("Schedule line not found")
    return {
        "csId": _int(row.get("csId")),
        "csPlantId": _int(row.get("csPlantId")),
        "csQty": _int(row.get("csQty")),
        "compId": _int(row.get("compId")),
        "custName": _str(row.get("custName")),
        "partNo": _str(row.get("partNo")),
        "partName": _str(row.get("partName")),
        "sdate": _str(row.get("sdate")),
        "aqty": _int(row.get("aqty")),
    }


def _normalize_lot_lines(raw_lines: Sequence[Any]) -> List[Dict[str, Any]]:
    lines: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_lines or []:
        if not isinstance(raw, dict):
            continue
        lot = _str(raw.get("lotNo") or raw.get("dlLotNo"))
        qty = _int(raw.get("qty") or raw.get("dlQty"))
        if not lot:
            continue
        key = lot.upper()
        if key in seen:
            raise ValueError(f"Duplicate lot {lot}")
        seen.add(key)
        if qty < 1:
            raise ValueError(f"Qty for {lot} must be at least 1")
        lines.append({"lotNo": lot, "qty": qty})
    if not lines:
        raise ValueError("Add at least one FG lot")
    return lines


def _available_for_lot(comp_id: int, plant_id: int, lot_no: str) -> int:
    data = list_fg_lots(comp_id, plant_id)
    for lot in data["lots"]:
        if str(lot["lotNo"]).upper() == lot_no.upper():
            return _int(lot["qtyNo"])
    return 0


def _extract_dispatch_scan(raw: str) -> Tuple[str, Optional[int], Optional[int]]:
    """Return (lot_no, qd_id|None, preferred_plant|None) from return QR or LN."""
    text = _str(raw)
    if not text:
        raise ValueError("Scan a return QR or LN lot number")

    ret = _RETURN_EMBED_RE.search(text) or _RETURN_BARE_RE.match(text)
    if ret:
        qd_id = _int(ret.group(1))
        if qd_id <= 0:
            raise ValueError("Invalid return QR")
        from .inward_dc import get_return_receipt

        receipt = get_return_receipt(qd_id)
        lot = _str(receipt.get("lotNo"))
        if not lot:
            raise ValueError(f"Return {qd_id} has no lot number")
        plant = _int(receipt.get("plantId")) or None
        return lot, qd_id, plant

    ln_m = _LN_EMBED_RE.search(text)
    if ln_m:
        parts = ln_m.group(1).split("/")
        lot = f"LN/{parts[1]}/{parts[2]}/{parts[3]}"
        return lot, None, _int(parts[1]) or None

    raise ValueError("Scan a return QR or LN/… lot number")


def _lookup_fg_lot(lot_no: str, plant_id: Optional[int] = None) -> Dict[str, Any]:
    """Find FG stock for a lot → parent compId, plant, qty, part labels."""
    lot = _str(lot_no)
    if not lot:
        raise ValueError("Missing lot number")

    stage_list = ",".join(str(s) for s in FG_STAGE_IDS)
    held_list = ",".join(str(s) for s in HELD_DISPATCH_STATUSES)
    params: List[Any] = [lot]
    plant_sql = ""
    if plant_id and _int(plant_id) > 0:
        plant_sql = " AND CT_PlantId = %s"
        params.append(_int(plant_id))

    row = fetch_one(
        f"""
        SELECT
          CT_CompId AS compId,
          CT_PlantId AS plantId,
          (
            SUM(CASE WHEN CT_Movement = 'I' THEN CT_QTY WHEN CT_Movement = 'O' THEN -CT_QTY END)
            - (COALESCE(MAX(t.qty), 0) + COALESCE(MAX(r.rqty), 0))
          ) AS qtyNo,
          co.CO_PartNo AS partNo,
          co.CO_PartName AS partName
        FROM comp_transaction
        INNER JOIN components co ON co.CO_Id = CT_CompId
        LEFT JOIN (
          SELECT SUM(DL_QTY) AS qty, DL_LotNo AS lotNo, CO_ParentId
          FROM scheduled_dispatchedLot
          INNER JOIN scheduled_customerdispatch ON SD_ID = DL_SDID
          INNER JOIN scheduled_customer ON SD_CSID = CS_Id
          INNER JOIN schedule_details ON SC_Id = CS_SCID
          INNER JOIN components ON CO_Id = SC_CompId
          WHERE SD_Status IN ({held_list})
          GROUP BY DL_LotNo, CO_ParentId
        ) t ON t.lotNo = CT_Lot_dc AND t.CO_ParentId = CT_CompId
        LEFT JOIN (
          SELECT SUM(RL_Qty) AS rqty, RL_LotNo AS rlotNo, CO_ParentId
          FROM return_dispatchedlot
          INNER JOIN return_customerdispatch ON RL_RCId = RC_ID
          INNER JOIN comp_dispatchreturn ON RC_DRID = DR_ID
          INNER JOIN components ON CO_Id = DR_CompId
          WHERE RC_Status IN ({held_list})
          GROUP BY RL_LotNo, CO_ParentId
        ) r ON r.rlotNo = CT_Lot_DC AND r.CO_ParentId = CT_CompId
        WHERE TRIM(CT_Lot_dc) = %s
          AND CT_NextStage IN ({stage_list})
          AND CT_Lot_DC IS NOT NULL
          {plant_sql}
        GROUP BY CT_CompId, CT_PlantId, co.CO_PartNo, co.CO_PartName
        HAVING qtyNo > 0
        ORDER BY qtyNo DESC
        LIMIT 1
        """,
        tuple(params),
    )
    if not row:
        # Retry without plant filter when the LN plant digit differs from FG plant.
        if plant_id and _int(plant_id) > 0:
            return _lookup_fg_lot(lot, None)
        raise ValueError(f"No FG stock for {lot}")
    return {
        "lotNo": lot,
        "compId": _int(row.get("compId")),
        "plantId": _int(row.get("plantId")),
        "qtyNo": _int(row.get("qtyNo")),
        "partNo": _str(row.get("partNo")),
        "partName": _str(row.get("partName")),
    }


def resolve_dispatch_lot(
    scan: Any,
    *,
    plant_id: Any = None,
    cs_id: Any = None,
) -> Dict[str, Any]:
    """Resolve return QR or LN to an FG lot and matching open schedule lines."""
    lot_no, qd_id, preferred_plant = _extract_dispatch_scan(str(scan or ""))
    plant = _int(plant_id) or preferred_plant

    cs = _int(cs_id)
    if cs > 0:
        line = _schedule_line(cs)
        plant = _int(line["csPlantId"])
        avail = _available_for_lot(_int(line["compId"]), plant, lot_no)
        if avail < 1:
            raise ValueError(
                f"{lot_no} has no FG qty for {line['partNo']} on this schedule line"
            )
        return {
            "lotNo": lot_no,
            "qtyNo": avail,
            "compId": _int(line["compId"]),
            "partNo": _str(line.get("partNo")),
            "partName": _str(line.get("partName")),
            "plantId": plant,
            "csId": cs,
            "qdId": qd_id,
            "matchingCsIds": [cs],
        }

    fg = _lookup_fg_lot(lot_no, plant)
    queue_plant = _int(plant_id) or _int(fg.get("plantId"))
    if queue_plant <= 0:
        raise ValueError("Choose a unit")
    queue = list_pre_dispatch(queue_plant, all_open=True)
    matching = [
        _int(it["csId"])
        for it in queue.get("items") or []
        if _int(it.get("compId")) == _int(fg["compId"]) and _int(it.get("csId")) > 0
    ]
    return {
        "lotNo": lot_no,
        "qtyNo": _int(fg.get("qtyNo")),
        "compId": _int(fg.get("compId")),
        "partNo": _str(fg.get("partNo")),
        "partName": _str(fg.get("partName")),
        "plantId": queue_plant,
        "qdId": qd_id,
        "matchingCsIds": matching,
    }


def submit_dispatch(
    *,
    cs_id: Any,
    no_cards: Any,
    control_no: Any = "",
    unit_wt: Any = "",
    short_supply_id: Any = 0,
    lots: Sequence[Any],
    user_id: Any,
) -> Dict[str, Any]:
    """Parity with ERP updateDispatchDate → updateDispatchDetails (SD_Status=2)."""
    cs = _int(cs_id)
    uid = _int(user_id)
    if cs <= 0:
        raise ValueError("Missing schedule line")
    if uid <= 0:
        raise ValueError("Not signed in")

    cards = _str(no_cards)
    if not cards:
        raise ValueError("No. of cards is required")
    if len(cards) > 100:
        raise ValueError("No. of cards is too long")

    control = _str(control_no)
    if len(control) > 45:
        raise ValueError("Control no is too long")
    unit = _str(unit_wt)
    if len(unit) > 45:
        raise ValueError("Unit weight is too long")

    line = _schedule_line(cs)
    remaining = _int(line["aqty"])
    if remaining < 1:
        raise ValueError("Nothing left to dispatch on this schedule line")

    lot_lines = _normalize_lot_lines(lots)
    total = sum(x["qty"] for x in lot_lines)
    if total > remaining:
        raise ValueError(
            f"Total qty ({total}) cannot be greater than remaining requested qty ({remaining})"
        )

    ss_id = _int(short_supply_id)
    if total < remaining:
        if ss_id <= 0:
            raise ValueError("Short supply reason is required when qty is less than requested")
    else:
        ss_id = 0

    plant_id = _int(line["csPlantId"])
    comp_id = _int(line["compId"])
    for lot in lot_lines:
        avail = _available_for_lot(comp_id, plant_id, lot["lotNo"])
        if lot["qty"] > avail:
            raise ValueError(
                f"Qty for {lot['lotNo']} ({lot['qty']}) exceeds available ({avail})"
            )

    with get_cursor() as cur:
        cur.execute(
            """
            INSERT INTO scheduled_customerdispatch (
              SD_CSID, SD_LOTSIZE, SD_NO_CARDS, SD_CONTROLNO, SD_UNITWT,
              SD_STATUS, SD_SSID, SD_LASTUPDATEDBY
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                cs,
                total,
                cards,
                control or None,
                unit or None,
                SD_STATUS_PRE_DISPATCH,
                ss_id,
                uid,
            ),
        )
        sd_id = int(cur.lastrowid or 0)
        if sd_id <= 0:
            raise RuntimeError("Failed to create dispatch header")

        for lot in lot_lines:
            cur.execute(
                """
                INSERT INTO scheduled_dispatchedlot (
                  DL_SDID, DL_LOTNO, DL_QTY, DL_ACTIVEYN
                ) VALUES (%s, %s, %s, 'Y')
                """,
                (sd_id, lot["lotNo"], lot["qty"]),
            )

    return {
        "sdId": sd_id,
        "csId": cs,
        "lotSize": total,
        "status": SD_STATUS_PRE_DISPATCH,
        "statusLabel": "Pre Dispatch",
        "message": "Dispatch details updated — moved to PDIR.",
        "lots": lot_lines,
    }


def submit_short_supply(
    *,
    cs_id: Any,
    short_supply_id: Any,
    user_id: Any,
) -> Dict[str, Any]:
    """Parity with ERP updateShortSupply (SD_Status=1, SD_NO_CARDS='0')."""
    cs = _int(cs_id)
    uid = _int(user_id)
    ss_id = _int(short_supply_id)
    if cs <= 0:
        raise ValueError("Missing schedule line")
    if uid <= 0:
        raise ValueError("Not signed in")
    if ss_id <= 0:
        raise ValueError("Short supply reason is required")

    _schedule_line(cs)  # ensure exists

    sd_id = execute_insert(
        """
        INSERT INTO scheduled_customerdispatch (
          SD_CSID, SD_LOTSIZE, SD_NO_CARDS, SD_STATUS, SD_SSID, SD_LASTUPDATEDBY
        ) VALUES (%s, 0, '0', %s, %s, %s)
        """,
        (cs, SD_STATUS_SCHEDULED, ss_id, uid),
    )
    if sd_id <= 0:
        raise RuntimeError("Failed to record short supply")

    reason = next((n for i, n in SHORT_SUPPLY_REASONS if i == ss_id), "")
    row = fetch_one(
        "SELECT TRIM(SS_NAME) AS name FROM schedule_shortsupplylu WHERE SS_ID = %s",
        (ss_id,),
    )
    if row and row.get("name"):
        reason = _str(row["name"])

    return {
        "sdId": sd_id,
        "csId": cs,
        "status": SD_STATUS_SCHEDULED,
        "statusLabel": "Scheduled",
        "shortSupplyId": ss_id,
        "shortSupplyReason": reason,
        "message": "Short supply recorded.",
    }
