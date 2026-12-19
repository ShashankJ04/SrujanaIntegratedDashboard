# Mobile phase 2 (floor) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Operators land on their own station. Every floor page gets one phone shell: station title, station sheet and bottom bar with Scan in the middle. The design's floor audit items are fixed page by page.

**Architecture:**

- **Landing.** A new `backend/landing.py` holds two pure functions:
  - `landing_path` decides where a signed-in user lands.
  - `mode_cookies` decides which mode cookies a page view sets.
  - `/` and `/login` call the first; an `after_request` hook in `app.py` calls the second.
- **Shell.** One Jinja partial, `templates/_sf_shell.html`, holds the bottom bar and the station data. Its CSS goes in `shop-floor.css` (phone block) and its JS in `sf-ui.js` (`SFUI.shell`). All seven floor pages already load both files.
- **Scan.** The bar's Scan button forwards a click to the page's existing scan button (`#weigh-cam`, `#out-cam` …). That button stays in the DOM and is hidden on phones, so no page's scan code changes.
- **Station sheet.** It is built at tap time with the existing `SFUI.actions` sheet, so it adds no markup.
- **Pages.** Weighing comes first and becomes the reference. Then one task per page applies the shell and that page's audit items.

**Tech Stack:**

- Flask and Jinja, vanilla CSS and JS, no build step.
- pytest 8 for static checks and the pure landing functions.
- Node 22 for the `sf-ui.js` tests, as in phase 1.
- The built-in browser pane, against the user's own server.

**Spec:** `docs/superpowers/specs/2026-12-15-mobile-two-modes-design.md` (approved 2026-12-15). This plan covers its Landing, Floor mode, the floor half of Moments, Phases → 2 and Audit checklist → Floor. Phase 1's plan (`docs/superpowers/plans/2026-12-15-mobile-phase-1-foundation.md`) built the shared layer this one stands on.

## Global Constraints

**From the spec:**

- **Desktop.** "Fonts, colours and the floor shell change only below the phone breakpoint (768 px). … On desktop, floor pages keep the module strip and the top buttons."
- **Anti-goals.**
  - "A floor page that loads more, or responds more slowly, than it does today." See call 8 for the budget.
  - "Anything on a floor page that needs the internet."
  - "Gradients, glows, emoji, coloured tile borders, or a second accent colour."
  - "Operators needing more taps than today to reach their station or to scan."
- **Spacing.** "A 4 px grid. Page edge 16, card padding 16, gap between cards 12, between sections 24. Floor list rows are at least 56 tall and every floor touch target at least 48 (`--sf-touch`)."
- **Type.** "Sentence case everywhere: no uppercase tracked labels, no italic captions."
- **Motion.** One curve, `var(--m-ease-out)`. 150 ms feedback, 250 ms small moves, 420 ms sheets and page changes (280 ms out). "Only transform and opacity animate. With reduced motion, opacity only."
- **Icons.** Sprite only, 20 in bars and rows, 16 inline. "No item uses the same icon as another."
- **No `:has()`** page-wide in phone CSS. Key off body or html classes.
- **Versions.** Every changed static file gets its `?v=` bumped, with one value per file across all templates (`test_asset_versions_agree`).
- **Line endings.** CSS files are CRLF with a BOM; templates are LF. Keep each file's endings.

**From the project:**

- **Never start an app instance.** Every start rewrites the open month's `inventory_report_rows`. Use the user's server at `http://127.0.0.1:5000`. Template and static edits need no restart. **Python edits (Tasks 1 and 2) do restart a reloading server:** tell the user before saving them, and save both tasks' Python changes in one sitting.
- **Browser checks are read-only.** Submit no form. Open and cancel sheets only. Never scan or type a badge on `/lw`. The do-not-press list from phase 1 still holds.
- **Sizes.** Phones at 375×812 and 412×915, desktop at 1366×850.
- **Looks.** `localStorage.setItem('hub_phone_skin', 'floorboard')` or `'light'` (Day), then reload.
- **Look check.** `ICON_CHECK` from phase 1's plan, plus `document.documentElement.scrollWidth <= innerWidth` and no failed requests.
- **Tests.** `tests/` is git-ignored by the project. New tests go in `tests/test_floor_shell.py`, which stays local like `tests/test_phone_foundation.py`. Run with `python -m pytest tests -q`.

## Review Focus

1. **A station phone that a manager signs in on.** The mode cookies belong to the device, so the manager lands on the station if they have its permission, and on `/app` if they don't.
   - **Expected:** never a forbidden page after login.
   - **Pinned by:** `test_landing_last_station_without_permission`.
2. **A stale or tampered `sf_last_station` cookie** (`"admin"`, `"../x"`, a station the user lost).
   - **Expected:** the first permitted station, or `/app`.
   - **Pinned by:** `test_landing_ignores_unknown_station`.
3. **The bar covering a page's own bottom action.** Laser welding, Track and record views each put an action at the bottom edge.
   - **Expected:** only one bottom bar is visible at a time.
   - **Pinned by:** `test_bar_hides_for_record_views` and each page task's look step, which counts visible fixed bottom bars.
4. **The on-screen keyboard pushing the bar up over a field.**
   - **Expected:** the bar is hidden while a text field has focus.
   - **Pinned by:** `test_shell_keyboard_flag` (Node).
