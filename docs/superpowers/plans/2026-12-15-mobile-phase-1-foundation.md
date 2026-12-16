# Mobile phase 1 (foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every phone page draws on one shared layer:

- one colour ramp
- one motion curve
- one icon set
- one sheet
- the shared dock and segmented control
- one self-hosted font pair, once the download is approved

**Architecture:**

- **Shared stylesheet.** A new `static/css/m-base.css`, linked first on every phone page, holds the shared phone layer: tokens, the `.m-ico` base, the dock, the segmented control, the sheet, and later the font faces.
- **Tokens.** The hub's `--m-*` tokens become the one ramp. On phones, the floor's `--sf-*` names point at them.
- **Icons.** They go through one Jinja macro (`templates/_icon.html`) and one floor JS helper (`SFUI.icon`), which both write exactly what `PhoneUI.icon` writes. Floor pages then move from the Material Symbols font to the sprite, one page per task.
- **Sheets.** The floor's `.sf-sheet` becomes the hub's `.m-sheet`.

**Tech Stack:**

- Flask and Jinja, vanilla CSS and JS, no build step.
- pytest 8 for static checks.
- Node 22, used only to run `sf-ui.js` in one test.
- The built-in browser pane for looks and speed, against the user's own server.

**Spec:** `docs/superpowers/specs/2026-12-15-mobile-two-modes-design.md` (approved 2026-12-15). This plan covers its Direction, Shared layer, Desktop, Phases → 1 and Audit checklist → Foundation.

## Global Constraints

**From the spec:**

- **Desktop.** "Fonts, colours and the floor shell change only below the phone breakpoint (768 px)." Icons are the exception: "Templates are shared, so desktop floor pages also get the sprite icons."
- **Anti-goals.**
  - "A floor page that loads more, or responds more slowly, than it does today."
  - "Anything on a floor page that needs the internet (CDN fonts or scripts)."
  - "Gradients, glows, emoji, coloured tile borders, or a second accent colour."
- **Stack.** "Flask, Jinja and vanilla JS, with no build step."
- **Versions.** "Every changed static file needs its `?v=` bumped (sw.js caches by URL)." This plan also keeps each file on one `?v=` on every page that links it.
- **Line endings.** "`mobile-shell.css` (UTF-8 with a BOM) and `titanium.css` have CRLF line endings; the templates have LF." Git Bash hides the CR.
- **No `:has()`.** "Phone CSS must not use page-wide `:has()`. It keys off `html[data-hub-section]` and `html.hub-lw-*`."
- **Colour.** The ramp is in Task 1.
  - Accent: "`#c4511a` for fills and icons … `#a3410f` for accent-coloured text on light surfaces".
  - Day "keeps its grey surfaces (`#f4f4f5`, `#ffffff`, ink `#171717`). It takes the same accent instead of blue".
- **Motion.**
  - "One curve, `cubic-bezier(0.32, 0.72, 0, 1)` …, replacing the value of `--m-ease-out` and `--sf-ease`."
  - "Three durations: 150 ms for feedback (press, colour), 250 ms for small moves (segmented thumb, list insert), 420 ms for sheets and page changes (280 ms on the way out). A press scales to 0.97."
  - "Only transform and opacity animate. With reduced motion, opacity only."
- **Icons.** "The SVG sprite in `templates/_phone_icons.html` … One size per context (20 in bars and rows, 16 inline), coloured by the text role. No item uses the same icon as another."
- **Fonts.** "IBM Plex Sans (400, 500, 600) … IBM Plex Mono (400, 500) … self-hosted as woff2 files in `static/fonts/`, with `font-display: swap`, preloaded on floor pages." Downloading them needs the user's yes.

**From the project:**

- **Never start an app instance.** Every start rewrites the open month's `inventory_report_rows`.
  - Use the user's server at `http://127.0.0.1:5000`, already signed in inside the built-in browser. Template and static edits need no restart.
  - If the server is down, ask the user to start it.
- **Browser checks are read-only.** Submit no form, and cancel any sheet opened for a check.
- **Sizes.** Phones at 375×812 and 412×915, desktop at 1366×850.
- **Looks.** Switch with `localStorage.setItem('hub_phone_skin', 'floorboard')` or `'light'` (Day), then reload.
- **`ICON_CHECK`** is this expression, run in the page after it loads:

  ```js
  ({ missing: [...document.querySelectorAll('svg use')].map(u => u.getAttribute('href')).filter(h => !document.querySelector(h)), material: document.querySelectorAll('.material-symbols-outlined').length })
  ```

- **`hub.html` writes.** A write to `templates/hub.html` can fail once with OSError 22. Retry it.
- **Tests.** Run them with `python -m pytest tests/test_phone_foundation.py -q`. There is no conftest, so the app is never imported.
- **Commits.** One per task on `UIUXImprovements`, adding files by path, never pushed. Each message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A Material icon name that arrives as data.** It can come from stage lists, `iconButton(…, glyph)`, `stateHtml` kinds or `icon:` fields. If the map misses it, the page draws an empty 20 px box with no error.
   - **Expected:** every icon visible.
   - **Pinned by:** `ICON_CHECK` (`missing: []`) in every page task's look step, and `test_no_material_names_in_floor_js` (Task 8).
2. **The Day look on floor pages.** Today it falls back to the blue desktop tokens.
   - **Expected:** grey surfaces with the orange accent.
   - **Pinned by:** Task 1, step 5 (`--sf-primary` in Day on `/weighing`).
3. **A rule moved into `m-base.css` that names a token only `mobile-shell.css` defines.** On floor pages that token resolves to nothing.
   - **Pinned by:** `test_m_base_vars_resolve` (Task 2).
4. **A stale file from the service worker.** A page that links a changed file with an old `?v=` keeps the old copy.
   - **Pinned by:** `test_asset_versions_agree` (Task 1).
5. **Closing a sheet on a page without `phone-ui.js`** (Inward, Track, Laser welding).
   - **Expected:** `body.m-sheet-open` goes away and the page scrolls again.
   - **The risk:** today `SFUI.sheetHide` looks for other open sheets with `.m-sheet.is-open`, and after Task 3 that also matches the sheet that is closing.
   - **Pinned by:** Task 3, step 5 (Track and Laser welding).

## Calls made in this plan (please check)

1. **Shared file.** The shared layer goes in a new `static/css/m-base.css`, not in `m-toolbar.css`. The design left this choice to the builder.
   - Login and machine-not-found don't load `m-toolbar.css`.
   - `m-toolbar.css` carries hub-section rules the floor doesn't need.
2. **One ramp.** The values live once, as `--m-*`, in `m-base.css`. On phones, `shop-floor.css` points `--sf-*` at them in both looks.
   - The body-level `--m-* → --sf-*` remaps in `inward.css`, `outward.css` and `shop-floor.css` stay. On phones they resolve to the same values.
   - Checked on 2026-12-15: the 54 rules in `m-toolbar.css` that use `--m-*` tokens match nothing on Weighing, Dispatch, Laser welding or Track. Defining the ramp there wakes no dormant rule.
3. **Day look.**
   - Day takes the orange accent, and its selection and dock highlight follow it.
   - Good, warn and bad use the Floorboard values in both looks, so Day's `#16a34a` and `#dc2626` go.
   - Soft tints are the role colour at 12 %, the rule `--m-accent-soft` already uses.
   - Day's `--m-subtle` is `#f4f4f5`.
4. **Values that change on the hub.**
   - Muted text becomes `#5f584f` (it was `#6b645b`).
   - The floor's surface becomes `#f6f3ec` (it was `#f9f7f2`).
   - The hub gains `--m-subtle`, `--m-accent-strong`, `--m-warn` and the soft tints.
5. **The floor's icon helper is `SFUI.icon`,** with `PhoneUI.icon`'s signature and output. `phone-ui.js` (57 KB) isn't loaded on Inward, Laser welding or Track. Loading it there only for icons would make those pages heavier.
6. **Icon map (below).** It covers every Material name the floor uses and needs 13 new symbols: the QR finder mark, drawn for this app, and twelve from Lucide.
7. **One sheet.** The floor adopts `.m-sheet`.
   - `sf-ui.js` keeps its own small open and close code, because three pages don't load `phone-ui.js`. It uses the same classes and states as the hub.
   - Desktop floor pages keep their centred dialog, renamed, in `shop-floor.css`.
