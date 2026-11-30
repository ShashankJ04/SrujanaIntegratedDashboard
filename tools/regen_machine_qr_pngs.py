"""Temporary: regenerate machine QR PNGs into qr-codes/ from dpr_machine_qr.

Hard-codes shop-floor base URL to http://192.168.43.104:8587/
(scan payload: http://192.168.43.104:8587/machine/<qr_token>).

Usage (from project root):
  python tools/regen_machine_qr_pngs.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Fixed shop-floor host for this one-off reprint.
BASE_URL = "http://192.168.43.104:8587"


def main() -> int:
    os.chdir(ROOT)

    from backend.app import create_app
    from backend.db import fetch_all
    from backend.models import (
        _machine_label_for_id,
        get_dpr_qr_storage_dir,
        write_dpr_machine_qr_png,
    )

    app = create_app()
    with app.app_context():
        try:
            rows = fetch_all(
                """
                SELECT machine_id, qr_token, png_filename
                FROM dpr_machine_qr
                WHERE qr_token IS NOT NULL AND TRIM(qr_token) <> ''
                ORDER BY machine_id
                """
            )
        except Exception as exc:
            print(f"Failed to read dpr_machine_qr: {exc}")
            return 1

        if not rows:
            print("No rows in dpr_machine_qr.")
            return 0

        out_dir = get_dpr_qr_storage_dir()
        out_dir.mkdir(parents=True, exist_ok=True)
        print(f"Writing {len(rows)} PNG(s) to {out_dir}")
        print(f"Base URL: {BASE_URL}/machine/<token>")

        ok = 0
        for row in rows:
            mid = str(row.get("machine_id") or "").strip()
            token = str(row.get("qr_token") or "").strip()
            if not mid or not token:
                continue
            png_fn = os.path.basename(str(row.get("png_filename") or "").strip()) or f"{token}.png"
            scan_url = f"{BASE_URL}/machine/{token}"
            label = _machine_label_for_id(mid)
            fp = out_dir / png_fn
            try:
                write_dpr_machine_qr_png(fp, scan_url, label)
            except Exception as exc:
                print(f"  FAIL {mid}: {exc}")
                continue
            ok += 1
            print(f"  OK  {mid}  {label!r}  -> {fp.name}")
            print(f"       {scan_url}")

        print(f"Done: {ok}/{len(rows)} written.")
        return 0 if ok == len(rows) else 2


if __name__ == "__main__":
    raise SystemExit(main())
