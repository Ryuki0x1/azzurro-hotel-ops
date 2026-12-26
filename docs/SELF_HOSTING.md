# Self-hosting Azzurro Hotel Ops

Use one engine per hotel. Starting it can send real assignments, replies and work orders. For a rehearsal, run the offline suite first.

## Install and verify

Use Node.js >= 20 with npm. Node 22 supports all commands below. Docker Compose and the Infisical CLI are optional.

```sh
git clone https://github.com/Ryuki0x1/azzurro-hotel-ops.git
cd azzurro-hotel-ops
npm ci
npm run typecheck
npm test
```

The 204 offline tests include a simulated day, faults and restart recovery. They need no credentials. Keep development dependencies installed because `npm start` runs `tsx`.

## Configure the process

Use a secret manager or a private, ignored `.env` based on `.env.example`. Keys are trimmed and must contain at least six characters. Never commit credentials or put them in URLs.

### Required for live hotel operations

| Variable | Use |
| --- | --- |
| `AZZURO_HOTEL_API_KEY` | Hotel credential. Preserve the spelling with one R. |
| `HOTEL_API_KEY` | Alternative only when the primary variable is absent. Remove even a blank primary entry to use this alias. |

### Optional settings

| Variable | Default | Meaning or accepted range |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | unset | Enables model calls. Required for live evaluation. |
| `HOTEL_API_BASE_URL` | `https://ai-interview.azzurrohotels.com/api/hotel/v1` | Hotel API root |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | Trusted OpenAI-compatible API root, including version path if needed. Client appends `/chat/completions`. |
| `DEEPSEEK_MODEL` | `deepseek-chat` | Nonempty provider model name |
| `OPS_PORT` | 4310 | Integer 1–65535 |
| `NOTICE_AUTO_EXECUTE_DELAY_MS` | 0 | 0–300000 ms for eligible plans. Explicit approval still takes precedence. |
| `AUTO_MOVE_ON_SAFETY_MESSAGE` | false | Only literal `true` enables unsolicited safety moves |
| `PRE_ASSIGN_LEAD_MINUTES` | 15 | 0–180 hotel minutes |
| `RATE_LIMIT_MAX_PER_SEC` | 3.5 | Positive hotel request rate up to 3.5 per second |
| `LLM_TIMEOUT_MS` | 8000 | 500–30000 ms |
| `LLM_MAX_CONCURRENCY` | 3 | 1–10 concurrent AI tasks |
| `POLL_EVENTS_INTERVAL_MS` | 1000 | 250–10000 ms |
| `POLL_ROOMS_INTERVAL_MS` | 5000 | 1000–30000 ms |
| `DATA_DIR` | `data` | Session directory relative to working directory unless absolute |
| `RUNS_DIR` | `runs` | Run log directory, same path rules |