8. **Motion on floor CSS.** Literal curves become `var(--m-ease-out, <old curve>)`, and press scales become `scale(var(--m-press, <old>))`. Phones get the one curve and 0.97; desktop keeps its values.
9. **Motion lands in phase 1.** The design lists phase 1's visible changes as fonts, colours and icons. The curve and durations are shared tokens, though, so they change here: sheets will open in 420 ms (220 today) and close in 280 ms. If you'd rather hold motion for phase 2, Task 4 moves there unchanged.
10. **Calibration after Weighing.** The floor check is calibrated on the finished Weighing (Task 7), before any page is checked. No floor page meets the checklist before then.
11. **Commits.** Task 0 commits the work already on the branch, so phase 1 starts clean. That work is the 2026-12-15 speed and camera fixes, the design doc and this plan. After that, one commit per task.

## Decided

Nothing yet.

## Not in this phase

Found while mapping, and left on purpose:

- **The finder mark's other two places**, before scannable codes and in the code field. They come in phase 2, page by page; phase 1 puts the mark on the Scan buttons.
- **`production_scheduler.css`** imports Google fonts. That is phase 4, with the scheduler.
- **The segmented indicator** animates `width`. That is phase 3, with the office shell.
- **The red pulse bar** is phase 3 (Office shell).
- **Machine DPR** still loads `mobile-shell.css` (357 KB). That is phase 2's Machine DPR page.
- **Per-page motion** (literal durations, transform and opacity only, nothing loops) is checked page by page in phases 2–4.

## Icon map

Every swap uses this table. A `*` marks a new symbol.

New symbols take Lucide's path data under the same name, except `loader` (Lucide `loader-circle`) and `undo` (Lucide `undo-2`). They match the sprite's other symbols: a 24×24 viewBox and strokes only, with no fill or stroke attributes. `qr-finder` is the app's signature mark:

```html
<symbol id="i-qr-finder" viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="5.75" y="5.75" width="1.5" height="1.5" rx=".5"/><rect x="16.75" y="5.75" width="1.5" height="1.5" rx=".5"/><rect x="5.75" y="16.75" width="1.5" height="1.5" rx=".5"/></symbol>
```

| Sprite id | Material names it replaces |
|---|---|
| `qr-finder`* | qr_code_scanner (every Scan button) |
| `qr` | qr_code_2 |
| `plus` / `minus` / `x` / `check` | add, add_circle, playlist_add / remove / close, block (Cancel task) / check |
| `check-circle` | check_circle, task_alt |
| `chevron-right` / `chevron-left` | chevron_right / chevron_left, arrow_back |
| `chevron-down` / `chevron-up`* / `sort` | expand_more / expand_less / unfold_more |
| `arrow-right`* | arrow_forward |
| `search` / `route`* | search / travel_explore (Track) |
| `scale` | scale, monitor_weight, balance |
| `printer` / `truck` / `send` | print / local_shipping / send, outbound |
| `calendar` / `calendar-check` | calendar_today, calendar_month, event, date_range / today |
| `clock` / `history` | schedule, hourglass_top, pending, pending_actions, more_time / timelapse |
| `package` / `boxes` / `inbox` | inventory_2, package_2 / deployed_code / inbox, move_to_inbox |
| `clipboard` | fact_check, checklist, rule |
| `pencil` / `trash` | edit, edit_note / delete, delete_outline, delete_sweep |
| `alert-triangle` / `alert-circle` / `info` | warning, report_problem / error, assignment_late / info, touch_app |
| `file-text` / `list`* | receipt_long, notes / list_alt, format_list_numbered |
| `user` / `factory` / `wrench` | person, badge / factory, precision_manufacturing, warehouse / build |
| `sliders` / `filter` / `pin` / `layers` | tune / filter_list / location_on / layers, account_tree |
| `grid` / `activity` / `shield` / `lock` | home, category / timeline / shield_person / lock |
| `log-out` / `log-in`* / `eye` / `more` | logout / login / visibility / more_horiz |
| `play` / `calculator` / `tag` | play_arrow / calculate / tag, sell |
| `banknote`* / `paperclip`* / `undo`* | payments / attach_file / undo |
| `loader`* (with `m-ico--spin`) / `camera`* | progress_activity / photo_camera |
| `split`* / `store`* | call_split / storefront |
| `gauge` | balance, where `scale` is already in the same list |

**A name the table lacks:** use an existing symbol that fits, and add its row here in the same commit. Within one list or menu, no two items share an icon. Where the table gives two items of one list the same symbol, the second takes the nearest other one: balance becomes `gauge` beside a `scale`, tune on a weight becomes `scale` beside a count's `sliders`, and more_time becomes `history` beside a shift's `clock` (all three on Weighing). On Inward, task_alt becomes `check` wherever it appears, because its Done chip sits beside the QA tally's `check-circle`. On Track's QA timeline, "QA accepted" becomes `check-circle`, the accepted mark of the QA chips, because "Back as QA QR" carries the QA QR's `clipboard`; "Still at" becomes `history` beside "Not back yet"'s `clock`. Laser-welding tasks keep one mark each wherever they show, because they sit beside a QA QR's `clipboard` and a bin's `package`: inspection `eye`, qa_disposition `alert-circle`, packing `boxes`.

---

## Tasks

### Task 0: Baseline and a clean start

**Files:** none change. Notes go in the session scratchpad.

- [ ] **Step 1: Check the server.** Open `http://127.0.0.1:5000/app`.
  - **Expected:** the hub, signed in.
  - If it doesn't answer, ask the user to start the server.
- [ ] **Step 2: Record the baseline**, at 375×812 in Floorboard.
  - **Pages:** `/app`, `/weighing`, `/outward`, `/inward`, `/dispatch`, `/lw`, `/track` and `/machine/<token>`. For the token, ask the user if no machine QR is at hand.
  - **For each page,** record:
    - transferred bytes: the sum of `encodedBodySize` over `performance.getEntriesByType('resource')`, plus the navigation entry;
    - first contentful paint;
    - DOMContentLoaded and load.
  - **On `/app`,** also record main-thread blocking time, the longest frame, the API request count and the More tap time, measured as on 2026-12-15.
  - **Save** the numbers to `phase1-baseline.json`, and screenshots of every page in both looks to `before/`.
- [ ] **Step 3: Commit what is already on the branch.** First check that `git status --short` lists only paths under `static/`, `templates/` and `docs/superpowers/`. Then run:

```bash
git add -- static templates docs/superpowers
git commit -m "Speed up the phone home and More menu, fix the browser camera, add the phase 1 design and plan" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- static templates docs/superpowers
```

### Task 1: `m-base.css` and one colour ramp

**Files:**

- Create: `static/css/m-base.css` and `tests/test_phone_foundation.py`.
- Modify:
  - `static/css/mobile-shell.css`: the two phone token blocks, lines 337–446.
  - `static/css/shop-floor.css`: the Floorboard block, lines 39–62.
  - `static/css/inward.css` and `static/css/outward.css`: line 46 in each.
  - The 11 phone templates: `hub`, `weighing`, `outward`, `inward`, `dispatch`, `lw_floor`, `track`, `machine_dpr`, `machine_dpr_not_found`, `login` and `shop_floor_forbidden` (all `.html`).

**Interfaces:**

- **Produces, in the tests:**
  - `read(rel) -> str`: the file's text, with the BOM stripped and CRLF turned into LF.
  - `phone_css(css) -> str`: the text inside every `@media (max-width: 768px)` block, with braces matched.
  - `props(css) -> dict[str, list[str]]`: every `--name: value` declaration, in order, with values stripped.
  - `links(template) -> list[tuple[str, str]]`: a `(filename, v)` pair for each `url_for('static', filename='…', v='…')`, with `v` as `''` when the call has none.
  - `PHONE_PAGES`: the 11 template names.
- **Produces, in `m-base.css`:** the `RAMP` names. Later tasks append to this file.

- [ ] **Step 1: Write the failing tests**

