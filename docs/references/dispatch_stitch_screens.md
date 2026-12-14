# Dispatch Stitch screens (Precision Industrial Operations)

Project: [Schedule Dispatch — Queue](https://stitch.withgoogle.com/projects/9560057229794006503) `9560057229794006503`  
Theme: Precision Industrial Shop-Floor — primary `#1D4ED8`, canvas `#F8FAFC`, Titillium Web / PT Sans / Spline Sans Mono  
Design system: `assets/3ce6c316e70f434abb6ecda8173f6432`

| Screen | Stitch id | Role |
|--------|-----------|------|
| Schedule Dispatch — Queue & Search | `1d38ce109ab648fd8bda07b8648cc473` | Compact sticky chrome (modules + search + Pending/Posted + single Day/Month/date/Unit strip), KPI schedule cards with delay accent (`docs/references/stitch/dispatch-queue-search.html`) |
| Schedule Dispatch — Detail / Lot Scan | `2f50c77c3db74758af8fb8b221bd9272` | Back-to-list on phone, compact identity + Req/FG/Left KPIs (no duplicate RO grid), dense fields, single Scan QR empty state, sticky footer (`docs/references/stitch/dispatch-detail-lot-scan.html`) |

Implemented in `templates/dispatch.html`, `static/css/dispatch.css`, `static/js/dispatch.js`.
