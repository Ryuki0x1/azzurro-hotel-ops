# Operator walkthrough

Follow [setup](SELF_HOSTING.md) first. With the hotel key injected, run `npm start` from the repository root. For a private local file on Node 22, use `node --env-file=.env --import tsx src/index.ts` instead. Start only one copy. Automation starts enabled and can write immediately.

Open http://127.0.0.1:4310 using the printed port. Check the connection indicator and hotel clock before making decisions.

- **Floor Matrix (4×5)** shows floors 4 through 1 and rooms ending 01–05. Click a room to inspect it and check the selected number in Manual Override.
- **Active SLA Alerts** shows deadlines in hotel time. Prioritize arrived guests nearing 30 minutes, repairs nearing 120 minutes and cleaning nearing 240 minutes.
- **API and LLM pills** show limiter pressure and model health. Check the circuit breaker before interpreting fallback decisions.
- **Live Event & Action Log** lets you filter actions by category. The dashboard streams updates from `/api/stream`. For a point-in-time check, read `GET /api/state`.

## Send an authenticated override

The examples **pause automation**. Use them during an intentional intervention. In-flight work may still finish. Pick one shell and keep its helper for the workflows below. Use the exact dashboard origin with no trailing slash. The client supplies Host from the URL. Fetch a fresh token after each restart and keep it private.

**PowerShell**

```powershell
$base = 'http://127.0.0.1:4310'
$html = (Invoke-WebRequest -UseBasicParsing -Uri "$base/").Content
$token = [regex]::Match($html, '<meta name="ops-token" content="([^"]+)"').Groups[1].Value
if (!$token) { throw 'Missing dashboard token' }
function Invoke-HotelOverride([string]$Json) {
    Invoke-RestMethod -Method Post -Uri "$base/api/override" -ContentType 'application/json' -Headers @{ Origin = $base; 'X-Ops-Token' = $token } -Body $Json
}
Invoke-HotelOverride '{"action":"pause_auto"}'
(Invoke-RestMethod "$base/api/state").autoMode
```

**Bash with curl**

```bash
base=http://127.0.0.1:4310
token=$(curl -fsS "$base/" | sed -n 's/.*<meta name="ops-token" content="\([^"]*\)".*/\1/p')
hotel_override() {
  [ -n "$token" ] || { echo 'Missing dashboard token' >&2; return 1; }
  printf 'X-Ops-Token: %s\n' "$token" |
    curl -sS -H @- -H "Origin: $base" -H 'Content-Type: application/json' \
      --data-binary "$1" "$base/api/override"
}
hotel_override '{"action":"pause_auto"}'
curl -fsS "$base/api/state"
```

Check `ok` and `message`. HTTP 422 means the engine returned `ok: false`. Read the reason before resubmitting. To resume after review, run `Invoke-HotelOverride '{"action":"resume_auto"}'` or `hotel_override '{"action":"resume_auto"}'`.

## 1. Monitor an autonomous day

At 06:00 confirm the startup log shows fresh or resumed state, rooms have loaded and `autoMode` is true. The engine polls events and rooms, triages messages and schedules work. Watch arrivals as the default 15-minute pre-assignment window opens. Compare unexpected occupancy with the event log before overriding a stale booking. During the shift, review overdue tasks, safety escalations and approval requests. At 22:00 in the full-day scenario, check the finished state, record unresolved alerts and retain the run log. Use Ctrl+C to stop the process cleanly.

## 2. Handle a midday notice

Open **Plan reasoning & execution log**. Compare the deadline, affected rooms, capacity and proposed moves with current occupancy. A plan with `requiresApproval: true` waits even when the configured delay is zero. Copy the actual `noticeId` from `/api/state`. Pass one JSON object at a time as the quoted argument to your helper. All identifiers and rooms below are examples.

| Decision | JSON body |
| --- | --- |
| Execute the reviewed plan | `{"action":"approve_notice","noticeId":"N-17"}` |
| Cancel the pending plan instead | `{"action":"cancel_notice","noticeId":"N-17"}` |
| Keep a damaged room out of allocation | `{"action":"block_room","room":203,"reason":"Water leak"}` |
| Move an existing guest to a verified suitable room | `{"action":"assign","bookingId":"B-42","room":305,"allowMove":true}` |

Approval can start moves immediately. Check the execution log for unresolved moves. Cancellation does not undo completed work. For manual handling, pause automation, cancel the pending plan if appropriate, block the affected room and verify the destination is clean, vacant and meets guest constraints before moving. Confirm the new occupancy, then resume automation.

## 3. Investigate an uncertain write

Distinguish a hotel POST failure from a dashboard connection error. A hotel HTTP 503 signals unavailable service. HTTP 504 means a gateway timed out waiting for a response. Either write may have succeeded. An explicit 429 indicates rejection and follows the client's retry policy.

1. Pause automation and copy the exact hold key from the critical alert. Match its booking, room or message to the log. Check for `AMBIGUOUS_OUTCOME` in override feedback.
2. **Never clear a 504 assignment hold blindly.** Verify the hotel API's fresh `/rooms` response, occupant and booking against the intended destination and prior room. Apply the same check after a 503. A matching live update may reconcile the assignment automatically.
3. For cleaning, check cleanliness and cleaner presence. For repair, look for a subsequent `repair.finished` event because rooms do not report repair state. For replies, confirm delivery upstream. Leave the hold in place when evidence is inconclusive.
4. If the hold remains and you have verified that releasing it is safe, run, for example, `hotel_override '{"action":"resolve_ambiguous","key":"assign:B-42"}'`. Use the actual key, such as `reply:M-9` for a reply. This removes a local guard without sending or reversing the original write. Check state and alerts before resuming. Avoid duplicate sends.

## 4. Restart mid-run

Stop with Ctrl+C or SIGTERM and wait for shutdown. Preserve `data/session.json` and restart with the same hotel, working directory and storage. The engine checks live status, rooms and bookings. A valid session resumes unless saved hotel time is more than 30 minutes ahead of current time. Look for `Resumed persisted session` and compare the event cursor, replies and outstanding holds. A fresh session during the same day warrants [investigation](SELF_HOSTING.md#troubleshooting).

Reload the dashboard for a new token. Automation starts enabled again. A previous pause does not survive restart.

## 5. Evaluate DeepSeek

In a separate shell inject `DEEPSEEK_API_KEY` and run `npm run eval:llm`. With a local file on Node 22 use `node --env-file=.env --import tsx scripts/eval-llm.ts`. This sends evaluation cases to the configured provider and may incur charges. The direct evaluator needs no hotel credential. Review individual PASS/FAIL lines, live invocation counts and the offline fallback check. A nonzero exit warrants investigation even when fallback answers look correct.