```python
RAMP = {  # name: (Floorboard, Day or None when the same)
    "--m-canvas": ("#ebe6dc", "#f4f4f5"), "--m-board": ("#f6f3ec", "#ffffff"),
    "--m-subtle": ("#efeae1", "#f4f4f5"),
    "--m-line": ("#e4ddd0", "rgba(23, 23, 23, 0.08)"), "--m-line-strong": ("#d4cbbd", "rgba(23, 23, 23, 0.14)"),
    "--m-ink": ("#1c1914", "#171717"), "--m-muted": ("#5f584f", "#525252"), "--m-faint": ("#8a8176", "#737373"),
    "--m-accent": ("#c4511a", None), "--m-accent-strong": ("#a3410f", None),
    "--m-accent-soft": ("rgba(196, 81, 26, 0.12)", None), "--m-on-accent": ("#ffffff", None),
    "--m-select-bg": ("var(--m-ink)", "var(--m-accent)"), "--m-select-ink": ("var(--m-board)", "#ffffff"),
    "--m-good": ("#1d6b45", None), "--m-good-soft": ("rgba(29, 107, 69, 0.12)", None),
    "--m-warn": ("#b45309", None), "--m-warn-soft": ("rgba(180, 83, 9, 0.12)", None),
    "--m-bad": ("#b42318", None), "--m-bad-soft": ("rgba(180, 35, 24, 0.12)", None),
    "--m-dock": ("#1c1914", "#ffffff"), "--m-dock-ink": ("rgba(246, 243, 236, 0.55)", "#737373"),
    "--m-dock-ink-active": ("#f6f3ec", "var(--m-accent)"),
    "--m-dock-active": ("rgba(246, 243, 236, 0.1)", "rgba(196, 81, 26, 0.1)"),
    "--m-dock-shadow": ("0 14px 36px rgba(28, 25, 20, 0.28)", "0 1px 2px rgba(0, 0, 0, 0.05), 0 8px 24px rgba(0, 0, 0, 0.06)"),
}
SF_ALIASES = {
    "--sf-primary": "var(--m-accent)", "--sf-primary-strong": "var(--m-accent-strong)",
    "--sf-primary-soft": "var(--m-accent-soft)", "--sf-accent": "var(--m-accent)",
    "--sf-on-primary": "var(--m-on-accent)", "--sf-ink": "var(--m-ink)", "--sf-muted": "var(--m-muted)",
    "--sf-faint": "var(--m-faint)", "--sf-line": "var(--m-line)", "--sf-line-strong": "var(--m-line-strong)",
    "--sf-canvas": "var(--m-canvas)", "--sf-surface": "var(--m-board)", "--sf-subtle": "var(--m-subtle)",
    "--sf-ok": "var(--m-good)", "--sf-ok-soft": "var(--m-good-soft)", "--sf-warn": "var(--m-warn)",
    "--sf-warn-soft": "var(--m-warn-soft)", "--sf-danger": "var(--m-bad)", "--sf-danger-soft": "var(--m-bad-soft)",
}

def test_ramp_lives_in_m_base():
    base = props(phone_css(read("static/css/m-base.css")))
    for name, (floor, day) in RAMP.items():
        assert base[name][0] == floor, name
        assert base[name][-1] == (day or floor), name
    for other in ("mobile-shell.css", "shop-floor.css", "m-toolbar.css", "inward.css", "outward.css", "lw-floor.css"):
        found = props(read(f"static/css/{other}"))
        assert {n: v for n in RAMP for v in found.get(n, []) if not v.startswith("var(")} == {}, other

def test_floor_names_point_at_the_ramp():
    sf = props(phone_css(read("static/css/shop-floor.css")))
    assert {n: sf.get(n) for n in SF_ALIASES} == {n: [v] for n, v in SF_ALIASES.items()}

def test_every_phone_page_links_m_base_first():
    for page in PHONE_PAGES:
        assert [f for f, _ in links(page) if f.startswith("css/")][0] == "css/m-base.css", page

def test_asset_versions_agree():
    seen = {}
    for page in PHONE_PAGES:
        for f, v in links(page):
            seen.setdefault(f, set()).add(v)
    assert {f: v for f, v in seen.items() if len(v) > 1} == {}
```

- [ ] **Step 2: Run the tests.** Expected: FAIL, because `m-base.css` doesn't exist yet.
- [ ] **Step 3: Implement.**
  - **`m-base.css`.** A header comment says what the file holds and which pages load it. Then one `@media (max-width: 768px)` block, holding in this order:
    - the Floorboard values on `html, html[data-theme="light"], html[data-theme="dark"]`;
    - the Day values on `html[data-m-skin="light"], html[data-m-skin="light"][data-theme="light"], html[data-m-skin="light"][data-theme="dark"]`.

    These are `mobile-shell.css`'s selectors and order, so specificity holds.
  - **`mobile-shell.css`.** Delete the `RAMP` names from both blocks. In the Day block, set `--ti-blue` and `--ti-accent` to `var(--m-accent)` and `--ti-blue-soft` to `var(--m-accent-soft)`. The rest stays.
  - **`shop-floor.css`.** The Floorboard block's body becomes `:root { <SF_ALIASES> }` in the same media query, so it applies in both looks. Add `html:not([data-m-skin="light"]) { --sf-shadow: none; }` there too.
  - **`inward.css` and `outward.css`.** Change `--m-on-accent: #ffffff` to `var(--sf-on-primary)`.
  - **Templates.**
    - Link `css/m-base.css` with `v='1'` as each page's first app stylesheet.
    - Bump every file this task changes.
    - Make these agree; they differ today:

      | File | `?v=` values today |
      |---|---|
      | `shop-floor.css` | 6 values |
      | `sf-ui.js` | 5 values |
      | `inward.css` | 47 on Inward, 45 on Track |
      | `m-toolbar.css` | 1, and 11 on the hub |
      | `styles.css` | corp-v32 and corp-v5 |
      | `api.js` | 44 and 45 |
      | `phone-ui.js` | phone-ui-28 and phone-ui-30 |
      | `titanium.css` | machine-not-found links it with none |

    - Where a file itself is unchanged, use its highest value.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - **Values.** At 375×812, in both looks, on `/app` and `/weighing`, read the computed `--m-canvas`, `--m-board`, `--m-muted` and `--m-accent`. On `/weighing`, also read `--sf-primary` and `--sf-surface`.
    - Expected: the `RAMP` values.
    - In Day on `/weighing`, `--sf-primary` is `#c4511a`. It is blue today.
  - **Screenshots.** Compared with Task 0's, they differ only in these ways:
    - the hub's muted text is slightly darker;
    - floor cards are `#f6f3ec`;
    - Day shows orange where it was blue.
- [ ] **Step 6: Commit** the files above with the message "Add m-base.css with one phone colour ramp".

### Task 2: The dock, segmented control and sheet base move into `m-base.css`

**Files:** `static/css/m-base.css`, `static/css/mobile-shell.css` and the tests. Bump both CSS files on every phone page.

**Interfaces:**

- **Consumes:** Task 1's helpers.
- **Produces,** in `m-base.css`, unchanged from the hub:
  - `.m-tabbar` and its parts;
  - `.m-seg-ready`, `.m-seg-ind` and `.m-seg-ind--dock`;
  - `.m-sheet` and its `__` parts: backdrop, panel, panel--compact, grab, head, head-solo, copy, body, pair, label, foot, foot--split and hint;
  - `.m-sheet-btn`;
  - `@keyframes` `m-sheet-up`, `m-sheet-down` and `m-sheet-fade-out`;
  - `body.m-sheet-open`.
- **Also produces** the tokens these rules use, with today's values: `--m-kb-inset`, `--m-dock-clearance`, `--m-phone-list-end`, `--m-blur`, `--m-display`, and `--m-dur-*` and `--m-ease-*`. Task 4 changes the motion values, and Task 17 changes `--m-display`.

- [ ] **Step 1: Write the failing tests**

