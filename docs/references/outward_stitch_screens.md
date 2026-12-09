# Outward Stitch screens (Precision Industrial Operations)

Project: Mobile Native Card Redesign `8258434545239358481`  
Theme: Precision Industrial — primary `#1D4ED8`, canvas `#F8FAFC`, Titillium Web / PT Sans / Spline Sans Mono

| Screen | Stitch id | Role |
|--------|-----------|------|
| Outward DC — Queue & Search | `node_17936729514820832005` | Segmented module switcher + icon Home/Logout, compact search, Drafts/Posted, day/month, DC cards, full-width New DC (`static/stitch-ref/outward-queue-search.html`) |
| Outward DC — New Delivery Challan | `node_7708640759310962429` | Bottom sheet: date + 2-col plants + supplier |
| Outward DC — Draft Builder | `node_11125901848246185806` | Back header (no module tabs), guide strip, DC summary card, empty lines + Scan CTA, Create DC footer |
| Outward DC — Lot Line Editor | `node_5670343395871424576` | Op+avail row, qty stepper highlight, auto value |
| Outward DC — Record Detail | `node_17302808036193427027` | Phone posted DC: identity, E-Way/Gate/Out, KPI tiles, lots, QR card (`docs/references/stitch/outward-record-detail.html`) |

Implemented in `templates/outward.html`, `static/css/outward.css`, `static/js/outward.js`.