5. **Scan from the bar on a page whose own scan button is missing or disabled** (Machine DPR before a machine loads; Track on an item view).
   - **Expected:** the bar's Scan does nothing harmful, and is hidden when there's no target.
   - **Pinned by:** `test_shell_scan_needs_target` (Node).

## Calls made in this plan (please check)

1. **Cookies come from an `after_request` hook,** not from each route. One place, testable as a pure function; the design left this to the builder.
2. **Scan hand-off.** The bar forwards a click to the page's own scan button. That keeps native scanning, the browser camera, photo pick and each page's routing exactly as they are.
3. **The scan moment is a rise, not a new sheet.** The design asks for the record to open "as a sheet rising from the bar". Record views carry long forms and have their own history entries (`sf-nav.js`), so moving them into a sheet would rewrite four pages. Instead:
   - the record view enters with the sheet motion (rise and fade, 420 ms);
   - the bar hides;
   - the main action sits at the bottom edge.
   The result looks the same for the operator.
4. **Haptic on a read** is `navigator.vibrate(12)` in `shop-floor-scan.js`. The APK's manifest has no `VIBRATE` permission, and the Android app is out of scope, so floor phones stay silent until the APK adds that permission. Browsers on HTTPS buzz. The one-line APK edit is written up in `android/PENDING_APK_CHANGES.md`.
5. **Laser welding's idle "Scan badge" bar goes on phones.** The bar's Scan does the same thing. The badge field reads "Scan a badge or a QA tag", and `#lwf-cam` scans either. Once an operator is on the device, the page's own action bar shows and the floor bar hides.
6. **Station icons.** Weighing `scale`, Outward DC `send`, Inward `inbox`, Dispatch `truck`, Laser welding `flame`, Machine DPR `factory`, Track `route`, Scan `qr-finder`, Dashboard `grid`, Log out `log-out`, Sign in `log-in`. All are in the sprite today.
7. **Coloured left borders** on Outward, Inward and Laser welding cards become a small status dot before the title, in the same tone. The neutral 1–2 px hairlines are not "coloured" and stay.
8. **Weight budget.** The shell adds about 3 KB to each floor page, transferred and uncompressed together: partial, CSS and JS. Anything over +3 KB on a page is a finding. Machine DPR drops `mobile-shell.css` (357 KB) in Task 9, which more than pays for it there.
9. **Laser welding task colours** (`#6d5bd0` purple, `#0f766e` teal) stay. They are categories with a meaning, not a second accent. Literal copies of the accent (`#c4511a`) become `var(--sf-primary)`.
10. **Page tasks reference one shared checklist** (F1–F10, below) instead of repeating it. Execution is Native, so one context reads the whole plan.

## Decided

Nothing yet.

## Not in this phase

- QR code payloads. The user decided on 2026-12-20 that printed codes stay as they are.
- The office side (More groups, Overview, hub sections): phases 3 and 4.
- Fonts (phase 1 Task 17, parked on the download).
- The APK (`VIBRATE` permission, native haptics). It's written up in `android/PENDING_APK_CHANGES.md`.

## Floor page checklist

Every page task applies these, plus its own items. The test for each is named.

- **F1 Shell.** The page includes `_sf_shell.html` with its `sf_station` and `sf_scan_target`, and gets added to `SHELL_PAGES` in `tests/test_floor_shell.py`. — `test_page_includes_shell`
- **F2 Strip and top buttons on phones.** `.sf-tabs`, `.sf-top-actions` and the page's scan button are hidden below 769 px. The station title shows instead. Desktop is unchanged. — `test_shell_phone_only`
- **F3 Record views hide the bar.** The page's record or entry state sets a body class from the list in Task 3. — `test_bar_hides_for_record_views`
- **F4 Sentence case.** No `text-transform: uppercase` that applies on phones in the page's CSS or in rules the page uses in `shop-floor.css`. Where desktop shares the rule, move the declaration into a `@media (min-width: 769px)` block. Also no italic captions. — `test_no_uppercase_on_phones`
- **F5 No page-wide `:has()`.** `html:has(…)` and `body:has(…)` become classes. Element-scoped `:has()` (a card looking at its own child) stays. — `test_no_page_wide_has`
- **F6 No coloured left borders** on cards (call 7). — `test_no_coloured_card_borders`
- **F7 States.**
  - Loading is a skeleton of three rows: `SFUI.stateHtml("skeleton")`.
  - Empty says what is happening and what to do next, in sentence case with no full stop.
  - A failure uses `sf-state--error` with Retry.
  - Look step only.
- **F8 Colour literals.** Hex values in the page's CSS that copy a ramp value become the token, e.g. `#c4511a` → `var(--sf-primary)` and `#64748b` → `var(--sf-muted)`. Reds become `var(--m-bad)`, with soft tints from `color-mix(in srgb, var(--m-bad) 12%, transparent)`. — `test_no_ramp_literals`
- **F9 Rows and spacing.** List rows are at least 56 px tall, cards have 16 px padding, and cards sit 12 px apart. Look step: measure the first row.
- **F10 The finder mark** sits before scannable codes (bin, lot, DC) in list rows and record headers at 16 px, and is the code field's leading icon in place of `search`. Look step.

