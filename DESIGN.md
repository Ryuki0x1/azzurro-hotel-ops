# Azzurro Hotel Ops Console — Design System (`DESIGN.md`)

**Direction:** Hospitality Operations Command Deck — calm, architectural dark control surface built for rapid scanning during a live 12-min practice or 30-min final run (and crisp legibility in a 1–2 min walkthrough video). No neon-SaaS glow, no floating marketing pills, zero external CDN assets (100% offline/local).

## Color Tokens
- **Surfaces (stepped depth via lightness, minimal nested borders):**
  - Canvas: `#070b12`
  - Topbar / recessed wells: `#0b111c`
  - Panel surface: `#0f1623`
  - Card / room tile: `#141d2e` (hover: `#192438`)
  - Hairline divider: `#1e2b42` (strong: `#2d4160`)
- **Text (WCAG AA on dark surfaces):**
  - Primary: `#f1f5f9`
  - Secondary: `#cbd5e1`
  - Muted metadata: `#8ba0bc` (never dim below 4.5:1 on `#0f1623`)
- **Semantic Room & SLA Status (color + text label always paired):**
  - Clean vacant: `#10b981` (text `#6ee7b7`)
  - Occupied: `#38bdf8` (text `#7dd3fc`)
  - Dirty / Warning: `#f59e0b` (text `#fcd34d`)
  - Cleaning active: `#22d3ee` (text `#67e8f9`)
  - Repair active: `#f97316` (text `#fdba74`)
  - Repair pending: `#eab308` (text `#fde047`)
  - Blocked / Critical / Crisis: `#ef4444` (text `#fecaca`)
  - AI / LLM source tag: `#a78bfa` (text `#ddd6fe`)

## Typography & Numerals
- **UI Sans:** `ui-sans-serif, "Segoe UI", system-ui, -apple-system, sans-serif` (offline-safe; strong crisp rendering on Windows & macOS).
- **Operational Mono & Numbers:** `ui-monospace, "Cascadia Code", "SF Mono", Consolas, monospace` with `font-variant-numeric: tabular-nums` on every clock, SLA countdown, room number, token count, and rate-limiter readout.
- **Case Discipline:** Keep units lowercase (`45m`, `1.3 min/s`, `10.1kt`) even inside uppercase labels.

## Geometry, Density & Motion
- **Radii:** Architectural `4px` chips/badges, `6px` inputs/buttons/sub-cards, `8px` panels/tiles (reserve `999px` strictly for tiny status dots/mode toggle).
- **Grid:** Fixed 4×5 Floor Matrix (Floors 4→1, rooms `*01–*05`, fixed tile height) updated in-place for zero CLS.
- **Above-the-Fold Priority (`1440×960`):** Top bar + compact Notice Command Banner (when active) + wrapped SLA Alerts + **all 4 floors visible without vertical scroll** + right-rail live status/queues visible immediately.
- **Scrollbars:** Styled thin dark scrollbars so native light OS scrollbars never slice across dark containers.
- **Motion:** Functional state transitions (`120ms ease`) only; full `@media (prefers-reduced-motion: reduce)` support.
