---
version: alpha
name: Antigravity-Proxy-Infrastructure-Spec
description: >
  Cloudflare / Stripe Infrastructure Spec for Antigravity Claude Code Proxy:
  matte charcoal (#0B0C0E), hairline slate cards (#121418), crisp 1px structural
  borders, single calm emerald status signal (#10B981), and zero purple gradients.
---

# DESIGN.md — Antigravity Claude Code Proxy

## Overview

Antigravity Claude Code Proxy is a local Anthropic Messages API gateway routing
Claude Code to Gemini, Claude, GPT, Grok, Kimi, and Perplexity upstreams with
session failover, conformance testing, and a Rust N-API v3 hot-path accelerator.
Its public specification page (`site/index.html`) and local operations
dashboard (`src/public/dashboard.html`) share a single Cloudflare/Stripe-inspired
infrastructure aesthetic: matte charcoal canvas (`{colors.canvas}` `#0B0C0E`),
hairline slate panels (`{colors.surface}` `#121418`), `1px` structural borders
(`{colors.hairline}` `#232730`), tabular monospace telemetry, and a single calm
emerald status and action cue (`{colors.accent}` `#10B981`).

All legacy teal-to-purple gradients (`#00d4aa -> #8466ff` / `#7c5cff`), glowing
pills, glowing status dots, and emoji clutter are removed.

## Colors

- **Matte Charcoal** (`{colors.canvas}` — `#0B0C0E`): Default page and
  dashboard background.
- **Hairline Slate** (`{colors.surface}` — `#121418`): Cards, sidebar rail,
  modals, and proof table containers.
- **Code & Input Well** (`{colors.surface-recessed}` — `#0E1014`): Code blocks,
  request diagrams, and recessed table headers.
- **Raised Hover Surface** (`{colors.surface-raised}` — `#191C22`): Button
  fills, hover rows, and active navigation row fill.
- **Ink Primary** (`{colors.ink}` — `#F3F4F6`): Headings, model identifiers,
  and primary numerals.
- **Body Secondary** (`{colors.body}` — `#9CA3AF`): Prose, descriptions, and
  inactive nav links.
- **Muted Meta** (`{colors.muted}` — `#6B7280`): Table sub-headers, timestamps,
  and metadata labels.
- **Hairline** (`{colors.hairline}` — `#232730`) & **Hairline Strong**
  (`{colors.hairline-strong}` — `#313744`): `1px` structural borders.
- **Calm Emerald Signal** (`{colors.accent}` — `#10B981`) / **Hover**
  (`{colors.accent-hover}` — `#34D399`): Single operational status and primary
  action signal (`<= 10%`), paired with dark `#051B14` text on solid primary
  buttons for `> 7:1` contrast.
- **Semantic States** (`{colors.warning}` `#F59E0B`, `{colors.danger}`
  `#EF4444`): Rate-limit warnings, token expiration notices, and destructive
  actions only.

```yaml
colors:
  primary: "#10B981"
  primary-hover: "#34D399"
  on-primary: "#051B14"
  accent-soft: "rgba(16, 185, 129, 0.12)"
  canvas: "#0B0C0E"
  surface: "#121418"
  surface-recessed: "#0E1014"
  surface-raised: "#191C22"
  ink: "#F3F4F6"
  body: "#9CA3AF"
  muted: "#6B7280"
  hairline: "#232730"
  hairline-strong: "#313744"
  warning: "#F59E0B"
  warning-soft: "rgba(245, 158, 11, 0.12)"
  danger: "#EF4444"
  danger-soft: "rgba(239, 68, 68, 0.12)"
```

## Typography

Zero `Inter`. Narrative copy and dashboard controls use `IBM Plex Sans`
(`400`, `500`, `600`) with clean system fallback (`-apple-system,
BlinkMacSystemFont, "Segoe UI", sans-serif`). Code snippets, HTTP routes, model
IDs, port indicators, and counters use `JetBrains Mono` / `ui-monospace` with
`tabular-nums`.

```yaml
typography:
  display-xl:
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 42px
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: -0.025em
  display-lg:
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 26px
    fontWeight: 600
    lineHeight: 1.22
    letterSpacing: -0.02em
  heading-md:
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: -0.01em
  body-md:
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.6
    letterSpacing: 0px
  body-sm:
    fontFamily: '"IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: 0px
  code-sm:
    fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: 0px
```

## Layout

- **Site Grid**: `1080px` max-width specification layout with `24px` gutters,
  asymmetric split hero (copy + system architecture summary on left, terminal /
  runtime telemetry card on right), hairline data tables, and inline SVG request
  topology.
- **Dashboard App Shell**: Fixed `248px` sidebar rail (`#121418`) paired with
  fluid workspace (`#0B0C0E`), `56px` sticky header with inline model switcher
  and refresh control, and responsive drawer/column collapse under `768px`.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  section: 56px
```

## Elevation & Depth

No drop-shadow stacks or outer glows. Separation between canvas, slate panels,
and recessed code wells comes solely from stepped luminance (`#0B0C0E` ->
`#0E1014` -> `#121418` -> `#191C22`) and `1px solid #232730` hairlines.

## Shapes

```yaml
rounded:
  xs: 4px
  sm: 6px
  md: 8px
  lg: 10px
  full: 9999px
```

## Motion & Micro-interaction

Snappy, purpose-bound transitions (`140ms–180ms`, `cubic-bezier(0.23, 1, 0.32,
1)`). Zero continuous pulse/ping animations, zero bounce easing, and
`prefers-reduced-motion: reduce` disables transitions.

```yaml
motion:
  state-change:
    duration: 150ms
    delay: 0ms
    timingFunction: cubic-bezier(0.23, 1, 0.32, 1)
```

## Voice & Content Strategy

Plain, technical, verifiable statements. No exclamation marks, no hype words,
and no glowing status chips. Every operational endpoint (`/livez`, `/readyz`,
`/metrics`, `/v1/messages`) and conformance claim cites its exact file or
metric.

## Components

- **Primary Action** (`button-primary`): Solid `{colors.primary}` (`#10B981`)
  fill with `{colors.on-primary}` (`#051B14`) label, `6px` radius, `0` glow.
- **Secondary Action** (`button-secondary`): `{colors.surface-raised}` fill with
  `1px solid {colors.hairline-strong}` border and `{colors.ink}` text.
- **Slate Card** (`slate-card`): `{colors.surface}` (`#121418`), `1px solid
  {colors.hairline}`, `8px` radius, `20px–24px` padding.
- **Status Indicator** (`status-dot`): Crisp `8px` solid circle in
  `{colors.primary}` (online) or `{colors.danger}` (offline/error), zero
  `box-shadow` halo.

```yaml
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
  button-secondary:
    backgroundColor: "{colors.surface-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
  slate-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "{spacing.xl}"
```

## Do's and Don'ts

### Do
- Keep every status badge, SVG stroke, and button anchored to the monochrome
  charcoal/slate ramp and `{colors.primary}` (`#10B981`).
- Use inline 16 px `1.5px`-stroke line icons instead of emojis or external icon
  fonts in `dashboard.html` so icons render cleanly offline and under CSP.
- Preserve every dashboard DOM ID and API fetch route (`/account-limits`,
  `/perplexity-sessions`, `/v1/models`, `/health`, `/model-usage`,
  `/perplexity-stats`, `/active-model`, `/sessions`, `/oauth/start`).

### Don't
- Don't use `#7c5cff`, `#8466ff`, purple/violet accents, or teal-to-purple
  gradients anywhere in `site/index.html`, `dashboard.html`, or SVGs.
- Don't add `box-shadow` glow halos to status dots, pills, or active cards.
- Don't dump `shields.io` badge strips or yellow button boxes into the footer.
