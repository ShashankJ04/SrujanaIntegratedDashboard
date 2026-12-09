# Inward Stitch screens (Precision Industrial Operations)

Project: Mobile Native Card Redesign `8258434545239358481`  
Theme: Precision Industrial — primary `#1D4ED8`, canvas `#F8FAFC`, Titillium Web / PT Sans / Spline Sans Mono

| Screen | Stitch id | Role |
|--------|-----------|------|
| Inward DC — Queue & Search | `node_9327208507788551338` | Segmented module switcher + icon Home/Logout, compact DC search + QR, Pending/Posted tabs, day/month, DC cards with open parts + qty/kg chips |
| Inward DC — Receive Entry | `node_14279952708506150582` | Back header, DC summary + Pending badge + DC print, receive date + supplier report, **ultra-compact part rows** (tick + edit), sticky Post inward receipt footer |
| Inward DC — Part Receive & QA Sheet | `node_5557025685782633850` | Bottom sheet: part header + open chip, **Fill open** 1-tap, receive/scrap/remarks, Pass / Hold / Reject pills, QA remarks, Save part entry |
| Inward DC — Posted Queue DUAL-AXIS | `3c6d7dab314c4d319cc3e5f670e1917f` | **INWARD** All/Partial/Done + **ITEMS** Needs QA (secondary); DC rail = Partial/Done only; QA chips secondary |
| Inward DC — Posted Detail DUAL-AXIS | `ca00826fc1ed411d8f636b1ecf3858d4` | No logistics pipe; DC inward banner; DC vs Items summary; part-pipeline QR rails |
| Inward DC — Complete QA Sheet | `1335358383614aedabec20116a842695` | Bottom sheet for pending receipts: ACCEPTED / Disposition, Next Stage, QA remarks, Save QA |
| Inward DC — Receipts & QA | `node_5426395533583953730` | Phone posted DC: open balance, QA filters, date groups, QR rows (`docs/references/stitch/inward-receipts-qa.html`) |

Reference HTML:

- `docs/references/stitch/inward-receive-entry.html`
- `docs/references/stitch/inward-part-receive-qa.html`
- `docs/references/stitch/inward-posted-queue-dual.html`
- `docs/references/stitch/inward-posted-detail-dual.html`
- `docs/references/stitch/inward-complete-qa-sheet.html`
- `docs/references/stitch/inward-receipts-qa.html`

Implemented in `templates/inward.html`, `static/css/inward.css`, `static/js/inward.js`.

## Dual-axis status (locked)

Two independent tracks:

| Axis | Scope | States on Inward |
|------|-------|------------------|
| **DC** | Whole challan | Partial inward / Fully inwarded (E-Way→Gate→Out→In pipe stays on `/dc/...` only) |
| **Part / QR** | Each return receipt | Inwarded → QA pending → Accepted (+ Next Stage) **or** QA Disposed (terminal here) |

List cards: DC Partial/Done drives badge + left rail; item QA is secondary chips only.  
Needs QA is an **Items** filter, not a peer of Partial/Done.

## Mobile UX (Dec 2026 redesign)

Inline accordion editors were too tall on phone. Receive Entry now keeps only compact rows; tapping a row / edit opens the Part Receive & QA sheet.

| UI control | Behavior |
|------------|----------|
| Compact part row | Checkbox + part code + Open/Recv badge + QA badge + edit |
| Fill open | Sets receive nos/kg to remaining open qty |
| ACCEPTED / QA Disposition | Optional pills (tap again to clear) |
| Save part entry | Writes values onto the row, updates badges |
| Unticked parts | Greyed out; edit disabled until ticked |
| Post inward receipt | Posts all ticked + saved rows |

## Posted QA + QR access

| UI control | Behavior |
|------------|----------|
| INWARD filters | All / Partial / Done |
| ITEMS filter | Needs QA (toggle; DCs with any `qaStatus=P`) |
| Card edge / badge | DC Partial or Done only |
| Card QA tally | Secondary Pending / OK / Disposed chips |
| DC banner | Compact Partial / Fully inwarded (no pipe) |
| Dual summary | DC group + Items group |
| QR rails | `Inwarded · QA pending` / `… Accepted · Next: …` / `… QA Disposed` |
| Complete QA | Item QA only — does not change DC Partial/Done |
| Print all QRs | Opens each `/return/<qdId>/print?print=1` |

## On-the-spot QA (ERP parity)

Mirrors ERP `compInwardInspectionList.htm` → Component QA modal (`updatePendingQA`).  
On-the-spot QA is **optional** — leave status blank to receive only (`QD_STATUS = P`).

| UI | Maps to |
|----|---------|
| Receive nos / kg | `CD_QTY` / `CD_KGQTY` + `QD_OFFEREDQTY`; on ACCEPTED/Disposition also `QD_RECEIVEDQTY` / `QD_QTYKG` |
| *(none)* | `QD_STATUS` = `P` (pending QA later) |
| ACCEPTED | `QD_STATUS` = `A`, `QD_REWORK` = `C`, Next Stage required |
| QA Disposition | `QD_STATUS` = `R`, `QD_REWORK` = `Y` (terminal on Inward; disposition module elsewhere) |

### Separate Complete QA sheet (ERP `updatePendingQA`)

UI: `_complete_qa_sheet.html` on Inward Posted + Track QA QR.  
API: `complete_pending_qa` → `POST /api/inward/return/<qd_id>/qa`.

Requires existing `QD_STATUS='P'` / `QD_SOURCE=3`. Does **not** re-insert inward master/detail.

| Decision | Writes |
|----------|--------|
| Accept (`A`) | Update `qa_details` (`REWORK=C`, received=offered, kg from `CD_KGQTY`), `comp_transaction` (I), `comp_stock` +, `comp_lotstock`, `CM_INSPECTIONYN='Y'` |
| Disposition (`R`) | Update `qa_details` (`REWORK=Y`, next=0), `comp_rejectdetails` (`CR_SOURCE='Q'`, pending), `CM_INSPECTIONYN='Y'` |

Checks: status A/R required, remarks required, Next Stage required when Accept, reject if already QA'd.  
Receipt payloads include `nextStage` + `nextStageName`. Parity dry-run: `python tools/inward_erp_parity_check.py`.
