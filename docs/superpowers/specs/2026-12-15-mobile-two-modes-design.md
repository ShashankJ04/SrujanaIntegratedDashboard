# Mobile redesign: two modes, one system

Date: 2026-12-15 · Branch: `UIUXImprovements` · Status: draft, waiting for approval

## Why

The Operations Hub has two audiences on phones:

- **Floor:** operators at stations and machines. All day they scan QR bin tags and enter weights, receipts, dispatches, welds and machine output. They use cheap Android phones running the Operations Hub APK, a WebView pointed at the LAN server. This is the most-used part of the app.
- **Office:** management, who watch production, inventory, tools and reports in the `/app` hub.

Today both audiences come in the same way: login sends everyone to `/app`. Operators then have to find their station in a flat 15-item More list that mixes floor tools with management screens. On phones the two halves are styled separately: six font families, two icon sets, two sheet components, slightly different colours. The phone UI also has alignment and consistency faults (see the audit checklist).

The user wants it to feel like a modern, iOS-like app: snappy, with subtle but catchy motion, and nothing that looks generated. The floor experience should be really easy.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A, picked** | **Two modes, one system.** One login and one design language, but two homes. Permissions and last use decide where you land. Floor pages stay separate, light pages, and the office stays the `/app` app. | Two navigation layouts to maintain, each kept simple. |
| B | One app, one menu: fold the floor screens into `/app`. | One structure, but operators load the management shell on every visit (titanium.css 314 KB + mobile-shell.css 357 KB + hub JS), and the menu stays crowded. |
| C | Restyle only: fix alignment and looks, keep today's structure. | Cheapest, but operators and managers keep wading through each other's tools. |

The user picked A on 2026-12-15.

## Goals

1. Operators open the app on their station, scan with one thumb, and never pass through management screens unless they choose to.
2. Managers open the app on Overview. More is grouped, with nothing repeated.
3. Both modes share one colour ramp, one accent, one font pair, one icon set, one sheet, one bottom bar and one motion curve.
4. Every item in the audit checklist is fixed, or left on purpose with a reason.
5. It stays fast. Nothing regresses from the speed numbers measured on 2026-12-15, and no floor page gets heavier.

## Non-goals