```python
SHARED = [".m-tabbar {", ".m-tabbar__link {", ".m-seg-ready {", ".m-seg-ind {", ".m-seg-ind--dock {",
          ".m-sheet {", ".m-sheet__panel {", ".m-sheet__grab {", ".m-sheet-btn {", "@keyframes m-sheet-up",
          "body.m-sheet-open {"]

def test_shared_pieces_live_in_m_base():
    base, hub = read("static/css/m-base.css"), read("static/css/mobile-shell.css")
    for sel in SHARED:
        assert sel in base, sel
        assert not re.search(r"^\s*" + re.escape(sel), hub, re.M), sel

def test_m_base_vars_resolve():
    css = read("static/css/m-base.css")
    assert {n for n in re.findall(r"var\((--[\w-]+)\)", css) if n not in props(css)} == set()
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Take a snapshot before moving anything.**
  - **What it records.** For each selector, the computed style of its first match, for these properties: `display`, `position`, `inset`, `width`, `height`, `padding`, `margin`, `gap`, `border-radius`, `border`, `background-color`, `color`, `box-shadow`, `font-family`, `font-size`, `font-weight`, `transform`, `opacity`, `z-index`, `transition` and `animation`.
  - **On `/app` at 375×812:**
    - Record `.m-tabbar`, `.m-tabbar__link.active`, `.m-tabbar__icon`, `.m-tabbar__label` and `.m-seg-ind--dock`.
    - Run `PhoneUI.confirm({ title: 'Check', message: 'Style snapshot' })`. Record `#m-confirm-sheet`, `.m-sheet__panel`, `.m-sheet__backdrop`, `.m-sheet__grab`, `.m-sheet__head-solo`, `.m-sheet__copy` and `.m-sheet-btn`, then cancel.
  - **On `/outward` and `/dispatch`,** whose own sheets take `.m-sheet` classes (`outward.js:301`, `dispatch.js:343`), open one read-only sheet each and record the same parts.
  - **Where it goes:** keep the script and the results in the scratchpad.
- [ ] **Step 4: Move the rules.**
  - **What moves.** Rules whose subject is the dock, a segmented track or a sheet part move from `mobile-shell.css` into `m-base.css` unchanged. In `mobile-shell.css` they sit around line 19, lines 639–748, 6424–6678 and 12808–12968.
  - **What moves with them:**
    - their reduced-motion rules;
    - the tokens listed under Interfaces, taken out of both token blocks.
  - **Desktop.** `.m-tabbar { display: none; }` goes outside the media query.
  - **What stays in `mobile-shell.css`:**
    - rules naming `.ti-*`, `#section-*`, `aside#sidebar` or `body[data-drawer]`;
    - anything else in those ranges, such as the toast near line 12893.
  - **Mixed rules.** Split a rule that lists both kinds of selector.
  - **Hub tokens.** A moved rule that names a `--ti-*` token takes the `--m-*` token it maps to.
- [ ] **Step 5: Run the tests, then compare.**
  - **Tests:** expected PASS.
  - **`/app`:** the snapshot is identical. If it isn't, a rule earlier in `mobile-shell.css` with the same specificity now wins. Its losing declarations never applied before, so delete them.
  - **Outward and Dispatch:** these may now differ wherever the base applies. That is the one-sheet direction, so keep the base. Fix only breakage (layout, scrolling, the keyboard inset), and list every difference in the task report.
- [ ] **Step 6: Commit** with the message "Move the dock, segmented control and sheet base into m-base.css".

### Task 3: Floor sheets become the one sheet

**Files:**

- `static/js/sf-ui.js`;
- `static/js/lw_floor.js`, around lines 169–224 and 1008–1024;
- `static/js/track.js`, lines 322–335;
- `static/css/shop-floor.css`, and every stylesheet that names `.sf-sheet`;
- `static/css/m-base.css` and the tests.

Bump `?v=` for each changed file.

**Interfaces:**

- **Consumes:** `.m-sheet` (Task 2).
- **Produces:** `SFUI.sheetCreate`, `SFUI.sheetShow`, `SFUI.sheetHide` and `SFUI.sheetHeadHtml`, with today's names and arguments.
  - `sheetCreate(id)` builds a `div.m-sheet[hidden]`.
  - `sheetShow(el)` works as today, and also adds `.is-open`.
  - `sheetHide(el)` runs in this order:
    1. remove `.is-open` and add `.is-closing`;
    2. on the panel's `animationend`, with a 320 ms fallback timer, set `hidden` and drop `.is-closing`;
    3. remove `body.m-sheet-open`, unless `.m-sheet.is-open, .mdpr-sheet:not([hidden])` still matches.

    With reduced motion, or on desktop, it hides at once.
  - The parts are `.m-sheet__backdrop`, `__panel`, `__grab`, `__head` and `__x`. The modifiers are `.m-sheet--confirm` and `.m-sheet--lot`.
  - `data-sf-sheet-close` stays. It is a behaviour hook, not a style.

- [ ] **Step 1: Write the failing test**

```python
def test_one_sheet():
    files = glob.glob("templates/*.html") + glob.glob("static/js/**/*.js", recursive=True) + glob.glob("static/css/*.css")
    assert [f for f in files if "sf-sheet" in read(f).replace("data-sf-sheet-close", "")] == []
```

- [ ] **Step 2: Run the test.** Expected: FAIL, listing `sf-ui.js`, `lw_floor.js`, `track.js`, `shop-floor.css` and page stylesheets.
- [ ] **Step 3: Implement.**
  - **Rename** the classes as listed under Interfaces.
  - **Move into `m-base.css`:**
    - `.m-sheet__x`, the 48 px close button that was `.sf-sheet__x`;
    - the head's title and subtitle rules that the hub's `.m-sheet__head` doesn't already cover.

    Where the hub's rules and the floor's disagree, the hub's win.
  - **Delete** the `.sf-sheet` container, backdrop, panel and grab rules, and `@keyframes sf-sheet-up`.
  - **Desktop.** Keep the floor's desktop dialog in `shop-floor.css` under `@media (min-width: 769px)`, renamed, with its own container, backdrop and panel rules. The base in `m-base.css` is phone-only.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.** At 375×812, open:
  - a Track lot sheet;
  - a Laser welding sheet;
  - `SFUI.confirm({ title: 'Check', message: 'Sheet' })` on `/weighing`.

  Expected:
  - Each matches the hub's confirm sheet from Task 2: radius 20 at the top, the surface colour, the grab and the backdrop.
  - After closing on Track and on Laser welding, `document.body.classList.contains('m-sheet-open')` is `false` and the page scrolls.
  - At 1366×850, the sheet is a centred dialog, as before.
- [ ] **Step 6: Commit** with the message "Floor sheets use the shared m-sheet".

### Task 4: One motion curve

**Files:**

- CSS: `static/css/m-base.css`, `mobile-shell.css`, `shop-floor.css`, `m-toolbar.css`, `weighing.css`, `outward.css`, `inward.css` and `dispatch.css`.
- JS: `static/js/phone-ui.js` and `static/js/sf-ui.js`.
- The tests.

Bump `?v=` for each changed file.

**Interfaces:**

- **Consumes:** the motion tokens in `m-base.css` (Task 2) and `SFUI.sheetHide` (Task 3).
- **Produces:**
  - the `MOTION` and `SF_MOTION` tokens;
  - `rules(css) -> list[tuple[str, str]]` in the tests, giving each innermost rule's selector and body.

- [ ] **Step 1: Write the failing tests**

