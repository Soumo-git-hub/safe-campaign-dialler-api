# Safe Campaign Dialler API

A runnable technical-interview implementation for a safe voice-campaign backend. It accepts lead lists, starts campaigns against a deterministic fake dialler, enforces India calling hours and workspace isolation, and protects both concurrency slots and prepaid seconds under races.

This is a modular monolith. Express handles HTTP, PostgreSQL is the source of truth, and a small PostgreSQL-backed polling worker provides durable at-least-once delivery. Redis/BullMQ is intentionally not required for this assignment: the queue is persisted in the same database as the financial and call state.

## Features

- Multipart CSV import with UTF-8 BOM handling, row limits, E.164 validation, file and workspace deduplication, and safe row-level counts.
- Campaign lifecycle: DRAFT, RUNNING, PAUSED, COMPLETED, CANCELLED.
- Deterministic `FakeDiallerProvider` by default, with an explicit optional Twilio provider for one real test call.
- 09:00 inclusive–21:00 exclusive `Asia/Kolkata` calling window with UTC persistence and testable pure functions.
- Workspace-scoped DNC, checked at enrolment, scheduling, and immediately before admission.
- PostgreSQL row-lock admission across all campaigns in a workspace.
- Integer-second wallet reservations and once-only settlements.
- Durable idempotency records scoped by workspace and request hash.
- Retry policy for simulated busy failures, with persisted attempt history and exponential backoff.
- Expired-lease recovery and conservative treatment of ambiguous provider timeouts.
- Mock voice is the default for all six supported locales; an optional GroqCloud path adds streamed English, Hindi and Telugu conversation with Whisper STT and English TTS, plus the existing local Indic speech bridge.
- Structured response envelope, request IDs, health/readiness, pagination, and metrics.

## Architecture

```mermaid
flowchart LR
  Client --> API[Express API]
  API --> DB[(PostgreSQL source of truth)]
  DB --> Queue[Persisted jobs table]
  Queue --> Worker[Call worker]
  Worker --> Admission[Workspace-locked admission]
  Admission --> DB
  Worker --> Fake[FakeDiallerProvider or TwilioDiallerProvider]
  Fake --> Settle[Lease-fenced settlement]
  Settle --> DB
  Voice[Mock or optional Groq voice] --> API
  API -. optional .-> Groq[GroqCloud LLM + Whisper/TTS]
  API -. optional .-> Bridge[Local Python ASR/TTS bridge]
```

The demo `X-Workspace-Id` header is only an identity shortcut. A real deployment needs authenticated, authorised workspace membership and an admin-only crediting flow.

## Run locally

Requirements: Node.js 20+ (current LTS is fine) and Docker Desktop. Compose publishes its PostgreSQL container on host port `15432` so it does not collide with a separate PostgreSQL installation on host port `5432`.

```powershell
docker compose up -d postgres
Copy-Item .env.example .env
pnpm install --frozen-lockfile
pnpm run db:migrate
pnpm run db:seed
pnpm run build
pnpm start
```

If Docker or host PostgreSQL connectivity is unclear, run
`powershell -ExecutionPolicy Bypass -File scripts/diagnose-database.ps1`.
It prints only database identity, host/port and Compose status; it does not
print the connection string or password.

The API is at `http://localhost:3000`.

With the fake-provider server running, `pnpm run demo` creates a per-run demo
import, adds a run-scoped DNC entry, credits development wallet seconds, creates
a fresh campaign with unique idempotency keys, starts four selected leads, and
polls until the fake scenarios settle. It demonstrates normal completion,
`busy -> answered`, permanent failure, DNC skip, and wallet settlement. The
demo's fake busy/permanent sequences are held in worker memory; restart the
fake-provider server between demonstrations to re-arm them.

```powershell
Invoke-RestMethod http://localhost:3000/health
Invoke-RestMethod http://localhost:3000/ready
```

Seed workspace IDs:

- Workspace A: `00000000-0000-0000-0000-000000000001`
- Workspace B: `00000000-0000-0000-0000-000000000002`

## API examples

