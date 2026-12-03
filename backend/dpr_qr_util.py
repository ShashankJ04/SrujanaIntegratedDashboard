"""DPR machine QR public URLs — no warehouse/receiver coupling."""

from __future__ import annotations

import os
import socket
from typing import Any


def detect_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def get_machine_ip_for_qr(config: Any) -> str:
    """`MACHINE_IP` env / Flask config; else LAN IP (same idea as shop-floor default)."""
    h = ""
    try:
        h = str(config.get("MACHINE_IP", "") or "").strip()
    except Exception:
        pass
    if h:
        return h
    raw = os.environ.get("MACHINE_IP", "").strip()
    if raw:
        return raw
    return detect_lan_ip()


def get_app_port_for_qr(config: Any) -> int:
    try:
        return int(config.get("APP_PORT", 5000))
    except (TypeError, ValueError):
        try:
            return int(os.environ.get("APP_PORT", os.environ.get("PORT", "5000")))
        except (TypeError, ValueError):
            return 5000


def build_bin_scan_url(config: Any, qr_token: str) -> str:
    """Encoded in a bin tag QR, e.g. http://192.168.29.193:5000/bin/<token>.

    Printed codes stay on HTTP; the app redirects machine opens to HTTPS when needed.
    """
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    tok = str(qr_token or "").strip()
    return f"http://{host}:{port}/bin/{tok}"


def decode_qr_text(data: bytes) -> str:
    """First QR payload in a photo, or "" when the picture has no code.

    Phone shots include the bin and the label, not just the tag. zxing-cpp
    finds the code in that scene in one pass.
    """
    try:
        import zxingcpp
    except ImportError as exc:
        raise RuntimeError("QR reader is not installed") from exc
    from io import BytesIO

    from PIL import Image, ImageOps

    try:
        img = ImageOps.exif_transpose(Image.open(BytesIO(data)))
        img = img.convert("RGB")
    except Exception as exc:
        raise ValueError("Could not read that photo.") from exc
    results = zxingcpp.read_barcodes(img, formats=zxingcpp.BarcodeFormat.QRCode)
    texts = [str(result.text or "").strip() for result in results]
    texts = [text for text in texts if text]
    for text in texts:
        if "/dc/" in text or text.upper().startswith("DC/"):
            return text
    for text in texts:
        if "/bin/" in text:
            return text
    return texts[0] if texts else ""


def build_dpr_machine_scan_url(config: Any, qr_token: str) -> str:
    """Encoded in printed QR, e.g. http://192.168.29.193:5000/machine/<qr_token>.

    Same HTTP payload as existing printed codes — no reprint required.
    """
    host = get_machine_ip_for_qr(config)
    port = get_app_port_for_qr(config)
    tok = str(qr_token or "").strip()
    return f"http://{host}:{port}/machine/{tok}"
