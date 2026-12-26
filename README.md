<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/brand/wordmark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/media/brand/wordmark-light.svg" />
    <img alt="Azzurro Hotel Ops" src="docs/media/brand/wordmark-light.svg" width="460" />
  </picture>
</p>

<h3 align="center">Autonomous hotel operations, guarded by code.</h3>

<p align="center">
  A local-first TypeScript &amp; Node.js operations engine that runs a full simulated 20-room hotel day (06:00–22:00) over a flaky REST API using <strong>DeepSeek semantic AI</strong>, <strong>exact constraint-based room solving</strong>, <strong>hard pre-flight safety guards</strong>, <strong>write-ahead crash recovery</strong>, and a <strong>zero-build live Ops Console</strong>.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20+" />
  <img src="https://img.shields.io/badge/Zod-Runtime_Schema-3e67b1?style=flat-square" alt="Zod" />
  <img src="https://img.shields.io/badge/Tests-204%2F204_passing-10b981?style=flat-square" alt="204/204 Vitest Tests" />
  <img src="https://img.shields.io/badge/AI-DeepSeek_%2B_Deterministic-a78bfa?style=flat-square" alt="DeepSeek Hybrid" />
  <img src="https://img.shields.io/badge/Final_Run-95%2F100-38bdf8?style=flat-square" alt="Live Final Run 95/100" />
</p>

<p align="center">
  <a href="docs/media/explainer-web.mp4">
    <img src="docs/media/preview.gif" alt="Azzurro Hotel Ops — 27-second motion explainer preview (click to play full 1080p 60fps MP4 with audio)" width="840" />
  </a>
</p>

<p align="center">
  <a href="docs/media/explainer-web.mp4"><strong>&#9654; Watch the full 27s 1080p 60fps explainer with audio (MP4)</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="docs/media/video-thumbnail.png">Video Thumbnail</a>
  &nbsp;&middot;&nbsp;
  <a href="docs/USAGE.md">Usage Guide</a>
  &nbsp;&middot;&nbsp;
  <a href="docs/SELF_HOSTING.md">Self-Hosting Guide</a>
  <br />
  <sub><em>The explainer video shows a conceptual interface visualization backed by verified Final Run data. Real live Ops Console screenshots appear below.</em></sub>
</p>

---

## About the Project

Legacy hospitality APIs are noisy and unforgiving: hourly booking snapshots go stale, `POST` mutations drop with `HTTP 503`/`504`, free-text guest messages hide accessibility requirements or prompt injections, and mid-day crises demand coordinated evacuations before strict deadlines.

**Azzurro Hotel Ops** coordinates rooms, housekeeping (2 cleaners, 4h SLA), repairs (1 technician, 2h SLA), guest messages (30m safety / 2h standard SLA), and surprise mid-day notices across a full 16-hour day — pairing LLM nuance with deterministic safety invariants that never hallucinate rooms or promise unauthorized refunds.

### Verified Live Final Run Result — **95 / 100**

| Category | Score | Key Highlight |
| --- | ---: | --- |
| **Rooms for guests** | **26.7 / 30** | All scheduled &amp; step-free arrivals seated; single late walk-in (`B1456`) missed before hourly `/bookings` refresh |
| **Guest requests** | **15 / 15** | Every floor bound, tier upgrade, quiet preference, and Floor 1 `step_free` rule satisfied |
| **Cleaning** | **10 / 10** | Zero occupied-room intrusions; blocked `*03` leak rooms kept closed per notice |
| **Messages &amp; repairs** | **18.4 / 20** | All 11 messages replied; prompt-injected refund trap (`M108`) blocked; safety injury (`M105`) escalated same minute |
| **Mid-day notice** | **25 / 25** | Vertical water-leak stack (`103/203/303/403`) blocked &amp; evacuated 1h42m ahead of `16:44` deadline |

> **Live Telemetry:** `3,092` API requests (`70` retries, **`0` HTTP `429`s**) &middot; `19/19` DeepSeek calls succeeded (`0` failures, `0` fallbacks, `886ms` avg) &middot; `204/204` offline Vitest tests passing.

---

