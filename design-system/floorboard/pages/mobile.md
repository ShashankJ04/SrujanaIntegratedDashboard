# Floorboard — phone template

Applies only at 768px and below. Desktop keeps the titanium hub.

The generated green and pink palette was rejected. It reads as a wellness landing page. This screen is a shop-floor pass: someone checking production between the line and a meeting.

## Dials

- Variance 5 — grouped boards, not a centered marketing hero
- Motion 3 — the More sheet and the dock only, 280ms ease-out
- Density 7 — figures stay large, chrome stays quiet

## References

- iOS grouped lists (Health, Settings): one surface, hairline rows, not a stack of cards
- A floating tab dock, the pattern current phone apps use instead of a full-width browser bar
- Outfit for titles, IBM Plex Sans with tabular figures for numbers

## Tokens

| Role | Value |
|------|-------|
| Canvas | `#ebe6dc` |
| Board | `#f6f3ec` |
| Ink | `#1c1914` |
| Muted | `#6b645b` |
| Line | `#e4ddd0` |
| Accent | `#c4511a` |
| Good | `#1d6b45` |
| Bad | `#b42318` |
| Dock | `#1c1914` with `#f6f3ec` icons |

## Three looks to compare

Tap the pill next to the title on a phone. It cycles and remembers the last choice.

| Look | Idea | Where it comes from |
|------|------|---------------------|
| Floorboard | Warm stone boards, copper, black dock | Shop-floor instrument, current default |
| Glass | Frosted white boards, system blue, translucent dock | iOS 26 liquid-glass tab bar |
| Night | Ink canvas, amber figures, black dock | Control-room / night shift |

```
canvas
  large title                         round icon buttons
  one board
    metric | metric
    metric | metric
    section label
    metric | metric
  one board
    chart
floating dock: Overview  Production  Inventory  Tools  More
```

Wide tables stay inside their own scroller. The page scrolls vertically only.
