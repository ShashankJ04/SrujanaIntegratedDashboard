# Laser welding floor UI (Stitch)

Project: [Laser welding — Floor UI](https://stitch.withgoogle.com/projects/4980403140232901502) `4980403140232901502`  
Phone theme: Floorboard — primary `#C4511A`, canvas `#EBE6DC`, IBM Plex Sans  
Desktop theme: Precision Industrial — primary `#1D4ED8`, canvas `#EEF2F7`  
Phone design system: `assets/2710422035521521114`  
Desktop design system: `assets/8447657619116520439`

Workflow is unchanged: scan badge, scan QA tag, staged start, staged finish, save. These screens only rearrange chrome, cards, and the start/finish sheets.

| Screen | Stitch id | Role |
|--------|-----------|------|
| Queue (mobile) | `728b59aa5de8412dab462fcd2587cf15` | Running / Done, Day / Month, quieter running card, Scan badge bar |
| Start · Machine (mobile) | `79b3cebaa8e2474084130194f6a54035` | Which machine, radio rows, Cancel / Next |
| Start · Parts (mobile) | `f4417cfa95c144c883c2fe50a1051d88` | Assembly header only, machine memory, bin qty, Scan on unscanned parts |
| Finish · Qty (mobile) | `533eb7d4902e4505ac7f8765686d71b7` | One question, big stepper |
| Empty bin (mobile) | `b3780499ea7e450fb04a0ed24077820f` | Empty state only, OK |
| Station idle (desktop) | `3da7c585482346b4bfcde57ac9dbd002` | Dual pane, Scan your badge |
| Start · Parts (desktop) | `1272a07df71347a09847b44ff408df53` | Start step in the right pane |
| Running detail (desktop) | `3c1bf764d1a1421facd29299c43e5b69` | Identity + facts first, quieter QA history, Complete |

Screenshots:

- `docs/references/stitch/lw-stitch-mobile-queue.png`
- `docs/references/stitch/lw-stitch-mobile-machine.png`
- `docs/references/stitch/lw-stitch-mobile-start-parts.png`
- `docs/references/stitch/lw-stitch-mobile-finish-qty.png`
- `docs/references/stitch/lw-stitch-mobile-empty.png`
- `docs/references/stitch/lw-stitch-desktop-idle.png`
- `docs/references/stitch/lw-stitch-desktop-start-parts.png`
- `docs/references/stitch/lw-stitch-desktop-detail.png`

Implemented in `templates/lw_floor.html`, `static/css/lw-floor.css`, `static/js/lw_floor.js`.