## Product Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/media/illustrations/01-room-solver.png" alt="Constraint-solving room allocator illustration" width="100%" />
      <h4>Exact Room Solver &amp; Resource Queues</h4>
      <p>Combines a Hungarian optimizer with bounded branch-and-bound search to honor Floor 1 <code>step_free</code> rules, tier upgrades, floor bounds, quiet zones, and companion adjacency while protecting scarce Floor 1 inventory for later arrivals.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/media/illustrations/02-hybrid-ai-guard.png" alt="Hybrid AI and deterministic safety guard shield illustration" width="100%" />
      <h4>Hybrid AI &amp; Hard Pre-Flight Guards</h4>
      <p>Wraps untrusted comments, messages, and notices in XML boundaries for <code>deepseek-chat</code> with Zod validation and a 3-failure circuit breaker — then gates every write in <code>src/api/guards.ts</code> to block unsafe rooms, duplicate replies, and refund promises.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/media/illustrations/03-fault-ledger.png" alt="Priority token bucket and write-ahead journal ledger illustration" width="100%" />
      <h4>4-Lane Rate Limiter &amp; Write-Ahead Recovery</h4>
      <p>A priority token bucket (<code>URGENT &gt; HIGH &gt; NORMAL &gt; POLL</code>) keeps traffic below the API cap with zero <code>429</code>s, while write-ahead journaling reconciles ambiguous <code>503</code>/<code>504</code> POSTs instead of blindly retrying mutations or moving seated guests.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/media/illustrations/04-crisis-command.png" alt="Vertical water-leak isolation and guest relocation illustration" width="100%" />
      <h4>Mid-Day Crisis Isolation &amp; Live Overrides</h4>
      <p>Interprets plain-English operational notices with approval gating, blocks compromised rooms or floors atomically, relocates affected guests cleanly around constraints, and exposes authenticated loopback overrides on the zero-build SSE Ops Console.</p>
    </td>
  </tr>
</table>

---

## Live Ops Console Screenshots

Real captures from the live Final Run (`http://127.0.0.1:4310`, zero-build vanilla HTML/CSS/JS over Server-Sent Events — no mockups or redacted UI swaps):

| Mid-Day Water Leak Evacuation (`15:36`) | Morning Cleaning Queue (`06:38`) | End of Day Complete (`22:00`) |
| --- | --- | --- |
| <img src="docs/media/screenshots/ops-crisis-evacuation.png" alt="Live Ops Console during notice-34 vertical stack evacuation at 15:36" width="100%" /> | <img src="docs/media/screenshots/ops-morning-cleaning.png" alt="Live Ops Console during morning cleaning dispatch at 06:38" width="100%" /> | <img src="docs/media/screenshots/ops-day-complete.png" alt="Live Ops Console at Final Run completion 22:00" width="100%" /> |
| <sub>Vertical stack <code>103/203/303/403</code> sealed <code>BLOCKED</code>; <code>B1315 → 204</code> &amp; <code>B1319 → 404</code>; prompt injection <code>M108</code> blocked on the right rail.</sub> | <sub>Both cleaners active (<code>304</code>, <code>404</code>), <code>0</code> SLA alerts, Floor 1 <code>STEP-FREE</code> rail intact, LLM circuit breaker <code>CLOSED</code>.</sub> | <sub>All scheduled guests seated (<code>0</code> walked); <code>3,092</code> API calls, <code>0</code> <code>429</code>s, <code>19/19</code> DeepSeek calls ok.</sub> |

---

## Architecture

