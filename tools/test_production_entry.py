"""Extensive checks for dpr_daily_review.production_entry_qty.

Covers:
  1) Schema column present
  2) list_dpr_rows exposes productionEntryQty
  3) _sync_dpr_produced updates production_entry_qty only (preserves produced_qty)
  4) Soft-key sync path (no review_id) same behavior
  5) Re-sync after second posted card sums correctly
  6) Upsert / save path does not clear production_entry_qty
  7) Insert path when no DPR row exists (non-OT) creates production_entry_qty

Usage:
  python tools/test_production_entry.py
"""
from __future__ import annotations

import sys
import traceback
import uuid
from datetime import date
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")

from backend.app import create_app
from backend.bin_cards import _posted_total_qty_sql, _sync_dpr_produced
from backend.db import fetch_all, fetch_one, get_cursor
from backend.models import list_dpr_rows, upsert_dpr_row


class Failures(list):
    def check(self, ok: bool, msg: str) -> None:
        if ok:
            print("  OK ", msg)
        else:
            print("  FAIL", msg)
            self.append(msg)


def _cleanup_review(review_id: Optional[int]) -> None:
    if not review_id:
        return
    try:
        with get_cursor() as cursor:
            cursor.execute("DELETE FROM dpr_bin_cards WHERE review_id = %s", (review_id,))
            cursor.execute("DELETE FROM dpr_daily_review WHERE id = %s", (review_id,))
    except Exception:
        pass


def _cleanup_soft(
    review_date: str,
    machine_id: str,
    part_no: str,
    shift_code: str,
) -> None:
    try:
        with get_cursor() as cursor:
            cursor.execute(
                """
                DELETE FROM dpr_bin_cards
                WHERE production_date = %s AND machine_id = %s AND part_no = %s
                  AND shift_code = %s AND ot_flag = 'N'
                """,
                (review_date, machine_id, part_no, shift_code),
            )
            cursor.execute(
                """
                DELETE FROM dpr_daily_review
                WHERE review_date = %s AND machine_id = %s AND part_no = %s
                  AND shift_code = %s AND ot_flag = 'N'
                """,
                (review_date, machine_id, part_no, shift_code),
            )
    except Exception:
        pass


def _insert_posted_card(
    cursor: Any,
    *,
    review_id: Optional[int],
    production_date: str,
    machine_id: str,
    part_no: str,
    shift_code: str,
    produced_qty: float,
    sf_reject_nos: float = 0,
    wastage_nos: float = 0,
) -> int:
    tok = f"pe-test-{uuid.uuid4().hex[:20]}"
    cursor.execute(
        """
        INSERT INTO dpr_bin_cards
            (qr_token, status, production_date, machine_id, op_id, part_no, shift_code, ot_flag,
             review_id, produced_qty, sf_reject_nos, wastage_nos, bins_count, machine_qty,
             created_by, posted_by, posted_at)
        VALUES
            (%s, 'posted', %s, %s, 43, %s, %s, 'N',
             %s, %s, %s, %s, 1, %s,
             43, 43, NOW())
        """,
        (
            tok,
            production_date,
            machine_id,
            part_no,
            shift_code,
            review_id,
            produced_qty,
            sf_reject_nos,
            wastage_nos,
            produced_qty,
        ),
    )
    cursor.execute("SELECT LAST_INSERT_ID() AS id")
    return int((cursor.fetchone() or {}).get("id") or 0)