Without `DEEPSEEK_API_KEY` the engine uses deterministic fallbacks and still contacts the hotel. For provider testing, see [live evaluation](USAGE.md#5-evaluate-deepseek).

## Start locally

With variables already injected, run `npm start` or `npm run dev` for watch mode. Neither npm script loads `.env` automatically. For a local file, copy once, populate it privately, then use Node 22 to load it explicitly.

**Bash**

```bash
umask 077
cp -n .env.example .env
# Configure .env before continuing.
node --env-file=.env --import tsx src/index.ts
```

**PowerShell**

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
# Configure .env before continuing.
node --env-file=.env --import tsx src/index.ts
```

**Infisical with PowerShell** — Sign in to the CLI. Set `INFISICAL_PROJECT_ID` in the shell or supply `-ProjectId`. Optionally set `INFISICAL_CLI_PATH` to the executable or supply `-InfisicalPath`. The wrapper defaults to `infisical` on PATH and retrieves both named keys, `AZZURO_HOTEL_API_KEY` and `DEEPSEEK_API_KEY`, even for evaluation. It restores their previous process values on exit. Choose one command.

```powershell
.\scripts\run-hotel.ps1 -EnvName dev -SecretPath /
.\scripts\run-hotel.ps1 -EvalLlm
```

Open [the dashboard](http://127.0.0.1:4310) and follow the [operator walkthrough](USAGE.md).

## Docker Compose on native Linux

The server insists on literal `127.0.0.1`. Compose uses `network_mode: host` so the host shares that loopback interface. This also gives the container access to other host-local services. Bridge port publishing cannot reach a container's loopback listener. `EXPOSE 4310` is metadata. For Windows, macOS or isolated networking, run directly on the host.

Configure `.env` first. Keep default directory names so the two bind mounts persist writes. Ensure the image's `node` user can write both host directories. For new directories on standard rootful Linux Docker, use the image UID and GID as follows.

```bash
docker compose config --quiet
docker compose build
mkdir -p data runs
sudo chown "$(docker compose run --rm --no-deps -T hotel id -u):$(docker compose run --rm --no-deps -T hotel id -g)" data runs
docker compose up -d
docker compose logs -f hotel
```

Check `curl -fsS http://127.0.0.1:4310/api/health` from another terminal. Stop with `docker compose down`. Compose sets a 512 MiB limit, `unless-stopped` restart policy and 30-second stop grace period. Only build with a trusted local builder. The Dockerfile copies selected inputs and excludes runtime state and credentials from image layers.

## Operating continuously

- For systemd, use a dedicated unprivileged account, repository working directory, injected environment, `ExecStart=/usr/bin/node --import tsx src/index.ts` (adjust the binary path), `Restart=on-failure` and `TimeoutStopSec=30s`. With PM2 use one fork and a 30-second kill timeout. Avoid overlapping restarts.
- Send SIGINT or SIGTERM to the engine. It waits up to 10 seconds for work to drain, flushes state and stops the dashboard. Check shutdown logs before replacing it, especially with npm or container wrappers.
- Back up `data/session.json` privately. Rotate completed `runs/*.jsonl` files by age and size, compress archives and enforce retention. Leave the active run intact.
- In Kubernetes use a StatefulSet with `replicas: 1`, writable PVC storage at `/app/data` and `/app/runs`, and secret-manager injection. `PriorityRateLimiter` is process-local and the session file has one writer. Disable horizontal scaling. Use an in-pod loopback health check and authorized port forwarding on the same port. Avoid public ingress.

## Security boundaries

The server checks a single exact Host including port. Overrides require JSON and one matching `X-Ops-Token`. If supplied, Origin must match exactly. The page exposes the token to local readers for CSRF protection. Any local client with dashboard access can obtain it. Restrict machine access and avoid public proxies. Strict CSP limits scripts and connections to self and forbids framing.

`redactSecrets()` masks configured keys and common credential patterns. `sanitizeValueForEgress()` recursively sanitizes keys and values before truncation. Treat logs and sessions as sensitive guest data. Only use approved providers. XML-style delimiters mark untrusted prompt content. Deterministic checks guard against refund promises and enforce escalation for detected refund and safety concerns. Review ambiguous language manually, especially Romanized non-English repair and safety reports outside the English/Spanish rules.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Missing key | Check the spelling, environment loader and blank alias precedence. The Infisical wrapper needs both keys. |
| Hotel 429 | Respect Retry-After and check for duplicate instances. Explicit rejection allows bounded retries, including POST. Excessive delays can fail the request. |
| Hotel POST 503 or 504 | Treat the write as uncertain. [Verify the hold](USAGE.md#3-investigate-an-uncertain-write) before retrying. |
| Stale bookings or missing walk-in | The upstream hourly snapshot may lag events. The engine reads `/bookings` at startup, with no hourly polling loop. Check arrivals and live rooms before acting on late walk-ins. |
| DeepSeek breaker open | Check endpoint, credentials, quota and timeouts. After three counted failures the default cooldown is 30 seconds, then a request can probe recovery. Fallbacks continue. |
| Corrupt session | Stop the writer and preserve the file and logs. Invalid JSON or schema returns no saved session and a later save can replace it. Restore a validated same-day backup or isolate the bad file and reconcile outstanding writes upstream before starting fresh. Check permissions for I/O errors. |