**Look step for every page task**, at 375×812 in both looks, then 412×915, then desktop 1366×850:

- `ICON_CHECK` shows `missing: []`, `mat: 0`, the width check passes, and `bad: []`.
- Exactly one fixed bottom bar is visible in list view, and none in record view. Count elements whose computed `position` is `fixed`, sit at `bottom: 0` and are visible.
- Tap the station title: the sheet lists only permitted stations, with the current one marked. Cancel it.
- Tap Scan in the browser: the camera panel opens. Cancel it.
- Desktop: module strip and top buttons as before, and no bar.
- Screenshots go to `<scratchpad>/phase2/after/<page>-<look>-<size>.png`.

---

## Tasks

### Task 0: Baseline

**Files:** none. Notes go in `<scratchpad>/phase2/`.

- [ ] **Step 1: Check the server.** Open `http://127.0.0.1:5000/app`.
  - **Expected:** the hub, signed in. If not, ask the user.
- [ ] **Step 2: Record the baseline.** For `/weighing`, `/outward`, `/inward`, `/dispatch`, `/lw`, `/track` and `/machine/<token>`, at 375×812 in Floorboard, record:
  - transferred bytes: the sum of `encodedBodySize` over resources, plus the navigation entry;
  - first contentful paint, DOMContentLoaded and load;
  - the taps to reach Scan.
  - **Saved to:** `phase2-baseline.json`, with screenshots in `before/`. The machine token comes from the `sf_machine_path` cookie; if there is none, ask the user.
- [ ] **Step 3: Confirm a clean tree.**
  - **Expected:** `git status --short` prints nothing.

### Task 1: Landing

**Files:**
- Create: `backend/landing.py`
- Modify: `backend/app.py` (`index`, `login`, a new `after_request` hook, and the context processor)
- Test: `tests/test_floor_shell.py`

**Interfaces:**
- Produces:
  - `STATIONS: tuple = ("weighing", "outward", "inward", "dispatch", "lw")`, in landing order.
  - `STATION_LABELS: dict`: `{"weighing": "Weighing", "outward": "Outward DC", "inward": "Inward", "dispatch": "Dispatch", "lw": "Laser welding"}`.
  - `landing_path(user: Optional[dict], perms: Dict[str, bool], cookies: Mapping[str, str]) -> str`.
  - `last_station(perms: Dict[str, bool], cookies: Mapping[str, str]) -> str`: the permitted last station or the first permitted one, `""` when the user has none.
  - `mode_cookies(path: str) -> Dict[str, str]`.
  - The context variables `sf_last_station` (str) and `sf_station_labels` (`STATION_LABELS`) on every template. Both go in now, so Task 2 needs no Python change.

- [ ] **Step 1: Write the failing tests** in `tests/test_floor_shell.py`. Import with `sys.path.insert(0, ROOT)` and `from backend import landing`. `backend/landing.py` must import nothing from Flask, so the tests start no app.

```python
ALL = {"track": True, "weighing": True, "outward": True, "inward": True, "dispatch": True, "lw": True}
NONE = {k: False for k in ALL}
U = {"userId": 7, "login": "op"}

def test_landing_signed_out():
    assert landing.landing_path(None, NONE, {}) == "/login"

def test_landing_admin_goes_to_app():
    assert landing.landing_path({"userId": 43}, ALL, {"sf_last_station": "inward"}) == "/app"

def test_landing_office_mode():
    assert landing.landing_path(U, ALL, {"ops_mode": "office"}) == "/app"

def test_landing_last_station():
    assert landing.landing_path(U, ALL, {"ops_mode": "floor", "sf_last_station": "dispatch"}) == "/dispatch"

def test_landing_first_station_in_order():
    perms = dict(NONE, inward=True, lw=True)
    assert landing.landing_path(U, perms, {}) == "/inward"

def test_landing_last_station_without_permission():
    perms = dict(NONE, outward=True)
    assert landing.landing_path(U, perms, {"sf_last_station": "dispatch"}) == "/outward"

def test_landing_ignores_unknown_station():
    for bad in ("admin", "../x", "", "WEIGHING "):
        assert landing.landing_path(U, dict(NONE, weighing=True), {"sf_last_station": bad}) == "/weighing"

def test_landing_no_station():
    assert landing.landing_path(U, dict(NONE, track=True), {}) == "/app"

def test_mode_cookies():
    assert landing.mode_cookies("/weighing") == {"ops_mode": "floor", "sf_last_station": "weighing"}
    assert landing.mode_cookies("/lw") == {"ops_mode": "floor", "sf_last_station": "lw"}
    assert landing.mode_cookies("/app") == {"ops_mode": "office"}
    for p in ("/track", "/machine/abc", "/sd/1", "/api/x", "/weighing/x", "/login"):
        assert landing.mode_cookies(p) == {}
```

- [ ] **Step 2: Run them.** `python -m pytest tests/test_floor_shell.py -q`
  - **Expected:** errors on `from backend import landing`.