```python
MOTION = {"--m-ease-out": "cubic-bezier(0.32, 0.72, 0, 1)", "--m-ease-bounce": "var(--m-ease-out)",
          "--m-dur-stagger": "40ms", "--m-dur-quick": "150ms", "--m-dur-fast": "250ms",
          "--m-dur-medium": "420ms", "--m-dur-slow": "var(--m-dur-medium)", "--m-dur-emph": "var(--m-dur-medium)",
          "--m-dur-exit": "280ms", "--m-press": "0.97"}
SF_MOTION = {"--sf-ease": "var(--m-ease-out)", "--sf-dur": "var(--m-dur-medium)", "--sf-dur-fast": "var(--m-dur-quick)"}
PHONE_CSS = ["m-base.css", "mobile-shell.css", "m-toolbar.css", "shop-floor.css", "shop-floor-tabs.css",
             "weighing.css", "outward.css", "inward.css", "dispatch.css", "lw-floor.css"]

def test_motion_tokens():
    base = props(phone_css(read("static/css/m-base.css")))
    assert {n: base.get(n) for n in MOTION} == {n: [v] for n, v in MOTION.items()}
    assert not set(MOTION) & set(props(read("static/css/mobile-shell.css")))
    sf = props(phone_css(read("static/css/shop-floor.css")))
    assert {n: sf.get(n) for n in SF_MOTION} == {n: [v] for n, v in SF_MOTION.items()}

def test_one_curve():
    for f in PHONE_CSS:
        css = read(f"static/css/{f}")
        for m in re.finditer(r"cubic-bezier\(", css):
            assert re.search(r"(--[\w-]+:\s*|var\(--m-ease-out,\s*)$", css[max(0, m.start() - 40):m.start()]), (f, css[m.start():m.start() + 40])

def test_press_uses_token():
    for f in PHONE_CSS:
        for sel, body in rules(read(f"static/css/{f}")):
            if ":active" in sel:
                assert not re.search(r"scale\(0\.\d+\)", body), (f, sel)

def test_sheet_motion():
    base = read("static/css/m-base.css")
    assert re.search(r"\.m-sheet__panel \{[^}]*animation: m-sheet-up var\(--m-dur-medium\) var\(--m-ease-out\)", base)
    assert re.search(r"\.m-sheet\.is-closing \.m-sheet__panel \{[^}]*animation: m-sheet-down var\(--m-dur-exit\) var\(--m-ease-out\) forwards", base)
    reduced = base[base.index("prefers-reduced-motion"):]
    assert re.search(r"\.m-sheet__panel \{[^}]*animation-name: m-fade-in", reduced)
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Tokens.** Set the `MOTION` values in `m-base.css`, adding `--m-dur-exit` and `--m-press`.
  - **Keyframes.**
    - Move `@keyframes m-fade-in` from `mobile-shell.css:12793` into `m-base.css`; the sheet's reduced-motion rule needs it on floor pages.
    - In `mobile-shell.css`, `m-press` becomes `to { scale: var(--m-press); }`.
  - **Floor aliases.** Add `SF_MOTION` to `shop-floor.css`'s phone `:root`. The reduced-motion `:root` block (`--sf-dur: 0ms`) stays after it.
  - **In the `PHONE_CSS` files:**
    - every literal curve becomes `var(--m-ease-out, <literal>)`;
    - every `:active` press scale becomes `scale(var(--m-press, <literal>))`.
  - **Sheet motion.**
    - It enters with `m-sheet-up var(--m-dur-medium) var(--m-ease-out)`.
    - It leaves with `m-sheet-down var(--m-dur-exit) var(--m-ease-out) forwards`.
    - With reduced motion it fades: `m-fade-in` in, `m-sheet-fade-out` out.
  - **Close timers.** The fallback timers in `PhoneUI.closeSheetEl` (280 today) and `SFUI.sheetHide` become 320 ms, so `animationend` at 280 ms comes first.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - **Opening.** On `/app` at 375×812, open the confirm sheet. The panel's `animation-duration` is `0.42s` and its `animation-timing-function` is `cubic-bezier(0.32, 0.72, 0, 1)`.
  - **Closing.** While `.is-closing` is set, the panel's `animation-duration` is `0.28s`.
  - **Desktop.** At 1366×850, the floor's `:active` scale on `/weighing` is unchanged from Task 0.
  - **Reduced motion** is pinned by `test_sheet_motion`, because the browser pane can't emulate it.
- [ ] **Step 6: Commit** with the message "One motion curve and press scale for phones".

### Task 5: Icon foundation

**Files:**

- Create: `templates/_icon.html`.
- Modify:
  - `static/js/sf-ui.js` (add `icon`);
  - `static/css/m-base.css` and `static/css/mobile-shell.css` (move the `.m-ico` base);
  - `templates/_phone_icons.html`;
  - `templates/track.html` and `templates/shop_floor_forbidden.html` (add the sprite);
  - the tests.

Bump `?v=` for each changed file.

**Interfaces:**

- **Produces:**
  - **The macro.** `{% from '_icon.html' import icon %}`, then `icon(name: str, size: int = 20, cls: str = '')`. It writes exactly this, with no whitespace around it, which is `PhoneUI.icon`'s output:

    `<svg class="m-ico m-ico--{size}[ {cls}]" aria-hidden="true" focusable="false"><use href="#i-{name}"></use></svg>`
  - **`SFUI.icon(name: string, opts?: { size?: number, cls?: string }) -> string`,** with the same output, exported on `global.SFUI`.
  - **In the tests:**
    - `NOT_YET_SWAPPED`: repo-relative paths. Each page task removes its own files from it.
    - `run_node(path, expr) -> str`: runs the file in a Node `vm` context whose global object is its own `window`, then returns `expr`'s value. The test is skipped when `node` isn't on PATH.
  - **In `m-base.css`, at all widths:**
    - `.m-ico`, `.m-ico--16` and `.m-ico--40`, moved from `mobile-shell.css` lines 6–18;
    - `.m-ico--spin`: one turn per 0.8 s, linear, infinite, and no spin with reduced motion.

- [ ] **Step 1: Write the failing tests**

```python
SVG = '<svg class="m-ico m-ico--20" aria-hidden="true" focusable="false"><use href="#i-scan"></use></svg>'
SVG16 = '<svg class="m-ico m-ico--16 sf-chip__ico" aria-hidden="true" focusable="false"><use href="#i-check"></use></svg>'
NEW_IDS = ["qr-finder", "arrow-right", "chevron-up", "route", "list", "banknote", "paperclip",
           "undo", "loader", "camera", "log-in", "split", "store"]
NOT_YET_SWAPPED = {
    "templates/weighing.html", "static/js/weighing.js", "templates/outward.html", "static/js/outward.js",
    "templates/inward.html", "static/js/inward.js", "templates/track.html", "static/js/track.js",
    "templates/dispatch.html", "static/js/dispatch.js", "templates/lw_floor.html", "static/js/lw_floor.js",
    "templates/machine_dpr.html", "templates/shop_floor_forbidden.html", "templates/_shop_floor_actions.html",
    "templates/_complete_qa_sheet.html", "templates/_shop_floor_fonts.html", "static/js/sf-ui.js",
}
SPRITE_IDS = lambda: set(re.findall(r'<symbol id="i-([\w-]+)"', read("templates/_phone_icons.html")))
UI_FILES = lambda: glob.glob("templates/*.html") + glob.glob("static/js/**/*.js", recursive=True)

def test_icon_macro_markup():
    env = jinja2.Environment(loader=jinja2.FileSystemLoader("templates"))
    icon = env.get_template("_icon.html").module.icon
    assert str(icon("scan")) == SVG
    assert str(icon("check", 16, "sf-chip__ico")) == SVG16

def test_sfui_icon_markup():
    out = run_node("static/js/sf-ui.js", "SFUI.icon('scan') + '\\n' + SFUI.icon('check', { size: 16, cls: 'sf-chip__ico' })")
    assert out.splitlines() == [SVG, SVG16]

def test_sprite_has_new_symbols():
    assert set(NEW_IDS) <= SPRITE_IDS()

def test_sprite_on_every_floor_page():
    for page in ("weighing", "outward", "inward", "dispatch", "lw_floor", "track", "machine_dpr", "shop_floor_forbidden"):
        assert read(f"templates/{page}.html").count("{% include '_phone_icons.html' %}") == 1, page

def test_no_material_symbols_left():
    assert [f for f in UI_FILES() if f.replace("\\", "/") not in NOT_YET_SWAPPED and "material-symbols" in read(f)] == []

def test_icon_references_resolve():
    ids = SPRITE_IDS()
    for f in UI_FILES():
        if f.replace("\\", "/") in NOT_YET_SWAPPED:
            continue
        used = set(re.findall(r'href="#i-([\w-]+)"', read(f))) | set(re.findall(r"""icon\(\s*['"]([\w-]+)['"]""", read(f)))
        assert used <= ids, (f, used - ids)
