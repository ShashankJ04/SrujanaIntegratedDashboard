# Laser welding finish chain (Stitch)

Project: [Laser welding — Finish chain](https://stitch.withgoogle.com/projects/6954093428434995875) `6954093428434995875`  
Theme: Floorboard shop-floor — primary `#C4511A`, canvas `#EBE6DC`, IBM Plex Sans / IBM Plex Mono  
Design system: `assets/17318974079559097290`

The live finish sheet used to dump quantity, every BOM child, parent QA/scrap, and time onto one card. The redesign asks one question per card, in order.

| Screen | Stitch id | Role |
|--------|-----------|------|
| Step 1 · Qty | `ad34087708744f67a0e2e655919da077` | How many from this bin, big stepper, Use all / Half |
| Step 2 · Part 1 of 2 | `41200be4e0d849ceae4bf8e8acc7d2a0` | One manufactured child: used qty, All OK vs some QA/scrap |
| Step 2 · Part 2 of 2 | `c86e6e8ad7e34152a1a3a14347117ce0` | Bought-out lot as tappable cards, used qty, scrap |
| Step 3 · Quality | `87d4042298234da08ad8b603abd2bc5b` | Parent All OK vs some QA/scrap, live split |
| Step 4 · Time | `32c07362ff8b4541954b70bd45129b4d` | Hours / minutes prefilled, overtime toggle |
| Step 5 · Review and save | `1954767a86964ad190735ed64a2a253a` | Tappable summary cards, Save |

Screenshots:

- `docs/references/stitch/lw-finish-step1-qty.png`
- `docs/references/stitch/lw-finish-step2-part1.png`
- `docs/references/stitch/lw-finish-step2-part2.png`
- `docs/references/stitch/lw-finish-step3-quality.png`
- `docs/references/stitch/lw-finish-step4-time.png`
- `docs/references/stitch/lw-finish-step5-review.png`

Implemented in `templates/lw_floor.html`, `static/css/lw-floor.css`, `static/js/lw_floor.js`.