- [ ] **Step 3: Implement `backend/landing.py`.**
  - Admin is `user.get("userId") == 43`. Import `SHOP_FLOOR_ADMIN_ID` lazily or copy the literal with a comment; `auth.py` imports Flask.
  - A cookie value counts only if it is exactly a key of `STATIONS`.
  - `mode_cookies` matches exact paths only.
- [ ] **Step 4: Run them.**
  - **Expected:** 9 passed.
- [ ] **Step 5: Wire `app.py`.** Tell the user first that saving restarts their server (Global Constraints).
  - `index()`: a signed-in user goes to `redirect(landing_path(user, shop_floor_perms(user), request.cookies))`.
  - `login()` GET for a signed-in user: the same.
  - `login()` POST: `dest` defaults to `landing_path(user_info, shop_floor_perms(user_info), request.cookies)`. A safe `next` still wins.
  - `@app.after_request`: for `GET` with status 200, set each `mode_cookies(request.path)` cookie with `max_age=365*24*3600`, `path="/"`, `samesite="Lax"` and `httponly=True`.
  - Context processor: add `sf_last_station = last_station(g.sf_perms, request.cookies)` and `sf_station_labels = STATION_LABELS`.
- [ ] **Step 6: Check it live.**
  - `/weighing` then `/` lands on `/weighing`.
  - `/app` then `/` lands on `/app`.
  - The cookies are httponly, so set them by visiting pages rather than from script.
- [ ] **Step 7: Commit.**

```bash
git add -- backend/landing.py backend/app.py
git commit -m "Land operators on their station, managers on Overview" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" -- backend/landing.py backend/app.py
```

### Task 2: The shell, on Weighing (the reference)

**Files:**
- Create: `templates/_sf_shell.html`
- Modify:
  - `templates/weighing.html`, `templates/_shop_floor_actions.html`
  - `static/css/shop-floor.css`
  - `static/js/sf-ui.js`, `static/js/shop-floor-scan.js`
  - `?v=` in every template that links the changed files
- Test: `tests/test_floor_shell.py`, `tests/sf_shell.test.js` (Node, run by a pytest wrapper as in phase 1)

**Interfaces:**
- Consumes: `sf_station_labels`, `sf_last_station` (Task 1), `sf_perms`, `machine_dpr_path`, `user`.
- Produces:
  - **Partial parameters:** `sf_station` (`'weighing'|'outward'|'inward'|'dispatch'|'lw'|'track'|'dpr'`) and `sf_scan_target` (an element id, or `''`).
  - **Markup:**
    - `<nav class="m-tabbar sf-bar" aria-label="Station">` holding three `a.m-tabbar__link` or `button.m-tabbar__link`. The middle one is `button.sf-bar__scan[data-sf-scan="<id>"]`.
    - `<button class="sf-station" data-sf-stations>` inside `.sf-topbar`, holding `<span class="sf-station__name">` and `chevron-down`.
    - `<script>window.SF_STATIONS = [...]</script>`: `{key, label, href, icon, current}` for each permitted station, then Machine DPR when `machine_dpr_path` is set, then Dashboard for signed-in users, then Log out or Sign in.
  - **JS:** `SFUI.shell = { init(), keyboardOpen(): boolean }`. `init()` runs on DOMContentLoaded.
  - **Classes:** `body.sf-has-bar` and `html.sf-kb-open`.

- [ ] **Step 1: Write the failing tests.**

```python
SHELL_PAGES = ["weighing"]          # each page task appends its page

@pytest.mark.parametrize("page", SHELL_PAGES)
def test_page_includes_shell(page):
    t = read(f"templates/{page}.html")
    assert "{% include '_sf_shell.html' %}" in t
    m = re.search(r"set sf_scan_target = '([\w-]*)'", t)
    assert m, "sf_scan_target not set"
    assert not m.group(1) or f'id="{m.group(1)}"' in t

def test_shell_phone_only():
    css = _strip_comments(read("static/css/shop-floor.css"))
    ph = phone_css(css)
    for sel in (".sf-tabs", ".sf-top-actions", "[data-sf-scan-src]"):
        assert re.search(re.escape(sel) + r"[^{]*\{[^}]*display:\s*none", ph), sel
    # outside the phone block the bar and title are hidden
    assert re.search(r"\.sf-bar[^{]*,[^{]*\.sf-station[^{]*\{[^}]*display:\s*none", css.replace(ph, ""))

BAR_HIDERS = ["weigh-detail-open", "out-detail-open", "in-detail-open", "dsp-detail-open",
              "has-actionbar", "m-sheet-open", "sf-record-open"]

def test_bar_hides_for_record_views():
    ph = phone_css(read("static/css/shop-floor.css"))
    for cls in BAR_HIDERS + ["sf-kb-open"]:
        assert re.search(r"\." + cls + r"\b[^{]*\.sf-bar", ph), cls
```

  Node (`tests/sf_shell.test.js`) loads `sf-ui.js` in a minimal DOM stub, as phase 1's sf-ui test does:
  - `test_shell_keyboard_flag`: focusing an `input[type=text]` sets `html.sf-kb-open`; focusing a checkbox doesn't; blur clears it.
  - `test_shell_scan_needs_target`: with `data-sf-scan="weigh-cam"` and no such element, `init()` hides the Scan item, and a click throws nothing. With the element present, a click on the bar's Scan calls its `click()` once.

  Also add `weighing.html`'s scan button to the test's expectations: it must carry `data-sf-scan-src`.