All `/v1` routes require `X-Workspace-Id`.

Import leads:

```powershell
curl.exe -X POST http://localhost:3000/v1/leads/import `
  -H "X-Workspace-Id: 00000000-0000-0000-0000-000000000001" `
  -F "file=@fixtures/leads.csv"
```

Credit demo seconds:

```powershell
curl.exe -X POST http://localhost:3000/v1/wallet/credit `
  -H "X-Workspace-Id: 00000000-0000-0000-0000-000000000001" `
  -H "Content-Type: application/json" -H "Idempotency-Key: credit-1" `
  -d "{\"seconds\":120,\"reason\":\"demo\"}"
```

Create and start a campaign. If `leadIds` is omitted, all current workspace leads are enrolled.

```powershell
$headers = @{ 'X-Workspace-Id' = '00000000-0000-0000-0000-000000000001'; 'Content-Type' = 'application/json'; 'Idempotency-Key' = 'campaign-1' }
$body = @{ name='April demo'; defaultLanguage='en-IN'; maxCallDurationSeconds=20; maxAttempts=3 } | ConvertTo-Json
$campaign = Invoke-RestMethod http://localhost:3000/v1/campaigns -Method Post -Headers $headers -Body $body
Invoke-RestMethod "http://localhost:3000/v1/campaigns/$($campaign.data.id)/start" -Method Post -Headers ($headers + @{ 'Idempotency-Key'='campaign-start-1' }) -Body '{}'
```

Useful reads: `GET /v1/wallet`, `GET /v1/campaigns/:id`, `GET /v1/campaigns/:id/calls`, `GET /v1/metrics`. DNC uses `POST /v1/dnc` with `{ "phoneNumber": "+919000000001" }`; it is workspace-scoped.

Responses are `{ data, requestId }` on success and `{ error: { code, message }, requestId }` on errors. Stack traces and raw phone numbers are not returned or logged.

## Correctness decisions

### Workspace concurrency and wallet

Admission takes the workspace row lock first, then the call row lock. In that transaction it verifies campaign state, DNC, IST hours, active leases, and `balanceSeconds - reservedSeconds >= maxCallDurationSeconds`. It increments `reserved_seconds` before the provider call and writes a unique attempt lease. No network call occurs while the lock is held.

On completion, settlement locks the workspace and attempt, inserts one `wallet_settlements` row keyed by `attempt_id`, charges `min(max(measured, 0), reserved)`, and releases the full reservation. The database checks non-negative balances/reservations and `reserved_seconds <= balance_seconds`. A duplicate completion sees the settlement row and does nothing.

The active count is the number of non-expired `CLAIMED`, `DIALING`, or `IN_PROGRESS` calls. A lease token fences stale workers. Lease recovery releases a reservation and either schedules a bounded retry or marks the attempt final; if the attempt had reached `DIALING`/`IN_PROGRESS`, recovery conservatively charges the full reservation as `LEASE_EXPIRED_PROVIDER_UNKNOWN` so a possible fake call cannot become unaccounted. For a real dialler, an expired lease after provider placement requires provider status reconciliation and a confirmed hangup before releasing an unknown external resource; the fake provider is bounded and deterministic.

### DNC ordering

DNC mutation and call admission both lock the workspace row first. If DNC commits first, admission observes it and records `SKIPPED_DNC` without a reservation. If admission commits first, the call may already be handed to the provider before a later DNC commit; this database boundary cannot undo an external call. The guarantee is precise rather than claiming that a later opt-out can cancel a call already placed.

### Idempotency

`Idempotency-Key` is stored as `(workspace_id, key)` with a SHA-256 hash of method, operation/resource identity, and body. The insert, business write, and response snapshot happen in one transaction. A concurrent same-key request waits on `SELECT ... FOR UPDATE` and replays the committed response. A different request or resource with the same key returns `409 IDEMPOTENCY_KEY_REUSED`; the record survives process restarts.

### Retry policy

The fake provider can produce `answered`, `busy`, `timeout`, and permanent failure outcomes. Busy is retryable with persisted attempt numbers and exponential delay capped by configuration. DNC, insufficient funds, cancellation, invalid configuration, and permanent failure do not retry. An ambiguous timeout is not automatically retried; this avoids duplicate real-world calls unless provider idempotency or reconciliation makes placement safe. For the fake provider, the attempt ID is the placement idempotency key.

## Voice simulation and latency

`src/modules/voice.ts` deliberately provides a deterministic mock event-stream demonstration, not a claim of natural speech quality. It includes short locale-specific turns, explicit mock intents, opt-out wording, partial/final/response/TTS event types, and cancellation-compatible async generators. The mock path is always available and is the default.

### Optional GroqCloud AI voice

Mock mode remains the default and does not require credentials. To enable the
Groq path for `POST /v1/voice/turn`, configure a key in `.env` or in the
PowerShell process environment:

```powershell
Copy-Item .env.example .env
$env:GROQ_API_KEY='gsk_your_key_here'
$env:VOICE_MODE='groq'
$env:GROQ_MODEL='openai/gpt-oss-20b'
$env:VOICE_DEMO_LANGUAGE='en-IN'
$env:VOICE_PLAY='true'
pnpm run voice:demo
```

The adapter uses Groq's OpenAI-compatible base URL
`https://api.groq.com/openai/v1`, streams chat-completion SSE deltas, and
propagates `AbortSignal` cancellation. `openai/gpt-oss-20b` is the configured
low-latency default; the model can be changed with `GROQ_MODEL`.