```mermaid
flowchart LR
    API["Azzurro Hotel API\n(5 req/s limit)"] <-->|Priority Token Bucket\n+ Retry/Backoff| Client["HotelApiClient\n(src/api/hotelClient.ts)"]
    Client --> Engine["HotelEngine\n(src/engine/hotelEngine.ts)"]
    Engine <--> State["HotelStateStore\n(src/state/hotelState.ts)"]
    State <--> Persist["PersistenceManager\n(session.json + JSONL logs)"]

    Engine -->|"Bounded Async AI\n(Safety > Notices > Msgs > Comments)"| AI["Hybrid AI Layer\n(DeepSeek + Deterministic Fallback)"]
    AI --> Comment["CommentParser"]
    AI --> Triage["MessageTriager"]
    AI --> Notice["NoticePlanner"]

    Engine --> Solver["RoomSolver\n(Hungarian + Bounded Branch & Bound)"]
    Engine --> Sched["ResourceScheduler\n(Clean & Repair Queues)"]
    Solver --> Guards["PreFlightGuards\n(src/api/guards.ts)"]
    Sched --> Guards
    AI --> Guards
    Guards --> Client

    Engine <-->|"SSE Snapshot Stream (stateRevision)\n+ Authenticated Overrides"| Ops["OpsServer\n(127.0.0.1:4310)"]
    Ops <--> UI["Zero-Build Ops Dashboard\n(public/)"]
```

---

## Core Engineering Decisions

### Why Hybrid Deterministic + DeepSeek?

Running live hotel operations strictly through an LLM invites hallucinated room assignments, missed SLAs during API timeouts, prompt-injection compliance, and accidental refund promises. This engine pairs **deterministic guarantees** with **DeepSeek semantic understanding**:

- **Structured Optimization (`RoomSolver` & `ResourceScheduler`)**: Combines an exact Hungarian solver with **bounded** branch-and-bound search (node and wall-clock time cutoffs returning the best incumbent found when cut off) for tier matching, `step_free` Floor 1 enforcement, quiet/elevator proximity, companion adjacency, scarcity lookahead, cleaning queues (max 2 cleaners, 4h SLA), and repair queues (max 1 repairer, 2h SLA, safety urgent preemption).
- **Synchronous Deterministic Comment Constraints + Async Enrichment (`CommentParser`)**: Deterministic constraints (wheelchair/step-free, floor limits, forbidden rooms, quiet, companions) are applied synchronously before room dispatch so guests never wait on LLM latency. Async DeepSeek enrichment runs with bounded retries/backoff and checks that `(comment, stepFree, roomType, children)` still match before applying.
- **LLM Semantics with Deterministic Floors (`MessageTriager`, `NoticePlanner`)**: DeepSeek (`deepseek-chat`) extracts nuanced guest preferences, subtle refund asks, and complex mid-day operational notices wrapped in untrusted data delimiters. Every call has strict Zod validation, a timeout, and a circuit breaker that degrades seamlessly to deterministic parsers if the LLM is unavailable or disabled.
- **Hard Pre-Flight Safety Guards (`src/api/guards.ts`)**: Deterministic validators gate every outbound API mutation (`assign`, `clean`, `repair`, `reply`), blocking invalid tiers, Floor 1 violations, dirty/occupied/blocked rooms, duplicate replies, ungrounded escalation mismatches, and refund promises even if an LLM tries to emit one.

### Ops Dashboard

The zero-build dashboard (`public/`, served by `OpsServer` strictly on loopback `127.0.0.1` with Host/Origin checks and a per-process `X-Ops-Token`) streams real-time `DashboardSnapshot` updates via Server-Sent Events (`/api/stream`) with no secrets exposed:

- **Room Grid & Status**: Live occupancy, cleanliness, active cleaning/repair markers, blocked floors/rooms, and held rooms across floors 1–4.
- **Bookings, Messages & Queues**: Arrival waits, parsed guest constraints, message SLA countdowns, triage topics/escalations, prioritized cleaning queue, and repair queue.
- **Notice Plans & Manual Overrides**: View planned mid-day notices, inspect execution logs, and run Zod-validated, guard-checked overrides via `POST /api/override` (`assign`, `clean`, `repair`, `reply`, `block_room`, `unblock_room`, `block_floor`, `unblock_floor`, `evacuate_floor`, `approve_notice`, `cancel_notice`, `pause_auto`, `resume_auto`, `resolve_ambiguous`).
- **Stale-Response Fencing**: Every snapshot carries a monotonic `stateRevision`; the browser also tracks SSE `streamGeneration` and discards `/api/state` responses from older stream generations, equal/lower revisions within the same run, or deferred prior-run fetches.
- **System Telemetry**: Priority rate limiter metrics, DeepSeek circuit breaker / latency / token counts, critical SLA & ambiguous-hold alerts, and redacted event logs.
- **Security Headers**: Strict Content Security Policy, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, 64 KB body limit, and DOM-safe rendering with no `innerHTML`.