```

- [ ] **Step 2: Run the tests.** Expected: FAIL. The macro, `SFUI.icon` and the new symbols are missing.
- [ ] **Step 3: Implement.**
  - **The macro** uses `{%- … -%}` trimming.
  - **`SFUI.icon`** sits beside `esc` in `sf-ui.js`.
  - **The `.m-ico` base** goes at the top of `m-base.css`, outside any media query.
  - **The sprite** gets the 13 symbols from the Icon map, under the comment `<!-- Icon paths: Lucide (ISC licence, lucide.dev); i-qr-finder drawn for this app -->`.
  - **Track and the forbidden page** include `_phone_icons.html` as the first thing in `<body>`.
- [ ] **Step 4: Run the tests.** Expected: PASS. If `test_icon_references_resolve` names a hub file, that icon already shows blank today. Fix it with the closest symbol.
- [ ] **Step 5: Look.**
  - On `/app` at 375×812, `ICON_CHECK` gives `{ missing: [], material: 0 }`.
  - The dock and More icons look as they did in Task 0.
  - `/weighing` is unchanged.
- [ ] **Step 6: Commit** with the message "Add the icon macro, SFUI.icon and the new sprite symbols".

### Task 6: Weighing — the first page, which becomes the reference

**Files:**

- `templates/weighing.html`: 7 spans, plus two SVG icons hidden by CSS, at lines 39 and 45.
- `static/js/weighing.js`: 51 spans, and `iconButton(…, glyph)`.
- `static/css/weighing.css`: 58 rules that style its own markup, and the global `.m-ico { display: none; }` at line 1169.
- The tests.

Bump `?v=` for each changed file.

**Reference.** No family member yet writes sprite icons through a shared piece.

- The shared helpers from Task 5 settle how (level 4).
- `templates/machine_dpr.html` writes sprite icons by hand (level 7).
- **Not copied from it:** its hand-written `<svg class="m-ico" viewBox=…>` markup, and its load of `mobile-shell.css`.

**Checklist** for Weighing against the floor page.

- **The kind** is "shop floor", which the project keeps apart through `shop-floor.css`, the `_shop_floor_*.html` partials and the `sf-` prefix.
- **The family** is 7 members of 10 candidates. Login, the forbidden page and machine-not-found are left out: they have no station toolbar.
- **The bound** is the Flask app (`templates/`, `static/`).
- **Read** on 2026-12-15. Where this disagrees with the code, the code wins.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order, each on its one shared `?v=` | as asked (Shared layer); the shared files in 7 of 7 |
| - [ ] Sprite | `{% include '_phone_icons.html' %}` once, first in `<body>` | the majority, 6 of 7; Track's is added in Task 5 |
| - [ ] Toolbar actions | the shared `_shop_floor_actions.html`, not rewritten | the shared piece, 8 of 8 floor templates |
| - [ ] Scan button | `button.m-icon-btn.m-icon-btn--accent`, aria-label kept, holding `{{ icon('qr-finder') }}` | the accent button in 7 of 7; the mark as asked (Signature) |
| - [ ] Template icons | `{{ icon('<id>', <size>) }}` after `{% from '_icon.html' import icon %}`; no Material span and no hand-written `<svg>…<use>` | the shared piece, against `machine_dpr.html`'s hand-written ones |
| - [ ] JS icons | `SFUI.icon('<id>', { size })`; a page-local helper hands off to it | the shared piece |
| - [ ] Which icon | the Icon map; no two items in one list or menu share one | as asked (Icons) |
| - [ ] Size | 20 in bars and rows, 16 inline, 40 for empty-state art | as asked |
| - [ ] Colour | `currentColor`, from the text role | as asked |
| - [ ] Page CSS | `.material-symbols-outlined` rules become `.m-ico` rules in the same context: font sizes below 20 become 16, 20–28 become 20, and 32 and up become 40; `font-variation-settings`, `font-weight` and `line-height` dropped | the shared class |
| - [ ] Colours | through `--sf-*` and `--m-*`, with no new literal | the theme |

The searches behind the counts: `material-symbols-outlined`, `_phone_icons.html`, `_shop_floor_actions.html`, `m-icon-btn--accent` and `<svg class="m-ico`, over the 7 member templates.

**Not in this task:** the shared parts (Task 8) and sheets (Task 3).

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove `templates/weighing.html` and `static/js/weighing.js` from `NOT_YET_SWAPPED`, then run the tests. Expected: `test_no_material_symbols_left` FAILS, naming both files.
- [ ] **Step 3: Swap the icons.**
  - The template's spans become macro calls, with `qr-finder` on the scan button.
  - The two hidden SVGs become macro calls, and their twin Material spans go.
  - `weighing.js` and `iconButton` move to `SFUI.icon`, with the callers' names mapped.
  - Convert `weighing.css`'s icon rules, and delete its global `.m-ico { display: none; }`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/weighing` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the Pending list, the Posted list, a bin opened for weighing (without posting), the date controls and an empty search.
  - `ICON_CHECK` gives `missing: []`; Material icons remain only in the shared parts.
  - Put screenshots beside Task 0's.
- [ ] **Step 6: Commit** with the message "Weighing uses the sprite icons". Task 7 copies this commit.
- [ ] **Step 7: Report the page ready for its check,** once Task 7 has calibrated the check.
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it in a follow-up commit.
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

### Task 7: Calibrate the floor-page check

Do this once, before any floor page is checked, on a copy kept outside the checkout: `git worktree add <scratchpad>/calibration HEAD` after Task 6's commit.

- [ ] **Step 1: Plant a difference.** One agent writes one icon in the copy's `weighing.html` back as `<span class="material-symbols-outlined">search</span>`.
- [ ] **Step 2: Check the copy.** A different agent gets `ui-consistency:verifying` and Task 6's checklist, and is told only that the copy differs somewhere.
- [ ] **Step 3: Judge the result.** If the difference isn't reported, stop: the check is blind to it.
- [ ] **Step 4: Record the result here,** with what the plant tested and what no plant tested. Then remove the worktree.

### Task 8: Shared floor pieces

**Files:**

- `static/js/sf-ui.js`: 21 spans, plus the names it receives as data: stage icons, status chips, the `stateHtml` kinds (error, loading, empty), the Track link, the QR buttons and the sheet close.
- `templates/_shop_floor_actions.html` (4 spans) and `templates/_complete_qa_sheet.html` (8 spans).
- `static/css/shop-floor.css` (52 rules) and `static/css/shop-floor-tabs.css` (2 rules).
- Page-CSS rules that style these shared parts.
- The tests, with `?v=` bumps.

**Reference.** Weighing as Task 6 left it (level 3), with the Task 5 helpers (level 4).

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for the shared floor parts, which render inside every floor page, against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Toolbar actions | Track is `route`, Home is `grid` and Log out is `log-out`, through the macro | the shared piece, 8 of 8 floor templates |
| - [ ] Template icons | `{{ icon('<id>', <size>) }}`, with each partial importing `_icon.html` itself; no Material span | the shared piece |
| - [ ] JS icons | `SFUI.icon`; every name `sf-ui.js` receives as data is a sprite id | the shared piece |
| - [ ] Loading state | `icon('loader', 20, 'm-ico--spin')` | as asked: "nothing loops except a real loading state" |
| - [ ] Which icon | the Icon map; no two stages in one pipeline share one | as asked (Icons) |
| - [ ] Size | 20 in bars and rows, 16 inline, 40 for empty-state art | as asked |
| - [ ] Colour | `currentColor`, from the text role | as asked |
| - [ ] Shared CSS | `.material-symbols-outlined` rules become `.m-ico` rules on the 16, 20 and 40 steps, without font settings | the shared class |
| - [ ] Colours | through `--sf-*`, with no new literal | the theme |

**Not in this task:** each page's own markup (Tasks 9–15), and the Material font (Task 16).

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the tests fail.** Remove `static/js/sf-ui.js`, `templates/_shop_floor_actions.html` and `templates/_complete_qa_sheet.html` from `NOT_YET_SWAPPED`, add the test below, and run the tests. Expected: FAIL.

```python
MATERIAL_NAMES = {"qr_code_scanner", "qr_code_2", "check_circle", "task_alt", "chevron_right", "chevron_left", "arrow_back",
    "expand_more", "expand_less", "unfold_more", "arrow_forward", "travel_explore", "monitor_weight", "local_shipping",
    "calendar_today", "calendar_month", "hourglass_top", "pending_actions", "more_time", "inventory_2", "package_2",
    "deployed_code", "move_to_inbox", "fact_check", "edit_note", "delete_outline", "delete_sweep", "report_problem",
    "assignment_late", "touch_app", "receipt_long", "list_alt", "format_list_numbered", "precision_manufacturing",
    "filter_list", "location_on", "account_tree", "shield_person", "more_horiz", "play_arrow", "attach_file",
    "progress_activity", "photo_camera", "call_split", "add_circle", "playlist_add"}
FLOOR_JS = ["sf-ui", "sf-nav", "shop-floor-scan", "weighing", "outward", "inward", "dispatch", "lw_floor", "track"]

def test_no_material_names_in_floor_js():
    for name in FLOOR_JS:
        f = f"static/js/{name}.js"
        if f in NOT_YET_SWAPPED:
            continue
        assert set(re.findall(r"""['"]([a-z0-9_]+)['"]""", read(f))) & MATERIAL_NAMES == set(), f
```