Groq Whisper (`GROQ_STT_MODEL`, default `whisper-large-v3-turbo`) is used for
uploaded WAV input and supports multilingual transcription. Groq TTS is used
only for English with `canopylabs/orpheus-v1-english`; Hindi and Telugu use the
existing optional `voice-local` bridge when it is running. That bridge can be
configured for AI4Bharat IndicConformer and IndicF5/Silero, subject to their
model and commercial-licence terms. If local Indic TTS is unavailable, the
turn remains a truthful text response and reports an audio error rather than
claiming that audio was generated.

The Orpheus Groq model may require organization-level terms acceptance before
it returns audio. If the demo reports `GROQ_TTS_TERMS_REQUIRED`, open the model
in [Groq Console](https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english),
accept the terms with the organization administrator, then rerun the demo.

The voice runtime keeps the selected `en-IN`, `hi-IN` or `te-IN` language in
the system prompt, recognises explicit language switches, detects opt-out
intent, and safely falls back to mock mode on missing keys, timeouts, provider
errors or rate limits. `VoiceSession` cancels the prior turn on barge-in, and
turn IDs prevent stale response events from being treated as current output.
Metrics include STT finalisation, first LLM token, LLM completion, first TTS
audio and end-to-end first audio. Groq's TTS response is a complete WAV rather
than a native audio chunk stream, so first-audio latency is measured at WAV
availability, not playback start. No listening test has been treated as proof
of human-quality speech.