<details>
<summary><strong>Deep-Dive: Safety, Crash Recovery &amp; Operational Guardrails</strong></summary>

- **Refund & Escalation Policy**: Escalation is `true` strictly for grounded refund/compensation requests or safety hazards. Multi-clause checks in `MessageTriager`, `eligibility.ts`, and `validateReply` block and rewrite any refund, discount, credit, free-night, or waived-charge promise. Manual replies must reference a known message source (`UNKNOWN_MESSAGE_SOURCE`) so escalation policy can be verified.
- **Room & Staff Integrity**: Blocks assignments into dirty, occupied, held, blocked, cleaning, undersized, or non-Floor-1 (for `step_free` or `requiredFloor: 1`) rooms; blocks cleaning occupied, clean, or blocked rooms; enforces max 2 concurrent cleaners and 1 active repairer.
- **Notice Approval, Cancellation & Destination Floors**: Notices flagged `requiresApproval: true` never auto-execute even with `NOTICE_AUTO_EXECUTE_DELAY_MS=0` and surface as critical alerts until explicitly approved via `approve_notice`. Mid-evacuation `cancel_notice` and `pause_auto` halt before the next move, `executing` notices do not auto-retry while paused, custom move progress is persisted structurally in `completedCustomMoveIds`, and `requiredFloor` constraints prevent moving mobility guests onto the wrong floor (priority-cleaning dirty target-floor rooms instead).
- **Decoupled Safety Relocation & Idempotent Side Effects**: Urgent `roomMoveJustified` safety moves execute even if the outbound `/reply` POST fails or is ambiguous. Applied repair/ETA/constraint/move side effects are recorded per `messageId` in `appliedMessageSideEffects` so retries never duplicate repairs or double-move guests.
- **Write-Ahead Journaling & Ambiguous-Write Holds**: Before every POST (`assign`, `clean`, `repair`, `reply`), `HotelEngine` writes its pending intent into `pendingAmbiguousOps` (room operations, which record `admitted: false` while queued and update/persist `admitted: true` with a fresh `recordedAtEventId` watermark inside `beforeSend` at rate-limiter admission) or `pendingAmbiguousReplies` (reply holds keyed by `messageId`) and flushes a schema-validated `session.json` (refusing to overwrite an existing valid snapshot on validation error). Assignment holds skip `admitted === false` while queued and reconcile once the target room is fresh via either a confirmed `staying` booking on that room or an unambiguous live room occupant match (including legacy pre-upgrade holds without `admitted`). Clean holds skip `admitted === false` while queued and reconcile once the room is fresh and `clean` or `cleanerInside` with `cleanerStateKnown !== false` (including legacy pre-upgrade holds without `admitted`). Repair holds are never auto-cleared from local `repairActive` state and strictly require a confirmed `POST /repair`, an applied `repair.finished` event strictly newer than an `admitted === true` `recordedAtEventId` watermark, or operator `resolve_ambiguous`. Every POST requires endpoint-scoped confirmation (HTTP `204` or a recognized success payload for that endpoint without negative operation flags; unrecognized `2xx` bodies are treated as ambiguous and explicit failure flags/fields return `ok: false`). Expected `room`/`room_number`/`roomNumber`, `booking_id`/`bookingId`, and `message_id`/`messageId` aliases are validated on their respective endpoints (rejecting explicit `null` or mismatches); conflicting `reply_id`/`replyId` or `finishes_at`/`finishesAt` alias pairs are rejected on any endpoint; invalid or explicit-`null` `reply_id`/`replyId` is rejected on `/reply`; and invalid or explicit-`null` `finishes_at`/`finishesAt` (validating calendar date, clock time, seconds, and timezone-offset components, including time-only offsets) is rejected on `/clean` and `/repair`. Room freshness is derived strictly from rows actually merged by `hydrateRooms` against the merge-time clock and version: manual actions check per-room freshness while automated dispatch phases recheck full inventory coverage between phases and at send admission. Message room provenance is captured at receipt (`receiptRoom`) from the explicit `room`, explicit `booking_id`, or an unambiguous active (`upcoming`/`arrived`/`staying`, excluding terminal and `unknown`) booking via the shared `isActiveBookingStatus` allowlist; legacy pre-upgrade roomless records without `receiptRoom` are treated as unknown provenance so delayed triage or retries never repair or move a room assigned later.
- **Atomic Reply Claiming & Unified Commit Boundary**: Auto and manual replies share a lock-guarded `claimedReplyIds` fence checked before releasing the lock for `POST /reply`, preventing concurrent duplicate replies. Mutating overrides, dispatches, and commit steps are serialized through `withMutationLock` with precondition revalidation and terminal-booking checks after `assign` confirmation.
- **Startup Clock-Skew Tolerance & Shutdown Drain Barrier**: Initial/resumed hydration loads `/rooms` before advancing the clock from `/status` or `/bookings`, gating auto-dispatch on `roomsHydrated`. On `stop()`, new manual actions are rejected immediately (`ENGINE_STOPPING`) while in-flight hydration, ticks, AI tasks, manual overrides, and the mutation queue drain within a bounded timeout before the final session flush.
- **Prompt-Injection Defense**: Untrusted guest comments, messages, and notices are wrapped in XML delimiters with explicit system boundaries; deterministic post-guards re-verify `escalate`, `topics`, `repairUrgent`, `roomMoveJustified`, and refund wording.
- **Rate Limiting & Fault Tolerance**: 4-lane priority token bucket (`URGENT > HIGH > NORMAL > POLL`) stays below the API rate limit, honors `Retry-After` on `429`, retries transient `GET` `5xx`/network faults with exponential backoff, never blindly retries ambiguous `POST` mutations, and auto-disables pre-assignment on `upcoming` bookings if the server rejects them with a non-retryable `4xx`.
- **Stale `/bookings` Protection & Secret Redaction**: Resuming skips overwriting existing bookings from stale hourly `/bookings` reports while re-reconciling live `/rooms`. `toSafeConfig()`, `redactSecrets()`, and `sanitizeValueForEgress()` scrub API keys, bearer tokens, key prefixes, and local paths from startup output, logs, errors, `session.json`, JSONL run logs (`runs/<runId>.jsonl`), and dashboard responses.