def main() -> int:
    f = Failures()
    app = create_app()
    created_ids: List[int] = []
    soft_keys: List[tuple] = []

    with app.app_context():
        print("\n[1] Schema")
        cols = fetch_all(
            """
            SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE,
                   COLUMN_DEFAULT, ORDINAL_POSITION
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME = 'dpr_daily_review'
              AND COLUMN_NAME IN ('produced_qty', 'production_entry_qty')
            ORDER BY ORDINAL_POSITION
            """
        )
        names = {str(c["COLUMN_NAME"]) for c in cols}
        f.check("produced_qty" in names, "produced_qty column exists")
        f.check("production_entry_qty" in names, "production_entry_qty column exists")
        pe = next((c for c in cols if c["COLUMN_NAME"] == "production_entry_qty"), None)
        if pe:
            f.check("decimal" in str(pe["COLUMN_TYPE"]).lower(), f"type={pe['COLUMN_TYPE']}")
            f.check(str(pe["IS_NULLABLE"]).upper() == "YES", "production_entry_qty nullable")
            prod = next(c for c in cols if c["COLUMN_NAME"] == "produced_qty")
            f.check(
                int(pe["ORDINAL_POSITION"]) == int(prod["ORDINAL_POSITION"]) + 1,
                "production_entry_qty sits after produced_qty",
            )

        # Unique disposable keys — avoid colliding with live floor data.
        tag = uuid.uuid4().hex[:8]
        review_date = date.today().isoformat()
        machine_id = f"PE-TEST-{tag}"
        part_no = f"PE-PART-{tag}"
        shift_code = "1"
        soft_keys.append((review_date, machine_id, part_no, shift_code))

        print("\n[2] Seed DPR row with manual produced_qty=8")
        review_id = upsert_dpr_row(
            review_date=review_date,
            machine_id=machine_id,
            part_no=part_no,
            planned_qty=50,
            produced_qty=8,
            remarks="production_entry test",
            updated_by="pe-test",
            shift_code=shift_code,
            ot_flag="N",
            update_status_ot=False,
        )
        created_ids.append(int(review_id))
        f.check(int(review_id) > 0, f"review_id={review_id}")
        row0 = fetch_one(
            """
            SELECT planned_qty, produced_qty, production_entry_qty
            FROM dpr_daily_review WHERE id=%s
            """,
            (review_id,),
        )
        f.check(float(row0["planned_qty"]) == 50, "planned=50")
        f.check(float(row0["produced_qty"]) == 8, "produced=8")
        f.check(row0["production_entry_qty"] is None, "production_entry starts NULL")

        print("\n[3] list_dpr_rows exposes productionEntryQty")
        listed = list_dpr_rows(review_date, shift_code)
        hit = next((r for r in listed if r.get("id") == review_id), None)
        f.check(hit is not None, "row present in list_dpr_rows")
        if hit:
            f.check("productionEntryQty" in hit, "key productionEntryQty present")
            f.check(hit.get("productionEntryQty") is None, "API null before sync")
            f.check(hit.get("producedQty") == 8.0, "API producedQty=8")

        print("\n[4] Sync via review_id after one posted card (5+1+1=7)")
        with get_cursor() as cursor:
            card1 = _insert_posted_card(
                cursor,
                review_id=review_id,
                production_date=review_date,
                machine_id=machine_id,
                part_no=part_no,
                shift_code=shift_code,
                produced_qty=5,
                sf_reject_nos=1,
                wastage_nos=1,
            )
            f.check(card1 > 0, f"posted card1 id={card1}")
            _sync_dpr_produced(
                cursor,
                review_date,
                machine_id,
                part_no,
                43,
                None,
                "pe-test",
                shift_code,
                "N",
                review_id=review_id,
            )
        row1 = fetch_one(
            "SELECT produced_qty, production_entry_qty FROM dpr_daily_review WHERE id=%s",
            (review_id,),
        )
        f.check(float(row1["produced_qty"]) == 8, "produced_qty still 8 after sync")
        f.check(float(row1["production_entry_qty"]) == 7, "production_entry_qty=7")

        listed2 = list_dpr_rows(review_date, shift_code)
        hit2 = next((r for r in listed2 if r.get("id") == review_id), None)
        f.check(hit2 and hit2.get("productionEntryQty") == 7.0, "API productionEntryQty=7")
        f.check(hit2 and hit2.get("producedQty") == 8.0, "API producedQty still 8")

        print("\n[5] Second posted card — sum becomes 7+4=11")
        with get_cursor() as cursor:
            card2 = _insert_posted_card(
                cursor,
                review_id=review_id,
                production_date=review_date,
                machine_id=machine_id,
                part_no=part_no,
                shift_code=shift_code,
                produced_qty=4,
                sf_reject_nos=0,
                wastage_nos=0,
            )
            f.check(card2 > 0, f"posted card2 id={card2}")
            _sync_dpr_produced(
                cursor,
                review_date,
                machine_id,
                part_no,
                43,
                None,
                "pe-test",
                shift_code,
                "N",
                review_id=review_id,
            )
        row2 = fetch_one(
            "SELECT produced_qty, production_entry_qty FROM dpr_daily_review WHERE id=%s",
            (review_id,),
        )
        f.check(float(row2["produced_qty"]) == 8, "produced_qty still 8 after 2nd sync")
        f.check(float(row2["production_entry_qty"]) == 11, "production_entry_qty=11")

        # Cross-check against SQL helper used in production.
        summed = fetch_one(
            f"""
            SELECT {_posted_total_qty_sql()} AS qty
            FROM dpr_bin_cards
            WHERE status='posted' AND review_id=%s
            """,
            (review_id,),
        )
        f.check(float(summed["qty"]) == 11, "helper SQL sum matches 11")

        print("\n[6] upsert_dpr_row must not wipe production_entry_qty")
        upsert_dpr_row(
            review_date=review_date,
            machine_id=machine_id,
            part_no=part_no,
            planned_qty=55,
            produced_qty=9,
            remarks="after manual edit",
            updated_by="pe-test",
            row_id=review_id,
            shift_code=shift_code,
            ot_flag="N",
            update_status_ot=False,
        )
        row3 = fetch_one(
            """
            SELECT planned_qty, produced_qty, production_entry_qty
            FROM dpr_daily_review WHERE id=%s
            """,
            (review_id,),
        )
        f.check(float(row3["planned_qty"]) == 55, "planned updated to 55")
        f.check(float(row3["produced_qty"]) == 9, "produced updated to 9")
        f.check(float(row3["production_entry_qty"]) == 11, "production_entry preserved at 11")

        print("\n[7] Soft-key sync (stale/missing review_id path)")
        machine_b = f"PE-SOFT-{tag}"
        part_b = f"PE-SOFTPART-{tag}"
        soft_keys.append((review_date, machine_b, part_b, shift_code))
        review_b = upsert_dpr_row(
            review_date=review_date,
            machine_id=machine_b,
            part_no=part_b,
            planned_qty=20,
            produced_qty=3,
            remarks="soft-key sync test",
            updated_by="pe-test",
            shift_code=shift_code,
            ot_flag="N",
            update_status_ot=False,
        )
        created_ids.append(int(review_b))
        with get_cursor() as cursor:
            # Card intentionally has NULL review_id → soft-key match
            _insert_posted_card(
                cursor,
                review_id=None,
                production_date=review_date,
                machine_id=machine_b,
                part_no=part_b,
                shift_code=shift_code,
                produced_qty=2,
                sf_reject_nos=1,
                wastage_nos=0,
            )
            _sync_dpr_produced(
                cursor,
                review_date,
                machine_b,
                part_b,
                43,
                None,
                "pe-test",
                shift_code,
                "N",
                review_id=None,
            )
        row_soft = fetch_one(
            "SELECT produced_qty, production_entry_qty FROM dpr_daily_review WHERE id=%s",
            (review_b,),
        )
        f.check(float(row_soft["produced_qty"]) == 3, "soft-key: produced stays 3")
        f.check(float(row_soft["production_entry_qty"]) == 3, "soft-key: entry=3 (2+1)")

        print("\n[8] Insert path when no DPR row exists")
        machine_c = f"PE-INS-{tag}"
        part_c = f"PE-INSPART-{tag}"
        soft_keys.append((review_date, machine_c, part_c, shift_code))
        with get_cursor() as cursor:
            _insert_posted_card(
                cursor,
                review_id=None,
                production_date=review_date,
                machine_id=machine_c,
                part_no=part_c,
                shift_code=shift_code,
                produced_qty=6,
                sf_reject_nos=0,
                wastage_nos=2,
            )
            _sync_dpr_produced(
                cursor,
                review_date,
                machine_c,
                part_c,
                43,
                None,
                "pe-test",
                shift_code,
                "N",
                review_id=None,
            )
        row_ins = fetch_one(
            """
            SELECT id, planned_qty, produced_qty, production_entry_qty
            FROM dpr_daily_review
            WHERE review_date=%s AND machine_id=%s AND part_no=%s
              AND shift_code=%s AND ot_flag='N'
            LIMIT 1
            """,
            (review_date, machine_c, part_c, shift_code),
        )
        f.check(row_ins is not None, "insert path created review row")
        if row_ins:
            created_ids.append(int(row_ins["id"]))
            f.check(float(row_ins["planned_qty"] or 0) == 0, "insert planned=0")
            f.check(row_ins["produced_qty"] is None, "insert produced_qty NULL")
            f.check(float(row_ins["production_entry_qty"]) == 8, "insert entry=8 (6+2)")

        print("\n[9] OT sync must not invent OT row")
        machine_ot = f"PE-OT-{tag}"
        part_ot = f"PE-OTPART-{tag}"
        soft_keys.append((review_date, machine_ot, part_ot, shift_code))
        with get_cursor() as cursor:
            cursor.execute(
                """
                INSERT INTO dpr_bin_cards
                    (qr_token, status, production_date, machine_id, op_id, part_no, shift_code, ot_flag,
                     produced_qty, sf_reject_nos, wastage_nos, bins_count, machine_qty,
                     created_by, posted_by, posted_at)
                VALUES
                    (%s, 'posted', %s, %s, 43, %s, %s, 'Y',
                     10, 0, 0, 1, 10,
                     43, 43, NOW())
                """,
                (f"pe-ot-{uuid.uuid4().hex[:16]}", review_date, machine_ot, part_ot, shift_code),
            )
            _sync_dpr_produced(
                cursor,
                review_date,
                machine_ot,
                part_ot,
                43,
                None,
                "pe-test",
                shift_code,
                "Y",
                review_id=None,
            )
        ot_row = fetch_one(
            """
            SELECT id FROM dpr_daily_review
            WHERE review_date=%s AND machine_id=%s AND part_no=%s
              AND shift_code=%s AND ot_flag='Y'
            LIMIT 1
            """,
            (review_date, machine_ot, part_ot, shift_code),
        )
        f.check(ot_row is None, "OT sync did not invent a DPR OT row")

        print("\n[cleanup]")
        for rid in created_ids:
            _cleanup_review(rid)
        for key in soft_keys:
            _cleanup_soft(*key)
        # leftover OT cards
        with get_cursor() as cursor:
            cursor.execute(
                """
                DELETE FROM dpr_bin_cards
                WHERE machine_id LIKE %s OR machine_id LIKE %s
                   OR machine_id LIKE %s OR machine_id LIKE %s
                """,
                (f"PE-TEST-{tag}", f"PE-SOFT-{tag}", f"PE-INS-{tag}", f"PE-OT-{tag}"),
            )
        print("  cleaned disposable rows")

    print("\n==== SUMMARY ====")
    if f:
        print(f"{len(f)} failure(s):")
        for msg in f:
            print(" -", msg)
        return 1
    print("All checks passed.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(2)