- [ ] **Step 2: Run them.** `python -m pytest tests/test_floor_shell.py -q`
  - **Expected:** the new tests fail; Task 1's pass.
- [ ] **Step 3: Write `_sf_shell.html`.**
  - Labels come from `sf_station_labels` (Task 1).
  - Bar item 1:
    - on a station page, that station;
    - on Track, `sf_last_station` (omitted when `""`);
    - on Machine DPR, the machine page (`/machine/<token>`).
  - Item 2 is Scan, labelled "Scan", with icon `qr-finder`.
  - Item 3 is Track (`route`). It's omitted without `sf_perms.track`, and marked `active` on Track.
  - Anonymous on Machine DPR: items 1 and 2 only, and the sheet offers Sign in (`url_for('login', next=request.path)`).
  - Icons per call 6.
- [ ] **Step 4: CSS** in `shop-floor.css`.
  - **Outside the phone block:** `.sf-bar, .sf-station { display: none; }`.
  - **In the phone block:**
    - `.sf-tabs`, `.sf-top-actions` and `[data-sf-scan-src]`: `display: none`.
    - `.sf-station`: 20 px title, `--sf-ink`, `chevron-down` at 16 px, min height 48.
    - `.sf-bar__scan`: accent-filled 56 px circle raised 12 px above the bar, white `qr-finder` at 20, label below in `--m-dock-ink`. Press `scale(var(--m-press))`.
    - `body.sf-has-bar` pads the page bottom: `calc(64px + 16px + env(safe-area-inset-bottom, 0px))`.
    - The hide rule: for each class in `BAR_HIDERS` plus `html.sf-kb-open`, the bar gets `transform: translateY(110%); opacity: 0; pointer-events: none`. It transitions at `var(--m-dur-medium)` on the way in and 280 ms on the way out, with `var(--m-ease-out)`. Reduced motion: opacity only.
  - The bar reuses `.m-tabbar` from `m-base.css`; add only what differs.
- [ ] **Step 5: JS** in `sf-ui.js`.
  - `SFUI.shell.init()`:
    - adds `body.sf-has-bar` when `.sf-bar` exists;
    - wires `[data-sf-stations]` to `actions("Stations", SF_STATIONS…)`, with the current item's `sub` "You are here";
    - wires `[data-sf-scan]` to forward the click, or hides it when the target is missing;
    - sets `html.sf-kb-open` on `focusin` of a text-entry control (input types other than checkbox, radio, button, submit, range, file and color; textarea; select; `[contenteditable]`), and clears it on `focusout` after one frame when no such control has focus.
  - `shop-floor-scan.js`: when `capture()` resolves with a non-empty text, call `navigator.vibrate && navigator.vibrate(12)` inside `try`. Put this comment above it: `// The APK stays silent until it declares VIBRATE: see android/PENDING_APK_CHANGES.md ("Vibrate on a scan").`
- [ ] **Step 6: Weighing.**
  - `{% set sf_station = 'weighing' %}{% set sf_scan_target = 'weigh-cam' %}{% include '_sf_shell.html' %}` before the page's scripts.
  - The station title button goes in `.sf-topbar`.
  - `data-sf-scan-src` goes on `#weigh-cam`.
  - Then the page's own F2–F10 items. Weighing's audit lines:
    - `weighing.css:884` `html:has(body.weighing-body)` → `html.weighing-html`;
    - `weighing.css:1929` and `shop-floor.css:1510` `body:has(.weigh-layout.is-card)` → `body.weigh-card-open`, which `weighing.js` toggles wherever it toggles `is-card`;
    - `#64748b` → `var(--sf-muted)`;
    - F10 marks on bin codes.
- [ ] **Step 7: Bump `?v=`** for every changed file in every template. Run `python -m pytest tests -q`.
  - **Expected:** all pass.
- [ ] **Step 8: Look step** (Floor page checklist) on `/weighing`.
  - Open a bin card: the bar is gone and the card's main action sits at the bottom. Back: the bar returns.
  - Focus the code field: the bar hides.
- [ ] **Step 9: Measure.**
  - **Expected:** transferred bytes ≤ baseline + 3 KB (call 8).
- [ ] **Step 10: Commit** ("Floor shell: station title, station sheet and Scan bar, on Weighing").

### Task 3: The record rise and the shared states

**Files:** `static/css/shop-floor.css`, `static/js/sf-ui.js`, `?v=`; test `tests/test_floor_shell.py`.

**Interfaces:**
- Produces:
  - `SFUI.stateHtml("skeleton")`: three `.sf-skel` rows, each 56 tall, with no icon.
  - The class `body.sf-record-open`, which pages without a detail class set for their record or entry state.
  - The keyframes `sf-rise` (translateY 24 px → 0, opacity 0 → 1, 420 ms, `var(--m-ease-out)`). It applies to the first child that a record view shows: `.weigh-detail`, `.out-posted-detail`, `.in-detail`, `.dsp-detail` and `.sf-rec`.

