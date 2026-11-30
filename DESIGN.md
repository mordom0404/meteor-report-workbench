# Design · Meteor Master 流星观测台

This file records the shipped visual system. It is the reference for future console work;
product truth lives in [PRODUCT.md](PRODUCT.md), API design in
[docs/design/storage-and-console.md](docs/design/storage-and-console.md).

## World

**夜间观测台 / night observatory.** The console is used after dark or the next morning,
usually on a laptop, sometimes on a phone. The room is dim; the data is the light. The
surface is a deep navy instrument panel, not a generic SaaS dashboard: hairlines, tabular
numbers, quiet labels, one teal signal, amber for test/warning, red for failure.

The signature is the **night band**: 24 thin columns showing when events arrived during the
observing night, with the date set large enough to read across a desk. It is the first thing
on the overview and the only decorative-risk element; everything else is disciplined.

## Tokens

Defined in `public/css/base.css`:

| Role | Value |
| --- | --- |
| ground | `#080d13` |
| rail / sunken | `#0b121a` |
| panel | `#0f1822` |
| panel raised | `#121d29` |
| hairline | `#1b2a38` |
| hairline strong | `#273a4d` |
| text | `#e9f0f8` |
| muted | `#93a7bb` |
| faint | `#61758b` |
| signal (accent) | `#58d6c8` |
| real / success | `#6edb9a` |
| test / warning | `#f0b35e` |
| error | `#f07c86` |
| info / track | `#8ab4ff` |
| mono | Cascadia Code, JetBrains Mono, SFMono-Regular, Consolas |
| sans | Segoe UI, Noto Sans SC, Microsoft YaHei, system-ui |
| radii | 12px panel, 8px control |

No external fonts, images, CDN, or build step. All assets ship from `public/`.

## Type

- Page title 28–30px / 600 / -0.025em; one per page.
- Panel title 13–15px / 600; no eyebrow or kicker above page titles.
- Body 12–14px; labels 10.5–11.5px in muted/faint.
- Event IDs, hashes, timestamps, paths use mono with tabular numerals.
- Numbers never jump: `font-variant-numeric: tabular-nums` on metrics and tables.
- Chinese is primary; English technical terms stay English (`payload`, `Token`, `Base URL`).

## Layout

- App shell: 236px rail + fluid shell; sticky 64px topbar; `#view` max 1480px, 26px side
  padding, 80px bottom padding.
- Rail: brand (constellation mark), five nav items, server status + version + logout at foot.
- Topbar: page name + contextual meta, global search (`/`), refresh, connect info.
- Mobile ≤900px: rail becomes off-canvas with scrim; topbar keeps menu, page name, refresh,
  connect. Data tables collapse to thumb / event / time, with station/camera on a second line.
- Panels are single-level. Avoid nested cards; a card inside a card is a bug.
- Page head is a heading plus one short lede; actions align to the baseline on desktop and
  wrap under the title on mobile.

## Components

- **Button**: 34px high, 8px radius, 1px line; primary is solid teal with dark ink; ghost is
  transparent; danger uses red ink on red-soft. Icon-only buttons are 34×34 with a tooltip.
- **Field**: label above, 34px control, dark sunken ground, teal focus border. Selects use the
  native control but themed. No floating labels.
- **Panel**: `#0f1822`, 1px `#1b2a38`, 12px radius. Head is a hairline-separated row with a
  13px title and a faint meta on the right.
- **Table**: sticky header on sunken ground, 10.5px tracking labels, hairline row dividers,
  row hover, clickable rows with a chevron action. Thumbnails are 40px with a dashed fallback.
- **Badges**: 20px pill with a 5px dot; test amber, real green, revoked/error red, neutral
  faint. Never color-only: the text carries the state.
- **Tabs**: segmented 3px-padded track for media kinds; underline tabs for detail sections.
- **Modal**: centered, max 560/760px, dim backdrop, hairline head/foot, Escape and backdrop
  close. Used only for a protected decision (token reveal, destructive confirm, edit).
- **Toast**: bottom-right, dark raised panel, 3.2s; errors name the recovery.
- **Meter / split bar**: 6–8px composition bars; always paired with numeric labels. No
  progress rings, no sparklines.
- **Charts**: real horizontal bars with value labels, a track, and a table alternative.
  Clicking a bar filters the event list.
- **Night band**: 24 columns, real teal and test amber stacked; hour ticks every 3 hours;
  empty state is one quiet line, not 24 empty columns.

## Motion

One authored moment: view content fades/rises 5px over 220ms on route change. Status dot
pulses only while connected. Toasts enter 180ms. Everything respects
`prefers-reduced-motion`. No parallax, no scroll-jacking, no decorative blur.

## Accessibility

- Target WCAG 2.2 AA; body and placeholder text ≥4.5:1 on their ground.
- Focus visible (2px teal, 2px offset); keyboard reaches nav, search, filters, rows, tabs,
  modal controls; Escape closes overlays; `/` focuses search.
- Media has empty/error states; alt text is empty for decorative thumbnails, meaningful for
  media stage images.
- Status is never conveyed by color alone.
- Long paths and event IDs wrap or ellipsize with a title, never overflow the viewport.

## Content rules

- Use the product's language: 观测夜, 事件, 修订, 预览图, 轨迹图, Token, 接入信息.
- Empty states say what to do next, not "暂无数据".
- Errors name the problem and the recovery (e.g. “端口被占用，改 config.json 的 port”).
- Do not invent customers, benchmarks, prices, or deployment proof.
- Test events are always labeled `TEST`.

## Files

```
public/index.html          shell, SVG icon sprite, login overlay
public/app.js              boot, session, hash router, chrome
public/brand/icon.svg      product mark: rail, login, favicon (vector source)
public/brand/*.png         rendered mark: README logo, apple-touch, social preview
public/favicon.ico         browser favicon fallback
public/css/base.css        tokens, reset, type, scrollbars
public/css/layout.css      rail, topbar, app shell, responsive
public/css/components.css  controls, panels, tables, badges, modal, toast
public/css/pages.css       overview, events, detail, stats, tokens, system
public/js/api.js           fetch wrapper + ApiError
public/js/util.js          formatting, icons, modal/confirm/toast
public/js/pages/*.js       one module per page
```