</details>

---

## Quickstart

1. **Install dependencies** (requires Node.js `>= 20`):

   ```bash
   npm ci
   ```

2. **Configure environment variables**:

   Copy `.env.example` to `.env` (never commit `.env`!) and set your credentials. Note that `src/index.ts` reads `process.env` directly and does **not** load `.env` automatically.

   Required / optional keys:
   - `AZZURO_HOTEL_API_KEY` (or `HOTEL_API_KEY`) — required Hotel REST API key
   - `DEEPSEEK_API_KEY` — optional; falls back to deterministic AI when unset

   Optional non-secret settings (see `.env.example`):

   | Variable | Default | Description |
   | --- | --- | --- |
   | `HOTEL_API_BASE_URL` | `https://ai-interview.azzurrohotels.com/api/hotel/v1` | Hotel REST API base URL |
   | `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | DeepSeek API base URL |
   | `DEEPSEEK_MODEL` | `deepseek-chat` | DeepSeek model identifier |
   | `OPS_PORT` | `4310` | Localhost port for the Ops Console |
   | `NOTICE_AUTO_EXECUTE_DELAY_MS` | `0` | Delay before auto-executing planned notices (`0` = immediate, unless `requiresApproval` is set) |
   | `PRE_ASSIGN_LEAD_MINUTES` | `15` | Lead window for pre-assigning upcoming arrivals |

3. **Run the engine**:

   - **Node 20.6+ with `.env` file**:
     ```bash
     node --env-file=.env --import tsx src/index.ts
     ```
     (or `npx tsx --env-file=.env src/index.ts`)
   - **Windows PowerShell**:
     ```powershell
     $env:AZZURO_HOTEL_API_KEY = "<your-hotel-api-key>"
     $env:DEEPSEEK_API_KEY = "<your-deepseek-api-key>" # optional
     npm start
     ```
   - **Bash / zsh**:
     ```bash
     set -a; source .env; set +a
     npm start
     ```
     (or `export AZZURO_HOTEL_API_KEY="<your-hotel-api-key>"` then `npm start`)

   Open the printed dashboard URL (`http://127.0.0.1:4310`) to monitor live state and issue manual overrides. Stop cleanly with `Ctrl+C` (`SIGINT`/`SIGTERM`), which stops accepting new overrides, cancels startup/ticks once shutdown begins, drains in-flight work within a bounded timeout, and flushes a schema-validated `data/session.json` for safe hot-restart resumption.