- [ ] **Step 1: Failing tests.**
  - `test_skeleton_state`: Node. `stateHtml("skeleton")` holds exactly 3 `.sf-skel` and no `role="alert"`.
  - `test_rise_respects_reduced_motion`: `sf-rise` appears inside a `prefers-reduced-motion: reduce` block with only `opacity` in its keyframes, or with `animation: none`.
- [ ] **Step 2: Run them.**
  - **Expected:** both fail.
- [ ] **Step 3: Implement.** `.sf-skel` is a `--sf-subtle` block with a 14 px radius. It has no shimmer: "nothing loops except a real loading state", and a skeleton is static.
- [ ] **Step 4: Run.**
  - **Expected:** pass.
- [ ] **Step 5: Weighing** now uses the skeleton for its first list load, and the rise on its bin card. Look step.
- [ ] **Step 6: Commit** ("Floor: record views rise from the bar; skeleton loading").

### Task 4: Outward DC

**Files:** `templates/outward.html`, `static/css/outward.css`, `static/js/outward.js`, `shop-floor.css` rules under `body.outward-body`, `?v=`.

- [ ] **Step 1:** Append `"outward"` to `SHELL_PAGES`. Run the tests.
  - **Expected:** the F1 and F2 checks for outward fail.
- [ ] **Step 2:** Shell with `sf_station='outward'` and `sf_scan_target='out-cam'`, then F2–F10.
  - **F5:** `outward.css:1287–1290` are element-scoped (`.out-posted-desk__facts:has(…)`) and stay.
  - **F6:** `.out-pick` left borders (`outward.css:618`, `674–676`) and the `inset 4px 0 0` shadow (`:1778`) become status dots.
  - **Sheets:** they use the shared 420 / 280 ms timing. Today they run 220 / 180; find the literal durations in `outward.js` / `outward.css` and use `--m-dur-*`.
- [ ] **Step 3:** Tests pass. Bump `?v=`. Look step on the list and on an open draft. **Do not press** `#out-hdr-done`, `#out-confirm` or the delete-draft trash.
- [ ] **Step 4: Commit** ("Outward DC: floor shell and audit fixes").

### Task 5: Inward

**Files:** `templates/inward.html`, `static/css/inward.css`, `static/js/inward.js`, `?v=`.

- [ ] **Step 1:** Append `"inward"` to `SHELL_PAGES`. Add `test_inward_empty_state`: `inward.js` contains `Nothing waiting to receive`.
  - **Expected:** red.
- [ ] **Step 2:** Shell with `sf_station='inward'` and `sf_scan_target='in-cam'`, then F2–F10.
  - **Empty pending list** (audit: "a blank page"): `stateHtml("empty", "Nothing waiting to receive", "Scan a DC or check Track")`. Add two buttons under it, Scan and Track, which reuse the bar's targets (`data-sf-scan="in-cam"`, `href="/track"`).
  - Find the path that leaves the page blank today: open `/inward` with a range that has no pending DCs, at 375 px, and see which element is empty. The existing `in-empty` text at `inward.js:1073` covers one path; the blank page is another.
  - **F6:** `inward.css:407–413` and `:3264`.
  - **Phase 1 deferred:** `closePartSheet`'s reopen race. A sheet reopened within 160 ms of closing hides itself. Clear the pending hide timer on open. Test: Node, or the look step opening, closing and reopening within 100 ms.
- [ ] **Step 3:** Tests pass. Bump `?v=`. Look step. **Do not press** `#in-qa-sheet-save`, `#in-part-sheet-save` or `#in-submit`.
- [ ] **Step 4: Commit** ("Inward: floor shell, an empty state, audit fixes").

### Task 6: Dispatch

**Files:** `templates/dispatch.html`, `static/css/dispatch.css`, `static/js/dispatch.js`, `?v=`.

- [ ] **Step 1:** Append `"dispatch"` to `SHELL_PAGES`. Add `test_range_toggle_matches_date_field`: in phone CSS, `.dsp-range-btn` (or its group) has `min-height: var(--sf-touch)`, and so does the date field it sits beside.
- [ ] **Step 2:** Shell with `sf_station='dispatch'` and `sf_scan_target='dsp-cam'`, then F2–F10.
  - **Day/Month toggle:** 48 px tall, the same as the date field (audit). Measure both at 375; they differ by no more than 1 px.
  - **Crowded rows** (audit): `.dsp-pick` gets 16 px padding, 4 px between its lines, 12 px between cards and a minimum height of 56. Meta joins with " · " on one muted 13 px line. The part number keeps the full width, as in Track's header fix.
  - **Speed:** on the user's PC, the list load had a 176 ms long task and a 222 ms frame gap (`?perf=1`). Find the cause with the Performance panel, likely building every row at once, and bring the worst long task under 100 ms on the PC.
  - **F8:** the void reds (`#fef2f2`, `#fecaca`, `#fca5a5`, `#fee2e2`, `#fff5f5`) become `var(--m-bad)` and its 12 % / 24 % mixes.
  - **Sheets:** 420 / 280 ms, as on Outward.
- [ ] **Step 3:** Tests pass. Bump `?v=`. Look step on the list and on a posted dispatch.
  - **Do not press:** `#dsp-submit`, `#dsp-switch-short`, `#dsp-add-query-go`, `#dsp-browse-add`, `#dsp-add-scan-cta`, `#dsp-cam` (open the camera only through the bar, then cancel), `[data-del]`.