- [ ] **Step 3:** Swap the icons in the files above.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - At 375×812, in both looks, check `/weighing`, `/inward` (open the QA sheet, don't complete it), `/track` and `/outward` (the DC stage pipeline).
  - Check the toolbar, the status chips, and the error, loading and empty states.
  - Shared parts show no Material icon, and `ICON_CHECK` gives `missing: []`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Shared floor parts use the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

### Tasks 9–15: one task per floor page

Each task carries its own checklist, so that it stands alone. All of them use:

- **Reference:** Weighing as Task 6 left it (`templates/weighing.html`, `static/js/weighing.js`, level 3), with the Task 5 helpers (level 4).
- **Not in these tasks:** shared parts (Task 8) and sheets (Task 3).

#### Task 9: Outward

**Files:** `templates/outward.html` (55 spans), `static/js/outward.js` (40 spans and the `stageIcons` data), `static/css/outward.css` (50 rules for its own markup) and the tests. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow, and the global `.m-ico { display: none; }` it used to carry.

**Checklist** for Outward against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates (login, the forbidden page and machine-not-found left out: no station toolbar). The bound is the Flask app (`templates/`, `static/`). Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order, each on its one shared `?v=` | as asked; the shared files in 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` | the majority, 6 of 7 |
| - [ ] Toolbar actions | the shared partial, not rewritten | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` holding `{{ icon('qr-finder') }}` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro; no Material span and no hand-written `<svg>` | the shared piece |
| - [ ] JS icons | `SFUI.icon`; `stageIcons` holds sprite ids | the shared piece |
| - [ ] Which icon | the Icon map; no two DC stages share one | as asked |
| - [ ] Size | 20 in bars and rows, 16 inline, 40 for empty-state art | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Page CSS | `.m-ico` rules on the 16, 20 and 40 steps, with font settings dropped | the shared class |
| - [ ] Colours | through `--sf-*`, with no new literal | the theme |

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove Outward's two files from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL, naming them.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/outward` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the DC list, a DC opened read-only, the new-DC steps without saving, and the print bar.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Outward uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 10: Inward

**Files:** `templates/inward.html` (21 spans), `static/js/inward.js` (67 spans), `static/css/inward.css` (all 78 rules, including those for Track's markup, because Track loads `inward.css`) and the tests. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for Inward against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order, each on its one shared `?v=` | as asked; 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` | 6 of 7 |
| - [ ] Toolbar actions | the shared partial | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` with `qr-finder` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro; no Material span | the shared piece |
| - [ ] JS icons | `SFUI.icon`, with every name received as data mapped | the shared piece |
| - [ ] Which icon | the Icon map; no repeats within a list | as asked |
| - [ ] Size | 20, 16 or 40 | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Page CSS | `.m-ico` on the 16, 20 and 40 steps | the shared class |
| - [ ] Colours | through `--sf-*` | the theme |

**Not in this task, also:** the empty state's wording ("Nothing waiting to receive"), which is phase 2.

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove Inward's two files from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/inward` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the pending list, including when it is empty, a receipt opened without saving, and the QA sheet opened and cancelled.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Inward uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 11: Track

**Files:** `templates/track.html` (4 spans), `static/js/track.js` (15 spans) and the tests. Track's styles live in `inward.css`, which Task 10 converted. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for Track against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order (`shop-floor.css` before `inward.css`), each on its one shared `?v=` | as asked; 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` (added in Task 5) | 6 of 7 |
| - [ ] Toolbar actions | the shared partial | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` with `qr-finder` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro | the shared piece |
| - [ ] JS icons | `SFUI.icon`, with every name received as data mapped | the shared piece |
| - [ ] Which icon | the Icon map; trail steps don't repeat an icon | as asked |
| - [ ] Size | 20, 16 or 40 | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Page CSS | already `.m-ico`, from Task 10 | the shared class |
| - [ ] Colours | through `--sf-*` | the theme |

**Not in this task, also:** the uppercase "RECENTLY VIEWED", which is phase 2.

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove Track's two files from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/track` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through recent items, a search result, and the trail of a bin, a lot and a DC.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Track uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 12: Dispatch

**Files:** `templates/dispatch.html` (21 spans), `static/js/dispatch.js` (9 spans), `static/css/dispatch.css` (13 rules) and the tests. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for Dispatch against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order, each on its one shared `?v=` | as asked; 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` | 6 of 7 |
| - [ ] Toolbar actions | the shared partial | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` with `qr-finder` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro | the shared piece |
| - [ ] JS icons | `SFUI.icon` | the shared piece |
| - [ ] Which icon | the Icon map; no repeats within a list | as asked |
| - [ ] Size | 20, 16 or 40 | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Page CSS | `.m-ico` on the 16, 20 and 40 steps | the shared class |
| - [ ] Colours | through `--sf-*` | the theme |

**Not in this task, also:** the crowded rows, which are phase 2.

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove Dispatch's two files from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/dispatch` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the list and a dispatch opened read-only.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Dispatch uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 13: Laser welding

**Files:** `templates/lw_floor.html` (6 spans), `static/js/lw_floor.js`, `static/css/lw-floor.css` (12 rules) and the tests. In `lw_floor.js`, the local `icon(name, cls)` at line 72 becomes `SFUI.icon(name, { cls })`, with the callers' names mapped. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for Laser welding against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order (`shop-floor.css` before `lw-floor.css`), each on its one shared `?v=` | as asked; 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` | 6 of 7 |
| - [ ] Toolbar actions | the shared partial | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` with `qr-finder` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro | the shared piece |
| - [ ] JS icons | the local helper hands off to `SFUI.icon` | the shared piece |
| - [ ] Which icon | the Icon map; this fixes "Laser welding shows duplicate calendar icons" | as asked |
| - [ ] Size | 20, 16 or 40 | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Page CSS | `.m-ico` on the 16, 20 and 40 steps; desktop rules keep their layout | the shared class |
| - [ ] Colours | through `--sf-*` | the theme |

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove Laser welding's two files from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/lw` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the queue, a bin opened without saving, and its sheets opened and cancelled.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Laser welding uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 14: Machine DPR

**Files:** `templates/machine_dpr.html` and the tests. Its 3 spans and 5 hand-written `<svg class="m-ico">` (lines 40, 46, 129, 148 and 197) become macro calls. Its JS writes no Material icons. Bump `?v=` for each changed file.

**Not copied from Weighing:** its queue tabs, date controls and posting flow.

**Checklist** for Machine DPR against the floor page. The kind is "shop floor" (`shop-floor.css`, the `_shop_floor_*.html` partials, the `sf-` prefix). The family is 7 members of 10 candidates, in the Flask app. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the page's own in today's order, each on its one shared `?v=` | as asked; 7 of 7 |
| - [ ] Sprite | included once, first in `<body>` | 6 of 7 |
| - [ ] Toolbar actions | the shared partial | the shared piece, 8 of 8 |
| - [ ] Scan button | `m-icon-btn--accent` with `qr-finder`, replacing its hand-written `#i-scan` | 7 of 7; the mark as asked |
| - [ ] Template icons | the macro; no hand-written `<svg>` | the shared piece, against its own 5 |
| - [ ] Which icon | the Icon map | as asked |
| - [ ] Size | 20, 16 or 40; `mdpr-save-ico` keeps its class | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Colours | through `--m-*` and `--sf-*` | the theme |

**Not in this task, also** (all phase 2): dropping `mobile-shell.css`, the orange uppercase labels, the tinted KPI tiles and the shift-filter bug.

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove `templates/machine_dpr.html` from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - Check `/machine/<token>` at 375×812, 412×915 and 1366×850, in both looks.
  - Go through the shifts, and the entry sheet opened and cancelled, without saving.
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "Machine DPR uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

#### Task 15: The forbidden page

**Files:** `templates/shop_floor_forbidden.html` (3 spans: `lock` stays `lock`, Home becomes `grid`, and "Track a code" becomes `route`) and the tests.

**Not copied from Weighing:** anything list-related.

**Checklist** for the forbidden page. It isn't a member of the floor-page kind, because it has no station toolbar, but it shares the floor's look. Read on 2026-12-15; the code wins where they disagree.

| | Expected | Settled by |
|---|---|---|
| - [ ] Stylesheets | `m-base.css` first, then the floor's shared files, each on its one shared `?v=` | as asked |
| - [ ] Sprite | included once, first in `<body>` (added in Task 5) | the majority of floor pages |
| - [ ] Toolbar actions | the shared partial | the shared piece |
| - [ ] Template icons | the macro; no Material span | the shared piece |
| - [ ] Which icon | the Icon map | as asked |
| - [ ] Size | 40 for the lock art, 20 in the links | as asked |
| - [ ] Colour | `currentColor` | as asked |
| - [ ] Colours | through `--sf-*` | the theme |

- [ ] **Step 1:** Re-read the checklist before writing. Don't work from memory.
- [ ] **Step 2: Make the test fail.** Remove the page from `NOT_YET_SWAPPED`, then run the tests. Expected: FAIL.
- [ ] **Step 3:** Swap the icons.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.** An admin can't reach this page, so the check reads the template. `test_icon_references_resolve` covers its references.
- [ ] **Step 6: Report it ready for its check.**
  - Whoever dispatched this task sends it to the checker of its kind: the one agent with `ui-consistency:verifying`, kept for every floor page and started at the first. It is never the agent that wrote the page, nor the one calibrated.
  - The dispatcher sends back what the checker reports. Fix it.
- [ ] **Step 7: Commit** with the message "The forbidden page uses the sprite icons".
- [ ] **Step 8: Report the status here:** `done` once the check has passed, or `parked — <why>`.

### Task 16: Drop the Material Symbols font

**Files:**

- Modify: `templates/_shop_floor_fonts.html`. Remove the `material-symbols-local.css` link; Task 17 fills the partial.
- Delete, with `git rm`: `static/css/material-symbols-local.css` and `static/fonts/material-symbols-outlined.woff2`. The service worker's precache list names neither (checked on 2026-12-15).
- Modify: the tests.

- [ ] **Step 1: Write the failing test.** Empty `NOT_YET_SWAPPED`, then add:

```python
def test_material_font_gone():
    assert NOT_YET_SWAPPED == set()
    assert not os.path.exists("static/fonts/material-symbols-outlined.woff2")
    files = UI_FILES() + glob.glob("static/css/*.css")
    assert [f for f in files if re.search(r"material.symbols", read(f), re.I)] == []
```

- [ ] **Step 2: Run the tests.** Expected: FAIL. It lists `_shop_floor_fonts.html`, `material-symbols-local.css` and any rule still naming `.material-symbols-outlined`.
- [ ] **Step 3: Implement.** Delete the two files, and remove the leftover `.material-symbols-outlined` rules. They style nothing by now.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.** On each floor page at 375×812:
  - no resource entry names `material-symbols`;
  - transferred bytes are below Task 0's baseline on a cold load;
  - `ICON_CHECK` gives `{ missing: [], material: 0 }`.
- [ ] **Step 6: Commit** with the message "Drop the Material Symbols font".

### Task 17: Fonts — parked: waiting on the user's yes to download the five IBM Plex woff2 files

**Files:**

- Create, after the yes, from fonts.gstatic.com, Latin subset: `static/fonts/ibm-plex-sans-400.woff2`, `ibm-plex-sans-500.woff2`, `ibm-plex-sans-600.woff2`, `ibm-plex-mono-400.woff2` and `ibm-plex-mono-500.woff2`.
- Modify:
  - `m-base.css`, `shop-floor.css` and `mobile-shell.css`;
  - `styles.css` and `titanium.css`, to drop their Google `@import`s;
  - the floor CSS files, where family names become tokens;
  - `templates/_shop_floor_fonts.html`;
  - the 11 phone templates, whose Google links become desktop-only;
  - `templates/machine_dpr_not_found.html`, which gets a desktop-only Inter link;
  - the tests.

Bump `?v=` for each changed file.

**Interfaces:**

- **In `m-base.css`:**
  - five `@font-face` rules with `font-display: swap`, noted "IBM Plex, SIL Open Font License 1.1";
  - `--m-font: "IBM Plex Sans", system-ui, sans-serif`;
  - `--m-mono: "IBM Plex Mono", ui-monospace, monospace`;
  - `--m-display: var(--m-font)` in both looks.
- **In `shop-floor.css`, the phone aliases:** `--sf-font` and `--sf-font-title` become `var(--m-font)`, and `--sf-font-mono` becomes `var(--m-mono)`.
- **In `mobile-shell.css`:** `--ti-font: var(--m-font)`.

- [ ] **Step 1: Write the failing tests**

```python
FONT_FILES = [f"static/fonts/ibm-plex-{f}.woff2" for f in ("sans-400", "sans-500", "sans-600", "mono-400", "mono-500")]
FLOOR_CSS = ["shop-floor.css", "shop-floor-tabs.css", "weighing.css", "outward.css", "inward.css", "dispatch.css", "lw-floor.css"]
FAMILY = re.compile(r"(?<![\w-])font(?:-family)?\s*:[^;]*(PT Sans|Titillium|Spline Sans Mono|Outfit)")

def test_fonts_self_hosted():
    assert all(os.path.getsize(f) > 10_000 for f in FONT_FILES)
    for css in ("mobile-shell.css", "styles.css", "titanium.css"):
        assert "fonts.googleapis" not in read(f"static/css/{css}"), css
    for page in PHONE_PAGES:
        for tag in re.findall(r"<link[^>]+fonts\.googleapis\.com/css2[^>]*>", read(f"templates/{page}.html")):
            assert 'media="(min-width: 769px)"' in tag, page

def test_no_family_literals_on_phones():
    sources = {f: read(f"static/css/{f}") for f in FLOOR_CSS}
    sources["mobile-shell.css"] = phone_css(read("static/css/mobile-shell.css"))
    for f, css in sources.items():
        assert [sel for sel, body in rules(css) if FAMILY.search(body)] == [], f
```

- [ ] **Step 2: Run the tests.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Family names become tokens.**
    - On the floor: `var(--sf-font)`, `var(--sf-font-title)` and `var(--sf-font-mono)`. On desktop these resolve to today's families.
    - In `mobile-shell.css`: `var(--m-display)`, `var(--m-font)` and `var(--m-mono)`.
  - **Preloads.** `_shop_floor_fonts.html` preloads Sans 400, Sans 600 and Mono 500 with `<link rel="preload" as="font" type="font/woff2" crossorigin media="(max-width: 768px)">`.
  - **Google `@import`s.** Remove them from `mobile-shell.css`, `styles.css` and `titanium.css`. Each page that loads those files already links the same families itself, except machine-not-found, which gets that link.
  - **Google links.** Add `media="(min-width: 769px)"` to every Google `<link rel="stylesheet">` in the phone templates.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Look.**
  - **Phones.** At 375×812 on every phone page:
    - after load, `document.fonts.check('16px "IBM Plex Sans"')` is `true`;
    - no resource entry names `fonts.googleapis.com` or `fonts.gstatic.com`.
  - **Desktop.** At 1366×850, `/weighing`'s body is still PT Sans and `/app`'s is still Inter.
  - **Speed.** First contentful paint is no worse than Task 0's.
- [ ] **Step 6: Commit** with the message "Self-host IBM Plex for phones and stop phones waiting on Google Fonts".

### Task 18: Phase check, then close the plan

- [ ] **Step 1: Screenshots.** At 375×812 and 412×915, in both looks, capture every page touched:
  - the hub: Overview, Production, Inventory, Tools, More open, and the confirm sheet;
  - the floor pages: Weighing, Outward, Inward, Dispatch, Laser welding, Track and Machine DPR;
  - Login.

  Compared with Task 0's, the only differences are fonts, colours, icons and sheets.
- [ ] **Step 2: Speed.** Re-run Task 0's measurements.
  - **Home:** blocking ≤ 0.03 s, longest frame ≤ 0.19 s, 4 API requests, More ≤ 32 ms.
  - **Weighing:** first contentful paint ≤ 0.33 s, DOMContentLoaded ≤ 0.37 s, load ≤ 0.45 s, and the Posted switch frame at about 60 ms.
  - **Every floor page:** transferred bytes at or below the baseline.
  - Record the floor pages' load and tap timings.
- [ ] **Step 3: Console.** It is clean on every page, apart from the known service-worker message in the built-in browser.
- [ ] **Step 4: Tests.** `python -m pytest tests/test_phone_foundation.py -q` passes.
- [ ] **Step 5: The audit checklist.** In the design doc, tick the Foundation items this phase closed. While Task 17 is parked, "Six font families" stays open.
- [ ] **Step 6: Close the plan.** Report what is under `## Decided` with the result. The plan stays open while Task 17 is parked.
