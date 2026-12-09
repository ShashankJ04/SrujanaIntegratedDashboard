# Desktop DC detail panes (Stitch)

Project: [Desktop DC Detail Redesign](https://stitch.withgoogle.com/project/6804724160189673941) `6804724160189673941`  
Design system: Precision Industrial Shop Floor `assets/04f0e54359884058b0a35b5ad60782d6`

| Screen | Stitch id | Role |
|--------|-----------|------|
| Outward Delivery Challan Detail Pane | `ea486b3ca5024149b030126553bd47f0` | Desktop detail: identity + segmented toolbar, dense facts, flat lots — no stage stepper |
| Inward Posted Receipts Detail Pane | `1c0e0fdc4b594f4da4cd4a52f3c0eedb` | Twin of Outward: Partial + track icon + Receive more, Items QA strip, facts, dense QR days |

Implemented desktop-only in `static/js/outward.js` / `static/css/outward.css` and `static/js/inward.js` / `static/css/inward.css`. Phone paths unchanged.