- [ ] **Step 4: Commit** ("Dispatch: floor shell, roomier rows, audit fixes").

### Task 7: Laser welding

**Files:** `templates/lw_floor.html`, `static/css/lw-floor.css`, `static/js/lw_floor.js`, `?v=`.

- [ ] **Step 1:** Append `"lw"` to `SHELL_PAGES`. Add `test_lw_idle_bar_on_phones`: `lw_floor.js`'s `renderBar` leaves `#lwf-bar` empty and drops `has-actionbar` when `document.querySelector(".sf-bar")` is shown (`getComputedStyle(…).display !== "none"`).
- [ ] **Step 2:** Shell with `sf_station='lw'` and `sf_scan_target='lwf-cam'`, then F2–F10.
  - Call 5: the idle "Scan badge" bar goes on phones; desktop keeps it.
  - **F5:** `lw-floor.css:603` `html:has(body.lwf-body)` → `html.lwf-html` on the template's `<html>`. `:441` is element-scoped and stays.
  - **F6:** `lw-floor.css:213`, `578`, `582–583` and `666–668` become dots. `#94a3b8` → `var(--sf-faint)`.
  - **Day/Month toggle:** as on Dispatch.
  - **F8:** `#c4511a` → `var(--sf-primary)` (call 9).
  - **Toast:** `lwf-toast` stays (LW doesn't load `phone-ui.js`). Its motion uses the tokens.
- [ ] **Step 3:** Tests pass. Bump `?v=`. Look step on the list and the Done tab. Open a running task's detail read-only.
  - **Do not press:** `#lwf-start`, `#lwf-save`, `#lwf-cancel-task` or `[data-print]`. Never scan or type a badge.
- [ ] **Step 4: Commit** ("Laser welding: floor shell, audit fixes").

### Task 8: Track

**Files:** `templates/track.html`, `static/js/track.js`, `shop-floor.css` rules under `.sf-track-body`, `?v=`.

- [ ] **Step 1:** Append `"track"` to `SHELL_PAGES`.
  - On item views (`track_kind != 'search'`), `sf_scan_target` is `''`: the bar shows no Scan, and the page's own action bar shows as now.
  - Add `test_track_recent_title_sentence_case`: no `uppercase` on `.sf-sec__title` in phone CSS.
- [ ] **Step 2:** Shell with `sf_station='track'` and `sf_scan_target='track-cam'` on the search page, then F2–F10.
  - **Bar:** item 1 is the last station (Task 1). Track's item is active.
  - **"RECENTLY VIEWED"** (audit): the uppercase comes from `.sf-sec__title`. F4 fixes it everywhere that class is used.
  - **Swipe-to-close** (phase 1 deferred): add the grab-and-head swipe-down to `SFUI.sheetShow` sheets on pages without `phone-ui.js`, i.e. Track, Inward and LW. Copy the threshold and velocity from `phone-ui.js` and name them as constants. Test: Node. A pointerdown, a pointermove of 120 px down and a pointerup on `.m-sheet__head` call `sheetHide`.
- [ ] **Step 3:** Tests pass. Bump `?v=`. Look step on `/track`, `/sd/5843`, `/cs/<id>` (from the dispatch's uplink) and a lot. On item views, the floor bar is absent and the page's action bar shows. Track's QA sheet closes only with `#in-qa-sheet-close`.
- [ ] **Step 4: Commit** ("Track: floor shell, sentence-case titles, swipe on every floor sheet").

### Task 9: Machine DPR

**Files:**
- `templates/machine_dpr.html`, `templates/machine_dpr_not_found.html`
- `static/js/machine_dpr.js`
- a new `static/css/machine-dpr.css`
- `static/css/mobile-shell.css` (rules removed), `?v=`

**Interfaces:**
- Produces: `machine-dpr.css`, linked only by the two Machine DPR templates, which holds every `body.machine-dpr-body` rule that used to live in `mobile-shell.css`.

- [ ] **Step 1: Failing tests.**
  - `test_mdpr_jump_clears_shift`: in `machine_dpr.js`, the `mdpr-empty-jump` click handler calls `setActiveShift("")` before `load()`.
  - `test_mdpr_without_mobile_shell`: neither Machine DPR template links `mobile-shell.css`.
  - Append `"machine_dpr"` to `SHELL_PAGES`.
- [ ] **Step 2: Run them.**
  - **Expected:** red.
- [ ] **Step 3: The jump bug** (audit). "Show <date>" switches the shift filter to All, then loads.
- [ ] **Step 4: Leave `mobile-shell.css`.**
  - List the classes in the Machine DPR markup and JS, then every `mobile-shell.css` rule that matches any of them: the 213 `body.machine-dpr-body` rules, plus shared ones such as `.m-sheet*` overrides or tokens.
  - Move the Machine DPR rules into `machine-dpr.css`, keeping each media block. Rules already in `m-base.css` or `shop-floor.css` are not copied.
  - Unlink `mobile-shell.css` from both templates.
  - Compare screenshots before and after at 375 and 1366, in both looks, with the shift filter on All and on a shift, an open part sheet and the empty state. Any difference that isn't one of Step 5's fixes is a bug to fix before going on.
- [ ] **Step 5: Audit items.**
  - Labels: no uppercase, and colour `--sf-muted`, not orange.
  - The three KPI tiles: one surface (`--sf-surface`, hairline), no tints.
  - Blue text and chip → `--sf-ink` / `--sf-muted` and the neutral chip.
  - "100 nos": the figure and its unit stay on one line (`white-space: nowrap`, unit muted after the number).
  - Empty state: spacing on the 4 px grid, 12 between lines and 16 above the button.
  - The 5 hand-written sprite `<svg>` blocks become `SFUI.icon(…)` (phase 1 deferred).
- [ ] **Step 6: Shell.** `sf_station='dpr'`, `sf_scan_target='mdpr-cam'`.
  - The title names the machine: `machine_dpr.js` sets `.sf-station__name` once the machine loads.
  - Anonymous: Sign in in the sheet.
  - The entry sheet uses `m-sheet-open`, so the bar hides.
- [ ] **Step 7:** Tests pass. Bump `?v=`. Look step, signed in and in a private tab signed out. Measure.
  - **Expected:** transferred bytes well under the baseline.
  - **Do not press** `#mdpr-sheet-save`, `#mdpr-bin-sheet-save` or any "Add to bin".
- [ ] **Step 8: Commit** ("Machine DPR: own stylesheet, floor shell, audit fixes").

### Task 10: Login and the forbidden page

**Files:** `templates/login.html`, `templates/shop_floor_forbidden.html`, their CSS rules, `?v=`.

- [ ] **Step 1:** Add `test_login_has_no_shell`: neither template includes `_sf_shell.html`.
- [ ] **Step 2:** F4–F8 on both pages. Login keeps the sign-in form as the main action and "Scan QR" for machine operators. The forbidden page's "Log in" keeps its `next`.
- [ ] **Step 3:** Tests pass. Look step: no bar, and both looks. **Sign in nowhere;** view `/login` in a private tab.
- [ ] **Step 4: Commit** ("Login and forbidden page: floor look").

### Task 11: Shared clean-ups left from phase 1

**Files:** `static/css/m-base.css`, `static/js/sf-ui.js`, `static/js/phone-ui.js`, `tests/test_phone_foundation.py`, `?v=`.

- [ ] **Step 1: Failing tests.**
  - `test_one_red`: `m-base.css` has no `#b5473a`.
  - `test_sheet_hide_clears_lock` (Node): `SFUI.sheetHide` on the last open sheet removes `body.m-sheet-open`. With a PhoneUI sheet and an SFUI sheet open, closing both leaves `html` overflow unset.
  - `test_icon_references_resolve` also scans each page's `ico('…')` / `icon("…")` calls, and `MATERIAL_NAMES` adds the one-word names `close`, `home`, `edit`, `add`, `remove`, `done` and `search_off`.
- [ ] **Step 2: Run them.**
  - **Expected:** red.
- [ ] **Step 3: Fix.**
  - `#b5473a` → `var(--m-bad)`.
  - `anySheetOpen` ignores `.is-closing`.
  - Call `PhoneUI.setSheetOpen(false)` after `sheetHide`'s unlock when `PhoneUI` exists.
- [ ] **Step 4:** Tests pass. Bump `?v=`. **Commit** ("Phone layer: one red, sheet lock cleared, tighter icon checks").

### Task 12: Phase check, then close the plan

- [ ] **Step 1: Screenshots.** At 375×812 and 412×915, in both looks: every floor page in list and record view, the station sheet open, the bar hidden with the keyboard, and login. Desktop 1366×850 for every floor page.
  - **Expected:** desktop matches Task 0, apart from F4–F8.
- [ ] **Step 2: Speed.** Re-run Task 0.
  - Every floor page is within call 8's budget; Machine DPR is lower.
  - Taps to Scan are ≤ the baseline: one tap from any list view.
  - Re-run phase 1's home and More checks: blocking ≤ 0.03 s, longest frame ≤ 0.19 s, 4 API requests, More ≤ 32 ms.
- [ ] **Step 3: An older phone.** Ask the user to open each floor page with `?perf=1` on the oldest floor phone, on the floor's Wi-Fi with no internet. They then screenshot the Speed panel and switch it off with `?perf=0` (see `static/js/perf-log.js`).
  - **Expected:** no red cells. Red means paint > 1 s, ready > 1.5 s, load > 3 s, a long task > 200 ms, a tap > 200 ms or a frame gap > 100 ms.
  - Any red cell is a finding, fixed before the plan closes.
  - On the user's PC on 2026-12-20, Dispatch already showed a 176 ms long task and a 222 ms frame gap while loading. Task 6 looks at that first.
- [ ] **Step 4: Landing.** Repeat Task 1, Step 6.
- [ ] **Step 5: Console.** Clean on every page, apart from the known service-worker message.
- [ ] **Step 6: Tests.** `python -m pytest tests -q`
  - **Expected:** all pass.
- [ ] **Step 7: Tick the design doc's Audit checklist → Floor** items closed. Commit the design doc.
- [ ] **Step 8: Close.** Report `## Decided` and the rulings with the result. Leave the branch unpushed.
