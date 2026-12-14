"""Compare shop-floor schedule dispatch writes vs ERP updateDispatchDate / updateShortSupply.

Creates a disposable pre-dispatch (SD_Status=2) with one FG lot line, asserts header/lots,
cleans up. Optionally checks short-supply insert (SD_Status=1).

ERP write path (DispatchServiceImpl):
  updateDispatchDetails → scheduled_customerdispatch SD_Status=2 + scheduled_dispatchedlot
  updateShortSupply     → scheduled_customerdispatch SD_Status=1, SD_NO_CARDS='0'

Usage:
  python tools/schedule_dispatch_erp_parity_check.py
"""

from __future__ import annotations

import sys
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app
from backend.db import execute, fetch_all, fetch_one
from backend.schedule_dispatch import (
    SD_STATUS_PRE_DISPATCH,
    SD_STATUS_SCHEDULED,
    list_fg_lots,
    list_pre_dispatch,
    submit_dispatch,
    submit_short_supply,
)


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _pick_queue_row() -> Optional[Dict[str, Any]]:
    for plant in (2, 1):
        data = list_pre_dispatch(plant)
        for it in data.get("items") or []:
            lots = list_fg_lots(it["compId"], it["csPlantId"]).get("lots") or []
            if lots and int(it.get("aqty") or 0) >= 1:
                return {"item": it, "lot": lots[0]}
    return None


def _cleanup(sd_ids: List[int]) -> None:
    for sd_id in sd_ids:
        if sd_id <= 0:
            continue
        execute("DELETE FROM scheduled_dispatchedlot WHERE DL_SDID = %s", (sd_id,))
        execute("DELETE FROM scheduled_customerdispatch WHERE SD_ID = %s", (sd_id,))


def main() -> int:
    fails = Failures()
    created: List[int] = []
    app = create_app()
    with app.app_context():
        print("Schedule dispatch ERP parity")
        pick = _pick_queue_row()
        if not pick:
            print("  SKIP no open schedule line with FG lots — cannot run write check")
            return 0

        item = pick["item"]
        lot = pick["lot"]
        qty = min(1, int(lot["qtyNo"]), int(item["aqty"]))
        print(
            f"  Using csId={item['csId']} part={item['partNo']} lot={lot['lotNo']} qty={qty}"
        )

        try:
            result = submit_dispatch(
                cs_id=item["csId"],
                no_cards="1",
                control_no="PARITY",
                unit_wt="0.1",
                short_supply_id=1 if qty < int(item["aqty"]) else 0,
                lots=[{"lotNo": lot["lotNo"], "qty": qty}],
                user_id=43,
            )
            sd_id = int(result["sdId"])
            created.append(sd_id)

            hdr = fetch_one(
                """
                SELECT SD_ID, SD_CSID, SD_LOTSIZE, SD_NO_CARDS, SD_CONTROLNO, SD_UNITWT,
                       SD_STATUS, SD_SSID, SD_LASTUPDATEDBY
                FROM scheduled_customerdispatch WHERE SD_ID = %s
                """,
                (sd_id,),
            )
            fails.check(bool(hdr), "header row exists")
            if hdr:
                fails.check(int(hdr["SD_STATUS"]) == SD_STATUS_PRE_DISPATCH, "SD_Status=2 Pre Dispatch")
                fails.check(int(hdr["SD_CSID"]) == int(item["csId"]), "SD_CSID matches schedule")
                fails.check(int(hdr["SD_LOTSIZE"]) == qty, "SD_LOTSIZE = sum of lots")
                fails.check(str(hdr["SD_NO_CARDS"]) == "1", "SD_NO_CARDS set")
                fails.check(str(hdr.get("SD_CONTROLNO") or "") == "PARITY", "SD_CONTROLNO set")
                fails.check(int(hdr["SD_LASTUPDATEDBY"]) == 43, "SD_LASTUPDATEDBY set")

            lots = fetch_all(
                """
                SELECT DL_LOTNO, DL_QTY, DL_ACTIVEYN, DL_SDID
                FROM scheduled_dispatchedlot WHERE DL_SDID = %s
                """,
                (sd_id,),
            )
            fails.check(len(lots) == 1, "one lot line")
            if lots:
                fails.check(str(lots[0]["DL_LOTNO"]) == lot["lotNo"], "DL_LOTNO matches")
                fails.check(int(lots[0]["DL_QTY"]) == qty, "DL_QTY matches")
                fails.check(str(lots[0]["DL_ACTIVEYN"]) == "Y", "DL_ACTIVEYN=Y")

            # Short supply on same cs if remaining still > 0 after our tiny dispatch
            rem = fetch_one(
                """
                SELECT (CS_QTY - COALESCE(SUM(SD_LOTSIZE),0)) AS aqty
                FROM scheduled_customer
                LEFT JOIN scheduled_customerdispatch ON SD_CSID = CS_ID
                WHERE CS_ID = %s
                GROUP BY CS_ID, CS_QTY
                """,
                (item["csId"],),
            )
            if rem and int(rem.get("aqty") or 0) > 0:
                ss = submit_short_supply(cs_id=item["csId"], short_supply_id=2, user_id=43)
                created.append(int(ss["sdId"]))
                sh = fetch_one(
                    "SELECT SD_STATUS, SD_NO_CARDS, SD_LOTSIZE, SD_SSID FROM scheduled_customerdispatch WHERE SD_ID=%s",
                    (ss["sdId"],),
                )
                fails.check(bool(sh), "short-supply header exists")
                if sh:
                    fails.check(int(sh["SD_STATUS"]) == SD_STATUS_SCHEDULED, "short SD_Status=1")
                    fails.check(str(sh["SD_NO_CARDS"]) == "0", "short SD_NO_CARDS=0")
                    fails.check(int(sh["SD_LOTSIZE"]) == 0, "short SD_LOTSIZE=0")
                    fails.check(int(sh["SD_SSID"]) == 2, "short SD_SSID set")

        except Exception:
            traceback.print_exc()
            fails.append("exception during submit")
        finally:
            _cleanup(created)
            print("  cleaned", created)

    if fails:
        print(f"\nFAILED {len(fails)}")
        for m in fails:
            print(" -", m)
        return 1
    print("\nPASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