The provider boundaries are documented by [Groq OpenAI compatibility](https://console.groq.com/docs/openai),
[Groq GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b),
[Groq speech-to-text](https://console.groq.com/docs/speech-to-text), and
[Groq text-to-speech](https://console.groq.com/docs/text-to-speech/). Review
[Groq rate limits](https://console.groq.com/docs/rate-limits) before using a
free/developer account in a live demonstration. Groq API calls are optional,
but a key is still a secret and must never be committed.

### Optional one-call Twilio integration

The default provider remains `fake`. Setting `DIALER_PROVIDER=twilio` makes the
existing `CallWorker` use Twilio's REST Calls API. The call answer and recording
webhooks are mounted at `/v1/twilio/voice/*`. Each turn uses Twilio `<Record>`
to capture caller audio, sends the recording through the existing Groq STT →
LLM → TTS runtime, then plays the returned WAV with `<Play>`. This is a
turn-based media path, not a bidirectional low-latency Media Stream. It requires
a public HTTPS webhook URL and an owned/test phone number; no real provider is
contacted unless `DIALER_PROVIDER=twilio` is explicitly enabled.

```powershell
$env:DIALER_PROVIDER='twilio'
$env:TWILIO_ACCOUNT_SID='ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
$env:TWILIO_AUTH_TOKEN='do_not_commit_this'
$env:TWILIO_FROM_NUMBER='+1xxxxxxxxxx'
$env:TWILIO_WEBHOOK_BASE_URL='https://your-public-host.example'
$env:TWILIO_VALIDATE_WEBHOOKS='true'
$env:LEASE_SECONDS='180'
$env:VOICE_MODE='groq'
pnpm run build
pnpm start
```

Start an HTTPS tunnel to port 3000 if running locally, set its public origin
as `TWILIO_WEBHOOK_BASE_URL`, then import a lead using the test destination,
credit the workspace, create a campaign, and start it. The worker places one
call, and the call remains active while the worker waits for Twilio's completed
status before the existing settlement path charges the measured duration.
If Groq audio or the local bridge is unavailable, the webhook hangs up rather
than falling back to mock audio.

Voice metrics use monotonic process clocks for in-process events. Persisted call/provider measurements use database timestamps. `/v1/metrics` exposes p50/p95 where data exists; local targets are targets, not fabricated benchmark results.

## Tests and quality gates

```powershell
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run build
```

Unit tests cover calling-hours boundaries, server timezone independence, fake dialler determinism, multilingual fallback, Unicode, and opt-out intent. The PostgreSQL locking suite is excluded from the default unit command and must run against a disposable real database. Its preflight refuses to run without an isolated `TEST_DATABASE_URL`, so unavailable database tests fail clearly instead of being silently skipped:

```powershell
docker compose exec postgres psql -U postgres -d postgres -c "CREATE DATABASE dialler_test;"
$env:TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:15432/dialler_test'
pnpm run test:integration
```

For the direct PostgreSQL race harness, set an isolated test database and run
`pnpm run race:verify`:

```powershell
$env:TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:15432/dialler_test'
pnpm run race:verify
```

It runs 100-admission wallet and concurrency races, duplicate settlement, DNC isolation and expired-lease recovery. The database is required because JavaScript memory locks cannot prove the required cross-process invariants. In a CI pipeline, use a separate PostgreSQL service/database per test worker and truncate only that isolated database after each suite.

## Ten-minute demo

1. Start Compose, migrate, seed, build and start the API with `DIALER_PROVIDER=fake`. Restart this fake-provider process before each demo run so its configured one-shot scenario sequences are re-armed.
2. Run `pnpm run demo`; show the fresh campaign ID and the four final call outcomes.
3. Point out the `busy -> answered` attempt count, `SKIPPED_DNC`, and zero reserved wallet seconds.
4. Replay a campaign request with the same idempotency key; show the original response. Reuse it with another payload; show 409.
5. Set the isolated `TEST_DATABASE_URL` and run `pnpm run race:verify`; explain the PostgreSQL row-lock wallet/concurrency harness.
6. Run the mock voice tests. GroqCloud and Twilio are optional extensions only; neither is required for the assignment demo.
7. If desired, run `pnpm run voice:demo` with Groq credentials; Hindi/Telugu audio additionally needs the `voice-local` bridge.

The current wall clock is not used as a demo-time override. Calling-hours behavior is demonstrated safely through pure-clock tests instead of an unauthenticated time-changing endpoint.

## Production hardening

Replace the demo header with authentication and workspace authorisation; protect wallet crediting; add TLS, rate limits, audit logging, retention/deletion policies, encrypted secrets, provider webhooks and reconciliation; use a mature queue if throughput requires it; add database backups and migration rollback practice; and require a provider contract for idempotent placement, hangup, status lookup, and DNC propagation. Real speech quality, Hindi/Bengali pronunciation, and carrier behaviour require listening tests and measured provider integrations.

## Interview note

The separately prepared, fact-bounded project note is in [docs/interview-notes.md](docs/interview-notes.md). The supplied context contained verified facts for the NorthCap University IRO Smart Kiosk but not for UnReel or another AI project, so the second section intentionally avoids invented claims.