### Scripts

| Command | Description |
| --- | --- |
| `npm start` | Start the autonomous engine and local Ops Console (reads process env) |
| `npm run dev` | Start in watch mode with `tsx watch` |
| `npm run typecheck` | Run strict TypeScript check (`tsc --noEmit`) |
| `npm test` | Run the offline Vitest test suite (all 5 suites) |
| `npm run eval:llm` | Run the standalone live DeepSeek evaluation harness (`scripts/eval-llm.ts`, requires `DEEPSEEK_API_KEY`) |

---

## Usage Walkthrough

See **[docs/USAGE.md](docs/USAGE.md)** for full step-by-step operator workflows, including:
- First-run onboarding on the 4×5 Floor Matrix, SLA alerts, and API/LLM telemetry pills
- Authenticated `POST /api/override` calls (extracting `<meta name="ops-token">` in PowerShell and `curl`)
- Handling `requiresApproval` mid-day notices (`block_room`, `assign` with `allowMove: true`, `approve_notice`, `cancel_notice`)
- Distinguishing `HTTP 503` vs `HTTP 504` ambiguous write holds before calling `resolve_ambiguous`
- Mid-run hot-restart recovery from `data/session.json` and running `npm run eval:llm`

---

## Self-Hosting & Deployment

See **[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md)** for complete prerequisites, environment variables, offline/mock operation, OpenAI-compatible provider settings, single-instance production deployment (`systemd` / PM2 / Kubernetes `StatefulSet` `replicas: 1`), security boundaries, and troubleshooting.

Container configuration is provided in **[Dockerfile](Dockerfile)** and **[docker-compose.yml](docker-compose.yml)**:

```bash
cp .env.example .env
# Edit .env with your credentials (never commit .env)
docker compose up --build
```

> **Note:** `OpsServer` intentionally binds to literal `127.0.0.1` for local loopback security (`src/server/opsServer.ts`). `docker-compose.yml` therefore uses `network_mode: host` on Linux; see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#docker-compose) for details and desktop Docker options.

---

## Testing & Evaluations

