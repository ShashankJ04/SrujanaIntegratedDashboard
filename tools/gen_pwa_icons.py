"""Regenerate crisp PWA icons from the SE horizontal-bar mark."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "static" / "icons"

BG = (15, 39, 68, 255)  # #0f2744
BAR = (120, 190, 255, 255)


def draw_mark(size: int, bg=BG, bar=BAR, pad_ratio: float = 0.18) -> Image.Image:
    img = Image.new("RGBA", (size, size), bg)
    draw = ImageDraw.Draw(img)
    pad = int(size * pad_ratio)
    x0, y0 = pad, pad
    x1, y1 = size - pad, size - pad
    w = x1 - x0
    h = y1 - y0

    n = 9
    gap = max(1, int(h * 0.045))
    bar_h = max(2, (h - gap * (n - 1)) // n)
    used = n * bar_h + (n - 1) * gap
    y = y0 + (h - used) // 2
    short_right = 0.82
    short_left = 0.82

    for i in range(n):
        top = y + i * (bar_h + gap)
        bottom = top + bar_h
        left, right = x0, x1
        if i == 3:
            right = x0 + int(w * short_right)
        elif i == 6:
            left = x1 - int(w * short_left)
        rad = max(1, bar_h // 3)
        draw.rounded_rectangle([left, top, right, bottom], radius=rad, fill=bar)
    return img


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    any_512 = draw_mark(512, pad_ratio=0.20)
    any_192 = any_512.resize((192, 192), Image.Resampling.LANCZOS)
    any_180 = any_512.resize((180, 180), Image.Resampling.LANCZOS)
    mask_512 = draw_mark(512, pad_ratio=0.22)
    mask_192 = mask_512.resize((192, 192), Image.Resampling.LANCZOS)

    any_512.save(OUT / "icon-512.png", optimize=True)
    any_192.save(OUT / "icon-192.png", optimize=True)
    any_180.save(OUT / "apple-touch-icon.png", optimize=True)
    mask_512.save(OUT / "icon-512-maskable.png", optimize=True)
    mask_192.save(OUT / "icon-192-maskable.png", optimize=True)
    print("Wrote icons to", OUT)


if __name__ == "__main__":
    main()