- Desktop layouts. Mobile only for now; see [Desktop](#desktop).
- New data or features, such as pending counts per station in the station switcher.
- Changes to permissions (`data/rbac.json` keys), URLs (apart from where login lands) or the Android app.
- Print pages (`*_print.html`) and the bin tag page (`bin_tag.html`), apart from the shared fonts and colours.

## Anti-goals (a failure even if it works)

- A floor page that loads more, or responds more slowly, than it does today.
- Anything on a floor page that needs the internet (CDN fonts or scripts).
- Gradients, glows, emoji, coloured tile borders, or a second accent colour.
- Operators needing more taps than today to reach their station or to scan.

## Constraints

- Flask, Jinja and vanilla JS, with no build step.
- Floor phones run the APK, a WebView at an address the user types in (default hint `http://192.168.1.10:8587`). On plain HTTP there is no secure context, so there is no service worker and no browser camera. The APK's native scanner does the scanning (`ShopFloorScan.hasNativeScanner()`). Browsers on HTTPS (port 8588) use the html5-qrcode camera, which loads on demand.
- Permissions come from the keys in `backend/rbac.py`. Floor flags come from `shop_floor_perms()` in `backend/auth.py`: track, weighing, outward, inward, dispatch and lw. Admin is user 43.
- Hub sections are gated by key: `key_map` in the `/app/section/<name>` route of `app.py`, mirrored by `canAccessSection` in `hub.js`, which already hides links and dock tabs a user can't open. Only Overview is open to every logged-in user.
- Machine DPR (`/machine/<token>`) is public by design: anyone who scans a machine QR can enter output without logging in.
- Every changed static file needs its `?v=` bumped (sw.js caches by URL).
- `mobile-shell.css` (UTF-8 with a BOM) and `titanium.css` have CRLF line endings; the templates have LF.
- Phone CSS must not use page-wide `:has()`. It keys off `html[data-hub-section]` and `html.hub-lw-*`, which `setSectionFlags` sets in `static/js/hub.js`.

## Direction

- **Product:** a press-shop operations app. Operators scan bin tags and log weights, dispatches, welds and machine output; managers watch production, inventory and tool health.
- **Character:** sturdy, exact, matter-of-fact.
- **World:** the press shop: steel coil, stamped parts in bins, printed bin tags, kraft delivery challans, the shift board.
- **Moments:** office, the daily output against target chart; floor, the scan.
- **Signature:** the three-corner QR finder mark, on things that can be scanned.

Two earlier design sources were looked at and are not followed: the `design-system/*/MASTER.md` files (generated in September 2026, green and pink with Fira fonts, matching nothing in the app) and the Stitch screens in `docs/references/stitch/`, from which the floor pages were built and which they already follow.

### Colour

The phone "Floorboard" skin already sets the world: in `shop-floor.css` it is "warm, high-contrast for dusty floors". It is kept, and the two copies of it (`--m-*` in mobile-shell.css and `--sf-*` in shop-floor.css) become one ramp:

| Role | Value | Today |
|---|---|---|
| Canvas | `#ebe6dc` | the same in both |
| Surface (cards, sheets) | `#f6f3ec` | hub `#f6f3ec`, floor `#f9f7f2` |
| Subtle (raised rows, tracks) | `#efeae1` | floor only |
| Line / line strong | `#e4ddd0` / `#d4cbbd` | the same in both |
| Ink | `#1c1914` | the same in both |
| Muted text | `#5f584f` (5.6:1 on canvas) | hub `#6b645b`, floor `#5f584f` |
| Faint text | `#8a8176`, for meta and placeholders only (3.1:1) | the same in both |
| Accent | `#c4511a` for fills and icons (white text on it is 4.6:1); `#a3410f` for accent-coloured text on light surfaces (5.0:1) | the same in both |
| Good / bad / warn | `#1d6b45` / `#b42318` / `#b45309`, only when they mean something | the same in both |

- **Day look.** The "Day" look (the Day/Floorboard switch in the hub's More header, stored by `_phone_skin.html`) keeps its grey surfaces (`#f4f4f5`, `#ffffff`, ink `#171717`). It takes the same accent instead of blue, so actions look the same in both looks.
- **Depth.** Floorboard has no shadows on cards; surfaces separate by tone and a hairline. The bottom bar and sheets keep one soft neutral shadow.
- **Removed:** coloured top and left borders on tiles and cards, tinted KPI tiles, blue text and chips on warm pages, and the red pulse bar (it becomes a neutral strip with a small status dot).

### Type

- **Families.** IBM Plex Sans (400, 500, 600) for everything. IBM Plex Mono (400, 500) for codes (bin, lot, DC and part numbers) and chart labels. Both are self-hosted as woff2 files in `static/fonts/`, with `font-display: swap`, preloaded on floor pages. On phones they replace PT Sans, Titillium Web, Spline Sans Mono, Outfit and Inter. Downloading the five files needs the user's yes.
- **Google Fonts.** Phones stop waiting on Google Fonts. The `@import` in `mobile-shell.css` goes, and the Google Fonts `<link>` tags in the templates become desktop-only (a media query), so desktop keeps its fonts.
- **Sizes.** 12 (meta), 13 (secondary), 15 (office body), 17 (floor body and codes), 20 (titles), 28 (key figures).
- **Style.** Hierarchy comes from size and colour, not weight. Sentence case everywhere: no uppercase tracked labels, no italic captions, no camel case ("Tool BreakDown" becomes "Tool breakdowns").
- **Numbers.** Figures use tabular numerals. Each kind of number has one format: counts and quantities in Indian grouping with the unit muted after it (`1,53,34,128 nos`), and values in crores with two decimals (`41.62 Cr`).

### Space, shape, icons, motion

- **Spacing.** A 4 px grid. Page edge 16, card padding 16, gap between cards 12, between sections 24. Floor list rows are at least 56 tall and every floor touch target at least 48 (`--sf-touch` is already 48). Office rows are 48.
- **Radius.** Controls 10, cards 14, sheets 20 (top corners). Pills only for counts and chips.
- **Icons.** One set on phones: the SVG sprite in `templates/_phone_icons.html`, which is the only set the hub shows on phones today. It draws at once with no download, whereas the Material Symbols font that floor pages use (325 KB) shows icon names as words until it loads. Floor pages move to the sprite, adding symbols as needed, through a Jinja macro and a JS helper so the swap is mechanical. One size per context (20 in bars and rows, 16 inline), coloured by the text role. No item uses the same icon as another.
- **Motion.** One curve, `cubic-bezier(0.32, 0.72, 0, 1)` (the iOS sheet curve), replacing the value of `--m-ease-out` and `--sf-ease`. Three durations: 150 ms for feedback (press, colour), 250 ms for small moves (segmented thumb, list insert), 420 ms for sheets and page changes (280 ms on the way out). A press scales to 0.97. Section changes cross-fade with View Transitions, as they do now. Only transform and opacity animate. With reduced motion, opacity only. Nothing loops except a real loading state.

### Signature

The QR finder mark, a new sprite symbol of three corner squares, appears in three places only: on the Scan button, before a scannable code (bin, lot, DC) in lists and record headers, and in the code field.

### Moments

- **Floor, the scan.** The scan opens from the bottom bar (natively in the APK, camera or photo in a browser). On a read there is a short vibration: the APK's haptic where it has one, `navigator.vibrate(12)` otherwise. A code for this station opens its record as a sheet rising from the bar, with the code large in Plex Mono and the station's main action at the bottom edge. Today the record swaps in place. A code that belongs elsewhere routes as it does now through `ShopFloorScan.follow()` and `destinationFor()`: a machine QR goes to Machine DPR, anything else to Track.
- **Office, the chart.** "Daily production vs target" becomes Overview's lead chart. It is full width, with actual output in the accent, the target as a neutral line, and muted mono axis labels. The other charts are smaller and quieter.

## Landing

One server helper decides where a logged-in user lands. `/` uses it, and so does `/login` when no `next` is given:

1. Admin (user 43) goes to `/app`.
2. If the `ops_mode` cookie says `office`, the user goes to `/app`.
3. If the user has at least one floor station (weighing, outward, inward, dispatch or lw in `shop_floor_perms`) and `ops_mode` is `floor` or unset, they go to the station in the `sf_last_station` cookie, if they may still use it. Otherwise they go to their first station in the order Weighing, Outward, Inward, Dispatch, Laser welding.
4. Everyone else goes to `/app`.

- **Cookies.** Station pages set `ops_mode=floor` and `sf_last_station`. Opening `/app` sets `ops_mode=office`. Track and Machine DPR leave the mode alone. The cookies last a year, belong to the device (a station phone reopens its station whoever logs in), and hold no personal data.
- **Deep links.** `next` links from QR codes and from the forbidden page's "Log in" keep working as they do now.

## Floor mode

The shell (station title, station sheet, bottom bar) applies to Weighing (`/weighing`), Outward (`/outward`), Inward (`/inward`), Dispatch (`/dispatch`), Laser welding (`/lw`), Track (`/track`) and Machine DPR (`/machine/<token>`). The login page and the forbidden page (`shop_floor_forbidden.html`) get the floor look but no bar or sheet.

Page tree on a phone, in reading order, with the project's own pieces:

```
Floor page
├─ Top bar .................... m-toolbar-head (existing)
│  ├─ Station title + ▾ → Station sheet   (replaces the module strip, _shop_floor_tabs.html, on phones)
│  └─ Page actions that exist today (e.g. print), unchanged
├─ Find row ................... m-search-row + m-cap-field (existing)
│  └─ Code field ("Type a code"); its scan button moves to the bar on phones
├─ Page body .................. each page's own content: queue tabs, date, list
└─ Bottom bar ................. the hub's dock (.m-tabbar), moved into the shared layer
   ├─ <Station name>   the station's queue; from Track it returns to the last station
   ├─ Scan             centre, accent-filled, raised; runs the handler the page's scan button runs today
   └─ Track            /track; hidden without track permission
```

The first bar item is labelled with the station's name ("Weighing"), not the "Work" of the first sketch, so it also says where it goes back to.

```
Station sheet ................. the one shared sheet (see Shared layer)
├─ Grab handle, title "Stations"
├─ One row per station the user can use: Machine DPR (when a machine is remembered),
│  Weighing, Outward DC, Inward, Dispatch, Laser welding; the current one marked
├─ Dashboard    opens /app; logged-in users only (all of them can open Overview); replaces today's Home button
└─ Log out      (anonymous on Machine DPR: Sign in)
```

Rules:

- **Record and entry views hide the bar.** A bin open for weighing, a receipt, a DC being built and a DPR entry put their main action at the bottom edge where the bar was. Back (top left) returns to the list and brings the bar back.
- **The keyboard hides the bar** while it is open.
- **Anonymous on Machine DPR:** the title names the machine, the bar shows the machine and Scan, and the sheet offers Sign in.
- **Track but no station** (no such user today): the bar shows Scan and Track.
- **Empty, loading and failed states.**
  - Empty says what is happening and what to do next. For example, Inward with nothing pending says "Nothing waiting to receive" and offers Scan and Track.
  - Loading shows a short skeleton of rows.
  - A failure shows the existing `sf-state--error` with Retry.
- **Login:** the sign-in form stays the main action, and "Scan QR" stays for machine operators who don't sign in.

## Office mode

`/app` on phones keeps its bottom dock: Overview, Production, Inventory, Tools, More.

```
More sheet .................... aside#sidebar as a sheet, body[data-drawer="nav"] (existing)
├─ Header: Look (Day / Floorboard) and Scan        (existing m-skin-head)
├─ Planning: Dispatch calendar, Production calendar, Machine planning, Production scheduler*
├─ Records: DPR, Laser welding*
├─ Materials: RM correction, RM & BOM
├─ Reports: Reports, Manage reports*
├─ Shop floor*: each station the user can use (Weighing, Outward DC, Inward, Dispatch, Track);
│  a tap opens that floor page
└─ Admin*
Every item shows only when the user can open it (canAccessSection in hub.js, as today);
* marks groups or items most users won't see. Overview, Production, Inventory and Tools are in
  the dock and are not repeated here.
```

Each row has one sprite icon, with no repeats, and a sentence-case label. Group labels are small, muted and in sentence case. The hub's Laser welding section stays under Records. The Laser welding station (`/lw`) is reached from any floor page's station sheet, so it isn't listed twice.

## Shared layer

- **What moves.** The tokens, the dock, the segmented control and one sheet move into the stylesheet both modes already load (`m-toolbar.css`), or a small new file beside it. Today there are two sheets: `.m-sheet` in mobile-shell.css and `.sf-sheet` in shop-floor.css. The font faces move there as well.
- **Machine DPR.** It loads the hub's whole `mobile-shell.css` (357 KB) today. It should stop doing so once the pieces it uses live in the shared layer. Check what it depends on before cutting.
- **Day/Floorboard switch.** It keeps working in both modes through `_phone_skin.html`.

## Desktop

Desktop is out of scope. Fonts, colours and the floor shell change only below the phone breakpoint (768 px, where the Floorboard skin already applies). On desktop, floor pages keep the module strip and the top buttons.

The exception is icons. Templates are shared, so desktop floor pages also get the sprite icons. That is a small visible change, and it also removes the flash of icon names there.

## Phases

1. **Foundation.** Tokens, fonts (after the download is approved), the icon sprite and its helpers, and the shared dock, sheet and segmented control. Visible changes are limited to fonts, colours and icons.
2. **Floor.** The landing helper and the floor shell (station title, station sheet, bottom bar) on every floor page. Then page by page: Weighing first (the most used), then Outward, Inward, Dispatch, Laser welding, Track, Machine DPR and login, with the scan moment and the empty states.
3. **Office shell.** The More sheet groups, plus Overview's polish and its lead chart.
4. **Office sections.** Production, Inventory, Tools, DPR, Reports, the calendars, planning, the scheduler, Laser welding in the hub, and Admin.

Every phase ends with:

- Screenshots at 375×812 and 412×915 of every page it touched, in both looks.
- The 2026-12-15 speed checks re-run, with no regression: Home load blocking time, longest frame, request count, and the More tap.
- Floor page load and tap timings recorded.
- A clean console, apart from the known service-worker message in the built-in browser.

Baseline from 2026-12-15 (built-in browser on the dev PC, phone emulation at 375×812):

- **Home, fresh load:** 0.03 s main-thread blocking; longest frame 0.19 s; 4 API requests; Plotly and the QR decoder not loaded; first content at 0.44 s; More opens in 32 ms.
- **Weighing:** first content at 0.33 s; DOMContentLoaded at 0.37 s; load at 0.45 s; the QR decoder fetched after load; switching to Posted (169 rows) takes a frame of about 60 ms.

## Audit checklist

Foundation:
- [ ] Six font families → the Plex pair
- [x] Two icon sets → the sprite
- [x] Two sheets → one
- [x] Red, blue and orange accents → one accent plus meaning colours
- [x] Hub and floor token values that differ slightly → one ramp

Floor:
- [ ] The module strip cuts off labels ("Inwar", "Dispatcl"); the station title and sheet replace it
- [ ] The Day/Month toggle is shorter than the date field next to it
- [ ] Inward with nothing pending is a blank page
- [ ] Dispatch rows are crowded
- [ ] Cards have coloured left borders
- [x] Laser welding shows duplicate calendar icons
- [ ] Track has an uppercase "RECENTLY VIEWED"
- [ ] Machine DPR:
  - [ ] Labels are uppercase and orange
  - [ ] The three KPI tiles are tinted differently
  - [ ] Blue text and a blue chip sit in the warm palette
  - [ ] "100 nos" wraps
  - [ ] Spacing in the empty state is uneven
- [ ] Machine DPR's "Show 11 Dec 2026" keeps the 3rd-shift filter on and lands on another empty screen, although that day has production. It should switch to All, or to the shift that has data.
- [ ] Page-wide `:has()` rules in weighing.css, shop-floor.css and lw-floor.css: replace them with body classes (about 1.3 ms per page change today, with no effect on taps measured)

Office shell:
- [ ] Overview, Year to date: the "Tool BreakDown" tile sits 7 px high, and the "Distinct" row is cramped
- [ ] Card padding varies (38 vs 33 px)
- [ ] The month picker is cut off ("Dec 20"), and its label is an uppercase "MONTH"
- [ ] Number formats are mixed
- [ ] Some labels are in camel case
- [ ] Tiles have coloured top borders, and captions are italic
- [ ] There is no section title on phones
- [ ] The pulse bar is red, and the ticker is labelled "PULSE:"
- [ ] More is a flat list of about 15 items that mixes floor tools in, uses the truck icon three times, and has mixed pill icons
- [ ] RM Shortage labels a bar 884 when the bar spans about 2,000: find out whether the label or the bar is wrong

Office sections:
- [ ] Production shows duplicate calendar icons, and "0 PARTS" is out of line
- [ ] Inventory still shows skeletons after 3 s and builds about 21,700 elements on a phone: render fewer rows
- [ ] On Tools, the date caption touches the screen edge, and the orange segmented controls are heavy
- [ ] On the hub's DPR, the date is cut off

## Calls made for the user to check

1. **Landing:** people with a floor station open on their last station, everyone else on Overview, and the device remembers the last mode. Admin always opens on Overview.
2. **Day look:** it keeps its grey surfaces but uses the burnt orange accent instead of blue.
3. **Icons:** phones use one icon set, the hub's SVG sprite, and floor pages drop the Material Symbols font.
4. **Scan on phones:** Scan lives only in the bottom bar, and the find row keeps just the code field.
5. **Record views:** they hide the bar and put their main action at the bottom edge.
6. **Bar label:** the first bar item is labelled with the station's name, not "Work".
7. **Station sheet:** it holds Dashboard and Log out, so there is no separate account button.
8. **More groups:** Planning, Records, Materials, Reports, Shop floor and Admin.
9. **Desktop:** fonts and colours change on phones only, but the icon change also shows on desktop floor pages.

## Left to the builder

- The exact icon for each item, and the exact wording of empty states: sentence case, no full stops, saying what to do next.
- Whether the shared pieces go in `m-toolbar.css` or a new file beside it, and how the two sheets merge.
- The cookie mechanics: whether the routes or the pages set them.
- How each page hands its scan handler to the bar.

## Needs the user's yes before phase 1

Downloading five woff2 files from Google Fonts (fonts.gstatic.com) into `static/fonts/`, about 100 KB in total, Latin subset: IBM Plex Sans 400, 500 and 600, and IBM Plex Mono 400 and 500.