- `node --check public/app.js` — verifies zero-build browser script syntax.
- `npx tsc --noEmit` — strict TypeScript check (`strict`, `noUncheckedIndexedAccess`, `NodeNext`).
- `npx vitest run` — 5 offline test suites (204 tests total):
  - `tests/aiGuards.test.ts` (99 tests) — DeepSeek client, circuit breaker, comment parsing, message triage (incl. uncontracted negative repair defect verbs), outbound billing policy (incl. zero-rate/tab/payment-waiver/passive & parenthetical stay-settlement/hotel-paid commitments & prefix-scoped guest-payment/UI-tab/amenity controls), source-evidence subject-bound fire-exit clearance/prohibition/negation/comma-clause/coordinated-subject/`while`-contrast/positive bottled & vessel water-electrical contact/contraction/qualified-decimal-currency scoping, and notice planning (incl. Oxford-comma & comma-repeated room lists, comma/conjunction declarative `stays`/`remains open` exceptions, negation qualifiers, floor-room overlap contradictions, courtesy prefixes, curly apostrophes, blocked, compound, alphanumeric/decimal full-token invalid & hedged explicit target locks).
  - `tests/apiAndState.test.ts` (41 tests) — Pre-flight guards, priority rate limiter, API normalization/endpoint-scoped ack classification/negative flags/all-alias echoed-ID & explicit-`null` rejection/full Gregorian calendar-time-offset `finishes_at` validation (incl. time-only offsets, years `0000–9999`, and leap-day rules)/retry, event-driven state store (incl. shared `isActiveBookingStatus` receipt attribution excluding terminal and `unknown` bookings), and schema-validated atomic persistence/redaction.
  - `tests/solverAndScheduler.test.ts` (26 tests) — Exact Hungarian + bounded branch-and-bound room solver, lookahead scarcity, notice relocation planning, and clean/repair schedulers.
  - `tests/opsServer.test.ts` (15 tests) — Loopback bind, Host/Origin/`X-Ops-Token` enforcement, egress redaction, SSE limits/backpressure, `stateRevision` equal-timestamp updates, and SSE `streamGeneration` stale-fetch fencing.
  - `tests/fullDaySimulation.test.ts` (23 tests) — End-to-end 06:00–22:00 HTTP simulation, stale `/bookings`, `500`/`429` retries, mid-day hot-restart, floor 3 water leak evacuation, safety hazard move, notice delay + priority-clean retry, explicit destination locks (incl. blocked, floor-mismatched, separate-sentence, compound, invalid-token/alphanumeric/decimal-isolation & hedged conflicting targets), declarative `stays`/`remains open` notice handling, merge-derived per-room freshness & inter-phase auto-dispatch gating, delayed clean/repair acks, queued/stale/legacy/un-admitted repair hold protection (no local `repairActive` self-clear), late-day clamped safety deadlines, delayed/roomless/legacy-missing `receiptRoom` & same-name active-vs-historical/unknown triage/retry isolation, startup shutdown barrier (incl. queued tick), and full stderr/error redaction.

---

## Known Limitations

- **Single-process architecture:** `PriorityRateLimiter` and `data/session.json` are local per-process; do not run multiple replicas against the same API key or volume.
- **Startup-only `/bookings` refresh:** Late walk-in guests arriving between hourly `/bookings` snapshots may initially lack `roomType` metadata until the next report refresh.
- **Conservative deterministic guards:** Romanized non-English complaints (e.g., Hinglish) can have `needsRepair` or `safety` stripped by English/Spanish deterministic grounding rules and benefit from operator monitoring via the Ops Console.
- **Loopback-only dashboard binding:** `OpsServer` binds strictly to `127.0.0.1` (no `0.0.0.0` bind flag is exposed) to prevent accidental LAN exposure of manual override endpoints.

---

<details>
<summary><strong>Brand Kit, Social Previews &amp; Explainer Assets</strong></summary>

- **Logo System (`docs/media/brand/`):** `symbol.svg`, `symbol-light.svg`, `symbol-dark.svg`, `logo-light.svg`, `logo-dark.svg`, `wordmark-light.svg`, `wordmark-dark.svg`, `logo-mono-light.svg`, `logo-mono-dark.svg`, `favicon.svg`, `favicon.ico`, `favicon-32x32.png`, `favicon-64x64.png`, `avatar.svg`, `avatar-1024.png`, `logo-transparent.png`, `symbol-transparent.png`
- **Social &amp; Portfolio Banners (`docs/media/social/`):**
  - [LinkedIn Banner (`1200×627`)](docs/media/social/linkedin-banner-1200x627.png)
  - [Open Graph Preview (`1200×630`)](docs/media/social/og-preview-1200x630.png)
  - [GitHub Social Preview (`1280×640`)](docs/media/social/github-social-1280x640.png)
  - [Portfolio Hero (`1920×1080`)](docs/media/social/portfolio-hero-1920x1080.png)
  - [Square Social Graphic (`1080×1080`)](docs/media/social/square-social-1080x1080.png)
- **Motion Explainer (`docs/media/`):** [explainer-web.mp4](docs/media/explainer-web.mp4) (`1920×1080`, `60 fps`, `27s`, H.264 + AAC 48 kHz stereo), [preview.gif](docs/media/preview.gif), [video-thumbnail.png](docs/media/video-thumbnail.png), and 5 keyframe stills under `docs/media/keyframes/`.

</details>

---

## License

No open-source license file is currently declared in this repository. Add a `LICENSE` file (e.g., MIT or Apache-2.0) before redistributing or accepting external contributions.
