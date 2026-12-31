# SCOPE runtime architecture

This directory contains only documentation that is still coupled to executable SCOPE behavior.

<!-- toc:start -->
## Index

- [Runtime pipeline](#runtime-pipeline)
- [Documentation ownership](#documentation-ownership)
- [Repository code ownership](#repository-code-ownership)
- [Onboarding execution contract](#onboarding-execution-contract)
- [Onboarding observability contract](#onboarding-observability-contract)
- [Data ownership boundary](#data-ownership-boundary)
- [Observability API contract](#observability-api-contract)
- [MCP exposure matrix](#mcp-exposure-matrix)
- [Web design system](#web-design-system)
- [Provider architecture and contract](#provider-architecture-and-contract)
- [Template architecture and contracts](#template-architecture-and-contracts)
- [Evaluation architecture](#evaluation-architecture)
- [Batch-processing architecture](#batch-processing-architecture)
- [Test architecture](#test-architecture)
- [Web application architecture](#web-application-architecture)
- [Mode architecture and conventions](#mode-architecture-and-conventions)
- [Interview session transcript contract](#interview-session-transcript-contract)
- [Operations and runtime](#operations-and-runtime)
- [Supported CLIs](#supported-clis)
- [Supported job boards](#supported-job-boards)
<!-- toc:end -->

## Runtime pipeline

The canonical pipeline contract is generated from `src/lib/pipeline-registry.ts` into
[`PIPELINE_STAGE_CONTRACTS.md`](PIPELINE_STAGE_CONTRACTS.md). Do not hand-edit that generated file.

Current flow:

```text
Gmail Intake ───────┐
                    ├─> Unified Intake Queue -> Extraction -> Enrichment -> Canonical Postings -> Ranking
ATS Source Scan ────┘

ATS Source Discovery -> proposes source candidates -> explicit promotion -> ATS Source Scan
```

Scheduler desired state is owned by `runtime_modules.desired`; cadence belongs to `scheduler_jobs`.
The API/dashboard/MCP are read models over the same operational state.

## Documentation ownership

Operational procedures live in [`ARCHITECTURE.md#operations-and-runtime`](ARCHITECTURE.md#operations-and-runtime). The pipeline contract is generated, and the CLI/job-board catalogs are retained only while executable code/tests consume them. Historical public `scope` guides are not part of SCOPE documentation.

## Repository code ownership

The `app/` root owns configuration and top-level project metadata, not implementation files. Executable product code lives under `src/`, maintenance and generation tooling under `scripts/`, executable tests under `tests/`, and product documentation under `docs/`. New `.ts`, `.mjs`, or `.js` implementation files must not be added at the `app/` root; add them to the owning subtree instead.

The root-restructure migration is complete. The final integration state has zero implementation `.ts`/`.mjs`/`.js` files at `app/`; CI validates Core in six deterministic shards plus dedicated Browser/Web/Visual jobs; dependency downloads are warmed once and pulled by parallel validation jobs. Pipeline #795 validated the integration SHA green, and the live SCOPE smoke check passed for the API (`:4310`), MCP (`:4311`), and Web dashboard (`:3000/dashboard`).

## Onboarding execution contract

The canonical executable-now owner is `src/onboarding-readiness.ts`.

- **Ready** means a posting is executable now: its lane is eligible and the posting's own due time (`next_retry_at` or the maintenance equivalent) is open.
- **Waiting** means known work whose posting-level clock is still in the future or whose lane is not eligible. Waiting work owns no worker, claim or lease.
- Workers dequeue Ready work only. A Discovery/maintenance step that yields persists its checkpoint and next-at on that posting, yields the worker and resumes the same posting later.
- Allocation is work-conserving and follows Ready demand; Waiting never consumes capacity.
- API, MCP, queues, worker views and the Lane Strategy Catalog must consume the same readiness owner rather than re-deriving readiness independently.

The detailed behavior is enforced by the onboarding readiness/parity architecture tests. When documentation and those tests disagree, the executable owner plus tests win.

### Onboarding throughput architecture

The operational queues are `execution`, `discovery`, `retry` (Delayed Retry) and internal `heavy` (product name **Heavy Discovery**). Each class owns an independent runtime-configurable maximum concurrency; there is no global `onboarding_pool_size`, weighted allocator or fixed reservation. An empty class consumes zero workers, while runnable work may use up to that class's maximum.

Routing is **Adapter-first** and posting-owned. A versioned built-in Adapter is authoritative executable knowledge and routes matching postings directly to Execution; it does not need a Discovery proof to prove code that is already reviewed/tested. When no Adapter exists, an active learned Strategy (recipe) routes the posting to Execution. Only a posting with neither Adapter nor learned Strategy enters Discovery. When Discovery proves a reusable Strategy, the lane-level knowledge changes once and every compatible posting in Discovery or Heavy Discovery becomes Execution-eligible through normal read-model routing; no sibling posting lifecycle rows are migrated or copied. Heavy Discovery owns expensive/browser-heavy strategy discovery after the cheap deterministic path is exhausted. Delayed Retry owns temporal waits/backoff only; a future `next_retry_at` occupies no worker. Ordinary posting backoff remains posting-owned. Fresh explicit HTTP 429 / Retry-After evidence may close a provider admission gate shared across worker classes, but that gate never mutates sibling posting lifecycle. When the gate opens, canonical FIFO resumes.

`lane_strategy_runtime` contains only Discovery fencing/health (`current_run_id`, `run_epoch`, `failure_streak` and timestamps). Migration v79 removed lane-wide pacing/Retry-After/cooldown columns and the legacy provider-cooldown table. Retry/revalidation/recheck clocks live on the corresponding posting rows. Reusable retrieval knowledge has two explicit forms: **Adapters** are versioned code under `providers/` / first-party retrieval executors and are trusted by code review + tests; **Strategies** are runtime-learned recipes whose activation still requires governed Discovery proof. The existing provider registry (`providers/_registry.mjs`) is the canonical adapter loader/detector for source/provider code; do not create a competing job-provider registry. A source-scan provider is not automatically a single-job retrieval Adapter: only providers with a bounded posting-specific retrieval binding may bypass Discovery in Onboarding. Board-wide source adapters such as Oracle/Amazon remain valuable source collectors until a thin single-job binding exists. The generic adapter-family bootstrap remains in `config/adapter-manifest.json`, and learned Strategies may be exported as reviewable JSON with `npm run strategy:export -- --provider <lane>`; runtime never generates or rewrites source code automatically. A repeatedly successful learned Strategy may later be promoted manually into an Adapter.

The Onboarding observability screen composes one shared backend generation. Eligibility/readiness, pending counts, worker view, queue pages and lane catalog reuse the same snapshot inputs rather than performing per-lane reads. The supervised web service is a production Next.js build (`next build` in the image, `next start` in the container); interactive development still uses `npm run dev`. Onboarding refreshes every ~2 seconds through the single-flight screen-snapshot controller, so a slow request is skipped rather than overlapped.

## Onboarding observability contract

Metrics retention is tiered and configurable:

- detailed intervals: 30 days by default;
- global hourly rollups: 60 days;
- lane/provider hourly rollups: 90 days.

Retention work is due-based and never deletes postings, retries, claims or operational retry state. Coverage explicitly distinguishes `observed`, `gap`, `not_retained`, and `no_matching_rows`; unknown coverage is never converted to zero.

Queue-age timestamps are reported only from persisted canonical timestamps. The alert evaluator is `src/onboarding-alerts.ts`; it is the only alert calculator. Current alert keys include execution starvation, queue depth, low slot utilization, coverage gap and success-ratio availability state.

## Data ownership boundary

### Operational database

SCOPE's operational database is PostgreSQL 19 in Docker on the production host (staging and the development host have their own). Application processes select it through `SCOPE_DATABASE_URL`. The services reach it on the internal compose network.

`pgvector` is installed and enabled in the same PostgreSQL service by architectural decision (ADR-0092), but it is currently dormant capacity: no production table contains an embedding/vector column and no current SCOPE feature depends on semantic retrieval. Embedding/vector indexing remains separate future work.

The retired embedded-database cutover artifacts are no longer part of the SCOPE repository or runtime.

SCOPE has two kinds of state:

- **User-owned state**: personal/profile/work-product data such as `cv.md`, `config/profile.yml`, `modes/_profile.md`, `documents/*`, `reports/*`, and `output/*`. Automated maintenance must not silently overwrite user intent.
- **System-owned state**: runtime code, migrations, provider logic, templates, agent instructions and generated contracts. These may evolve with the application.
- **Operational persistence**: local PostgreSQL 19 is the canonical writable source for applications, postings and scheduler/runtime state. It runs in Docker on the production host, with persistent local storage outside the Git/NAS source tree. The `pgvector` extension is enabled as an approved future capability; current SCOPE runtime has no embedding/vector schema or semantic-retrieval dependency. Human-readable exports such as `data/applications.md` are derived views, not reverse-sync inputs.
- `documents/*` is intake input only; source files are gitignored and intake proposes profile changes rather than silently applying them. `data/intake-state.json` stores intake fingerprints.
- `data/offers/*` is user-owned offer-stage material; `modes/offer-prep.md` is the system-owned workflow that consumes it.
- `data/blacklist.md` is user-owned and opt-in.
- Mode definitions such as `modes/titles.md` are system-owned executable instructions.

When a concrete ownership rule is enforced by code/tests, that executable owner is authoritative; this section records the boundary rather than duplicating every file in the repository.

## Observability API contract

Story #235 (Task #236). Defines what this API exposes before any endpoint is written.

### In scope (MVP)

| Domain | Authoritative source |
|---|---|
| Scheduler configuration (Gmail intake, scan, rank, discovery) | `runtime_settings` table in PostgreSQL, read via `lib/runtime-settings-store.mjs` |
| Scheduler runtime signal | `logs/{scheduler}-scheduler-YYYY-MM-DD.jsonl` (canonical JSONL, written by `src/logger.ts`) — never parsed for content semantics |
| Source/discovery registry | `sources` table — `provider`, `registry_status` (proposed \| enabled \| unsupported \| disabled), `scan_status`, `last_scan_at`, `last_error`; `GET /sources` returns aggregated counts and the last `discovery_runs` row, `GET /sources/candidates?status=` a bounded read-only list with provenance (ATS Source Discovery, Story #196) |
| Aggregate rank-run signals | `scoring_runs` table — counts/timestamps grouped by `algo_version`/`profile_id`, never per-posting rows |
| API health/meta | Process uptime, version, current time — no external dependency |

### Explicitly out of scope

- `applications` / `status_events` (Story #103 domain — untouched)
- Individual score, classification, or per-posting `scoring_runs` rows
- Classifier controls (still no write endpoint for these — unrelated to `PATCH /schedulers/:name`, which was added later by Taiga #349 for scheduler configuration and is gated behind the origin-guard)
- Profile editing (`role_profiles`)
- Per-posting liveness (`job_liveness`, `liveness_events`) — **omitted from MVP**: there is a canonical current-state table (`job_liveness`), but no existing aggregate/rollup query for it anywhere in the codebase, so a first cut here would invent new semantics rather than read an existing authoritative one. Deferred, not implemented under guardrail "no liveness metrics unless already-canonical safe read exists."

### Scheduler desired state (Enabled/Disabled)

`PATCH /schedulers/:name` with `{ "enabled": true|false }` is the only write path for a scheduler's desired state. It persists to `scheduler_jobs.enabled` (database-canonical, survives restarts; ADR-0039) and `GET /schedulers` reads it back. Each scheduler re-reads it at the start of every tick: Disabled prevents new occurrences from being claimed on the next tick; an occurrence already claimed and executing is not interrupted. This is operational intent, not a process start/stop. Observed health (`occurrence`) is a separate dimension and is never merged into `enabled`.

### Gmail OAuth renewal (Taiga Story #43, ADR-0042)

There is ONE renewal flow. `POST /integrations/gmail/oauth/start` returns the Google authorization URL (redirect always `http://localhost`, the installed-client loopback; state and PKCE kept in memory, single use, 10 minute TTL, never returned). The user approves in Google; the browser lands on a `localhost` page that is not expected to load; the user pastes that full address into the renewal modal, which calls `POST /integrations/gmail/oauth/complete` with `{ address }`. The address is parsed server-side; the code is exchanged, the token is written ONLY to SecretStore (`gmail/token`) and verified with the intake's `authenticate()`. The answer is `{ ok, stored, verified, reason?, failureClass?, detail? }` and never contains a token or the code. Failures reuse the Gmail failure classes; `reason` covers only what is not an intake failure (`consent_denied`, `state_invalid`, `state_expired`, `missing_code`, `invalid_callback`, `no_refresh_token`, `client_not_configured`). The Google "Desktop app" client of the installation lives in SecretStore (`gmail/oauth-client`).

`GET /schedulers` and `GET /schedulers/:name` add `credential.updatedAt` to the `gmail-intake` entry only: when `gmail/token` was last written (metadata, never the value). An auth failure that renewal fixes and that started before it is superseded in Health/Dashboard until a later run says otherwise.

### No-data vs. error semantics

Every domain endpoint returns one of three shapes:

- **ok** — `{ status: "ok", data: {...} }`
- **no_data** — `{ status: "no_data", reason: string }` — the authoritative source is reachable but empty/unset (e.g. `runtime_settings` table has no rows for a key, DEFAULTS apply and are reported as such via `source: "default"|"configured"`)
- **error** — `{ status: "error", reason: string }` — the authoritative source could not be read (DB open failure, log file missing). Never silently substituted with a guess.

### Configured vs. observed

Scheduler responses distinguish **configuration** (`runtime_settings` — always available, deterministic) from **observed execution** (last log line timestamp — best-effort, `"unknown"` if the log file is absent rather than inferring "healthy"). No endpoint reports `"healthy"`; the vocabulary is `configured` / `last_seen_at` / `unknown`. Configuration and execution are two separate fields, never merged into one inferred status.

### Scheduler occurrence evidence

Every scheduler entry carries `occurrence: { evaluatedAt, latest, evidenceState }`, read from the canonical `scheduler_occurrences` table (never from a log — ADR-0033/ADR-0035). `evidenceState` is `ok` when a row exists and `no_evidence` otherwise. `latest` is the most recent row by `scheduledFor`:

| Field | Meaning |
|---|---|
| `scheduledFor`, `expectedBy`, `startedAt`, `finishedAt`, `durationMs`, `runId`, `logRef`, `updatedAt` | Lifecycle timestamps/identifiers of the run |
| `status` | `running`, `completed` or `failed` |
| `exitCode` | Child process exit code |
| `errorMessage` | Original cause text of a failure (e.g. Google's `invalid_grant: Token has been expired or revoked.`), or a generic text naming the exit code when the child reported none |
| `failureClass` | **Nullable.** Structured reason a run failed (Story #41, extended by Story #131 / ADR-0041), provider-neutral: `auth_invalid_grant`, `auth_missing_credentials`, `auth_malformed_credentials`, `auth_invalid_client`, `auth_other`, `network`, `network_dns`, `timeout`, `provider_rate_limited`, `provider_unavailable`, `provider_error`, `local_dependency`, `internal_error` or `unknown`. `null` for `running`/`completed` rows and for failed rows written before the class existed. `errorMessage` carries the operational cause (HTTP status, OAuth code, failing dependency). Consumers must diagnose from this field, never from `errorMessage` text or log lines. |

### Canonical postings (Taiga Story #188, Issue #185)

`GET /postings` and `GET /postings/summary` are the read path the web uses instead of the retired `data/pipeline.md`. Source: `postings` + `posting_sources` + `companies` + latest `posting_facts`, with the queue state (`postings.queue_state`) and the posting's own date (`postings.posted_at`) read from the posting itself (Story #254 retired `pipeline_entries`). Read-only; implemented in `src/lib/read/postings.ts`.

Item: `{ id, url, company, title, location, provider, firstSeenAt, postedAt, state }`. `state` is `pending`, `processed` or `expired`. `postedAt` is the posting's own date when its origin knew one, else the first-seen date.

Query: `state` (comma list), `q` (title/company substring), `company`, `provider`, `sort` (`recent` default, `company`, `title`), `limit` (1-1000, default 50), `offset`. An invalid parameter returns HTTP 400 `{ status: "error", reason }`. A filter that matches nothing is `ok` with `total: 0`; `no_data` means the postings table itself is empty; `error` means the store could not be read. Ranking/score is NOT exposed here (Story #195).

### Pipeline components (Taiga Story #198, Epic #186)

`GET /pipeline/components` is the operational view of the eight canonical components, in pipeline order: `email-intake`, `ats-source-scan`, `unified-intake-queue`, `opportunity-extraction`, `posting-enrichment`, `canonical-postings`, `opportunity-ranking`, `ats-source-discovery`. Read-only; implemented in `src/lib/read/pipeline-components.ts`, every fact from the tables the stages own (never a log).

Component: `{ id, name, kind, schedulerKey, enabled, canToggle, status, reason, lastActivityAt, metrics[{key,label,value}], problems[] }`. `kind` is `job` (a scheduled job: `schedulerKey` and `enabled` set, `canToggle: true`, changed through `PATCH /schedulers/:name`), `stage` (runs inside a collector run: Opportunity Extraction, Posting Enrichment) or `store` (Unified Intake Queue, Canonical Postings); stages and stores have `enabled: null` and `canToggle: false` - they have nothing to enable. `status` uses the web's five words: `ok`, `attention`, `error`, `unknown` (no evidence yet, never reported as ok), `idle` (disabled by configuration). `problems` lists the concrete errors, waits and blocks with counts. Metric keys are unique within a component.

`infrastructure` holds the `scheduler-heartbeat` item: whether the enabled jobs have recent run evidence. It is not a pipeline stage and never appears in `components`.

### System settings and time (server clock)

The Pipeline operational views (Story #495, Task #500) read `GET /retrieval-retry/summary` (`counters.{rate_limited, unverifiable, mismatch, expired, retryExhausted}`, `due`, `nextRetryAt`, and the configured `mismatchAction`) and `GET /retrieval-retry/items?view=…` (rows with `provider`, `attemptCount`, `lastAttemptAt`, `httpStatus`, `reason`, `nextRetryAt`, `retryExhausted`, `deletable`). Proven-expired postings always follow the governed certainty + grace + tombstone auto-delete lifecycle; there is no independent destructive expiry action setting. The counters and rows come from the same PostgreSQL truth. `POST /retrieval-retry/retry-now` `{ postingIds }` makes only those postings immediately due; no provider-wide pacing/cooldown state exists. `POST /retrieval-retry/delete` `{ postingIds, confirmCount }` requires `confirmCount` to equal the number of ids (400 otherwise), refuses per id any posting with an application or identity conflict and any posting not in the retrieval queue, and answers `{ deleted, refused }`. There is no `verified` view: a verified retrieval leaves the queue.

`GET /retrieval-retry/settings` returns `{ settings }`: the posting-owned retry/maintenance policy parsed from `runtime_settings` (`backoffMinutes`, `maxIntervalMinutes`, `maxAttempts`, `horizonHours`, `batchSize`, executor timeouts, cleanup actions, retry fairness/budget controls and recheck/revalidation controls). `PATCH /retrieval-retry/settings` takes any subset of those fields; the merged policy is validated with the same parser the worker uses (400 names the offending key, 423 while the maintenance fence is up). Retrieval retry is not a standalone scheduler: the onboarding pool owns Execution, Discovery, Delayed Retry and Heavy Retrieval under one dynamic worker pool. Delayed Retry alone has a learned `provider_retry_capacity` controller; its time remains posting-owned in `next_retry_at`.

`GET /system/settings` returns `{ logging, onboardingObservability }`. `PATCH /system/settings` accepts `{ onboardingObservability }` only (400 otherwise or for an invalid block, 423 while the maintenance fence is up). SCOPE has NO timezone setting (Task #879): the server/container operating-system clock is the only authority. Server code uses `src/system-time.ts` (pure, process-local zone), schedulers and the daily backup read wall-clock times in that zone, log day files and stamps follow it, and the web app renders operational timestamps in the zone the server provides in the rendered page (never the browser's). `GET /schedulers` carries `asOf`, a server-generated ISO instant that the Dashboard shows as "Last updated".

### Database maintenance (backup)

`GET /maintenance` returns the fence (`active`, `stale`) and the current or last operation: `kind`, `origin`, `phase` (`blocking-new-work`, `waiting-for-workers`, `creating-backup`, `verifying`, `resuming`, `completed`, `failed`), per-worker state, `progress` (only with a real denominator, such as tables verified), `error` and `warnings`. It is read from files under the backup directory's `.state/`, never from the operational PostgreSQL connection, so it stays truthful while the database is busy or being replaced. `GET /maintenance/backups` is the catalog: an entry is `valid` only when its manifest exists and the artifact matches it. `POST /maintenance/backups` starts a manual backup and answers 202 at once (409 when another operation holds the fence). While the fence is up, `PATCH /schedulers/:name` answers 423. Implemented in `src/maintenance/`; the SQL is in `src/maintenance-store.ts`.

`GET /maintenance` also carries `schedule`: `autoEnabled`, `dailyTime`, `retentionDays`, `nextRunAt` (null when automatic backup is off) and today's record (`status`, `attempts`, `backupName`, `error`). `PATCH /maintenance/settings` changes the backup settings (auto, daily time, retention) (400 for an invalid value, 423 while the fence is up). The daily backup runs inside this API process, once per local day on the server clock (default 01:00), catches up once after downtime, and its day record lives in `.state/schedule.json` beside the backups so a restore cannot repeat or skip a day. Retention (default 7 days) applies to manual and scheduled backups alike, only after a new verified backup is published, and never removes protected backups, the newest valid backup, damaged or unknown files.

`POST /maintenance/restore` replaces the whole database with a backup; every change made after that backup is lost. It needs `name`, `confirmName` (the same value, typed) and `acknowledgeDataLoss: true` (400 otherwise); an unknown, damaged or newer-schema backup is refused with 422 before anything is touched. It answers 202 and reports its stages in `GET /maintenance` (`kind: "restore"`, phases `blocking-new-work`, `waiting-for-workers`, `stopping-workers`, `creating-backup` for the protected rescue backup, `verifying`, `replacing-database`, `resuming`, `completed` or `failed`, plus `rescueBackup`). Job processes that do not finish in a grace period are ended; any other process holding the database blocks the restore. The scheduler enabled flags from just before the restore are put back on the restored database. While a restore runs, every route except `/maintenance*` and `/health` answers 503. A failure before the commit puts the original database back. `POST /maintenance/recover` settles a restore whose process died (rolls back or removes the leftover) and lifts the fence.

### Screen snapshots (Taiga Story #880 / Task #881)

DB truth -> backend screen read model -> ONE coherent snapshot per active screen -> the web renders and keeps only local interaction (open/close, selection, filters).

- `GET /screens/:screen` (`shell`, `dashboard`, `health`, `onboarding`, `observability`, `pipeline`, `config`) answers `{ status: "ok", data: { screen, generatedAt, startedAt, durationMs, threshold, view } }`. `generatedAt` is the server clock with its real offset (ADR-0084); `view` is the whole screen model, composed at one generation boundary from the canonical readers (the same functions the read routes call, never an HTTP self-call). Health issues, monitored systems, overview counts, next action and the Today counters are derived HERE, not in the web.
- A screen's request-driven view state (list filter/sort/row count, selected retrieval view, catalog query) travels in `?p=<json>`; an invalid value is a 400.
- If any reader fails the whole snapshot fails (`500 { status: "error" }`): there is no mixed success. A legitimate `no_data` stays a state of its section.
- Refresh: the site's ONE clock (`web/src/lib/live-refresh.ts`; default site cadence 15 s, Onboarding 2 s) is the only periodic owner; only the active screen's provider subscribes; ticks are single-flight (a tick during a running request is skipped, never queued); a failed refresh keeps the last valid snapshot. User actions re-read the snapshot immediately without installing a timer.
- Freshness is presentation only: "Updated Ns ago" counted on the browser's monotonic timer since the last VALID snapshot; fresh through one cadence, delayed after one, stale after two. The browser wall clock and timezone are never operational evidence.
- Telemetry: every build writes one `screen.snapshot` line through the API logger (`logs/observability-api-*.jsonl`) with `screen`, `outcome`, `durationMs`, `startedAt`, `threshold`, `cadenceMs`. Above one cadence the line is INFO (degraded); above two cadences it is WARN; a failed build is ERROR. No separate monitoring subsystem.
- Pipeline is a snapshot screen like the others: its inbox, inbox state and tracker rows travel in the `pipeline` snapshot (same read models as `/postings`, `/ranking`, `/applications`). The page seeds the provider with ONE server-side `/screens/pipeline` read for the first frame, so there is a single data generation from first paint on.
- Ownership of the rules: health issues, monitored systems, scheduler status, next action and schedule/time formatting are owned by `src/lib/operational/`. `web/src/lib/<same name>.ts` is a generated, byte-checked mirror (`node scripts/sync-operational-mirror.ts`); `src/` never imports `web/src` for rules (guard: `tests/web/ui-architecture/operational-owner.test.ts`).
- Not snapshot screens (still refreshed by the root AutoRefresh): Today, Explore, Apply, CV and the other product pages.

## MCP exposure matrix

The SCOPE MCP (`src/scope-mcp/`, port 4311) lets an agent use SCOPE. It is an adapter over the HTTP API on
port 4310: one tool sends one request (`scope_status` sends two) and returns the API's answer. It has no database
handle, no file access and no business rule, so an action behaves the same from the web and from an agent.

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as SCOPE MCP
  participant E as route-exposure.ts
  participant P as SCOPE API
  A->>M: tools/call with bearer token
  M->>M: check token and arguments
  M->>E: is METHOD /path exposed?
  E-->>M: yes (anything not listed is denied)
  M->>P: one HTTP request
  P-->>M: ok, no_data or error with a reason
  M-->>A: the same answer, paged when it is long
```

| File | Owns |
|---|---|
| `route-exposure.ts` | For every API route, the tool that reaches it or the reason it is excluded. This is the matrix. |
| `api-client.ts` | The HTTP call; refuses every route that is not exposed |
| `tools.ts` | Read-only tools |
| `commands.ts` | Tools that change SCOPE, with their destructive and idempotent hints |
| `server.ts` | HTTP transport, bearer token, instructions sent to the agent |

**Adding an API route:** add its line to `route-exposure.ts` and, if exposed, its tool. `tests/scope-mcp-parity.test.ts`
compares the file with the routes Fastify registered and with the tools the server lists, and fails on any difference.

**Destructive tools** carry `destructiveHint`, so a client can ask the person first. `scope_delete_postings` also needs
the number of postings to delete, and `scope_delete_lane` an explicit `confirm`. Hints do not protect anything by themselves:
the API still validates and refuses.

**Long answers:** where the API pages, the tool passes `limit` and the cursor or offset through. Where the API returns a
whole list, the MCP cuts it and adds `page` with `total` and `nextOffset`.

**Not reachable by agents:** database restore and recovery, and Gmail consent, for the reasons in
`route-exposure.ts`. Functions that exist only in the web app (`web/src/app/api/*`: changing an application's status,
follow-ups, CV, profile, form filling) have no route in the SCOPE API, so the MCP cannot offer them.

### Connecting ChatGPT

ChatGPT reaches the MCP through OpenAI's Secure MCP Tunnel. `tunnel-client` opens an outbound connection, so no port is
exposed; it adds the MCP bearer token to each request. The MCP has no mode without a token.

On the development host everything is in place but switched off: the profile `~/.config/tunnel-client/scope-mcp.yaml`, its API key
(`scope-mcp.env`), the MCP token (`scope-mcp.auth`) and the unit `tunnel-scope-mcp.service`. To switch it on:

1. Confirm that no other host runs a tunnel client with the same tunnel id. Production runs one from
   `deploy/prod/compose.tunnel.yaml`; two clients on one tunnel would split ChatGPT's requests between two databases.
2. `systemctl --user restart scope-observability-api scope-mcp`
3. `tunnel-client doctor --profile scope-mcp --explain`
4. `systemctl --user enable --now tunnel-scope-mcp`
5. `curl http://127.0.0.1:8081/readyz`
6. In ChatGPT, Settings > Connectors: create the connector for this tunnel, or refresh it so it lists the current tools.

To switch it off: `systemctl --user disable --now tunnel-scope-mcp`.

## Web design system

Canonical owner of semantic tokens and form-control rules (Task #883, Story #882). Source code comments cite this file; keep it truthful.

### Ownership boundary

| Layer | File | Owns |
|---|---|---|
| Tailwind mapping | `src/app/globals.css` | `@theme` utilities for the tokens, brand fill values, base typography and motion |
| Tokens | `src/styles/tokens.css` | The only value of every color: ground, panels, text, brand, status, the `--dash-*` names, `--control-*` and `--action-*` |
| Component primitives | `src/components/scope-ui/*`, `src/components/ui/*` | Consume tokens only. `ui/control.tsx` is the one source of Select / Input / Textarea |
| Shared shapes | `ui/badge.tsx`, `ui/button.tsx`, `ui/segmented.tsx`, `ui/dialog-shell.tsx`, `scope-ui/card.tsx`, `scope-ui/data-table.tsx`, `scope-ui/page-header.tsx` | The one pill, button, option group, dialog, panel, table (sort arrow, density, scroll, empty and loading rows) and page title, each with typed variants. `tests/web/ui-architecture/shared-shapes.test.ts` fails when a screen draws its own |
| Status presentation | `src/lib/status-canon.ts` + `scope-ui/StatusBadge` | The only operational status vocabulary (healthy / attention / error / unknown / unreachable) |
| Pages | `src/app/*`, feature components | Compose primitives and token utilities. They never invent semantic colors |

A semantic variable is defined once. Redefinition outside the owner files is rejected by `tests/web/ui-architecture/design-system.test.ts`.

### Semantic token vocabulary

- Surfaces/text: `--bg`, `--surface`, `--surface-hover`, `--border`, `--fg`, `--muted`, `--faint`.
- State (Tailwind utilities `text-dash-*`, `bg-dash-*-bg`, `border-dash-*`): `ok` = healthy, `warn` = attention, `error` = critical/failed, `info` = unknown/informational, `neutral` = idle/no data, `primary` = the primary action/brand accent.
- Solid fills: `bg-action-primary`, `bg-action-danger` (+ `-hover`), text `text-action-fg`.
- Controls: `--control-bg`, `--control-fg`, `--control-border`, `--control-border-hover`, `--control-focus`, `--control-accent`, `--control-placeholder`, `--control-popup-bg` (opaque), `--control-popup-selected-bg`, `--control-disabled-opacity`, `--control-error`.

Changing one token recolors every consumer; no page edit is needed.

### One dark interface

SCOPE has a single interface, dark, with no switch. `tokens.css` holds one value per token under `:root` with `color-scheme: dark`; there is no theme class, no `dark:` variant and no stored preference, and the guard test rejects them. Exported documents (the CV) are paper: they keep their own white stylesheet and do not read these tokens.

Panels are opaque and carry no tint, so the circuit art never runs behind text and a color inside a panel always means something.

### Form controls

Use `Select`, `Input`, `Textarea` from `@/components/ui/control`. The global base layer (`tokens.css`, `@layer base`) additionally governs raw native controls: `select option` gets an opaque background and foreground (the browser draws the popup, so a transparent select leaves unreadable options), plus hover, `:focus-visible`, `:disabled`, `[aria-invalid]`, `accent-color` for checkbox/radio and placeholder color. Never style a control with `bg-transparent` or a palette color.

### State semantics

Healthy (`ok`), Attention (`warn`), Critical (`error`), Unknown (`info`/blue) and no-data (`neutral`) are distinct, equally vivid states shared by Dashboard, Health, Observability, Onboarding and Config, so one condition never renders as two colors. Tokens are in "Semantic token vocabulary"; never repurpose them (crimson is the action color; orange and amber only mean warning).

### Logo only

The sidebar SCOPE identity (when the shared chrome topbar is not mounted) is the icon+wordmark lockup only: no tagline and no caption below it. The shared chrome topbar owns the prominent wordmark.

### Settings save themselves

No screen has a save button. Every setting uses `useAutosave` (`lib/use-autosave.ts`): it saves 500 ms after the last change and reports in a toast (`components/ui/toaster.tsx`). Config holds only what concerns the whole program; a setting of one screen lives on that screen, inside `ScreenSettings` (`components/ui/settings.tsx`). Workers, their schedules and Stop all / Start all live only in the Workers card of Observability.

### Hero and glow

The Hero uses a near-black base with a faint crimson atmosphere in one corner, never a full red wash ("Bad: large muddy red wash"). Glow intensity is brand art owned by `scope-ui/hero.tsx` and `tokens.css` (`.glow-crimson`).

### Status

Operational status goes through `lib/status-canon.ts` (`presentationFor`) and `<StatusBadge>`. `ui/Badge` tones map onto the same `dash-*` tokens. No second status-color mapping.

### Allowed exceptions

Only these may keep literal colors, and each is listed in the guard test allowlist:

1. Brand art and chrome: `scope-ui/hero.tsx`, shell accent (`--chrome-*`).
2. Non-semantic data-visualization series and SVG fills (`observability/onboarding/trend-chart.tsx`, hero glow canvas colors).
3. Fallback literals inside `var(--token, #fallback)` in `scope-ui` (mirror the token).
4. Third-party/plugin hooks (`prose-invert`) and the `theme-color` meta value.

Literal hex/rgb/rgba/hsl colors in production code are rejected by the guard except for files in its allowlist (decorative embedded CSS animations `co-*`, avatar hue hashing, SVG chart series, shell/layout meta colors, brand art). Raw `input`/`textarea` inherit the governed background from the base layer; a borderless embedded field opts out with `data-control="bare"`.

Adding an exception means adding it to the allowlist in the guard test with a reason, and listing it here.

## Provider architecture and contract

Job-source provider modules for the zero-token portal scanner (`scan.ts`).

### Purpose

Each non-helper `*.mjs` file in this directory maps one public, no-auth job
source (ATS API, RSS/XML feed, or server-rendered HTML page) to the scanner's
normalized `Job` shape. Providers are zero-token by design: they hit public
endpoints directly, with no LLM calls and no login. The user-facing catalog of
supported sources lives in
[docs/ARCHITECTURE.md#supported-job-boards](../docs/ARCHITECTURE.md#supported-job-boards).

### Module contract

The authoritative contract is the JSDoc type catalog in
[`_types.js`](_types.js). Every provider is the **default export** of its
file:

```js
/** @typedef {import('./_types.js').Provider} Provider */

/** @type {Provider} */
export default {
  id: 'myboard',                 // unique across all loaded providers
  detect(entry) { ... },         // optional: claim a portals.yml entry
  async fetch(entry, ctx) { ... } // required: return Job[]
};
```

- `id` (required) — unique string; on a duplicate the first loaded provider
  wins and the later file is skipped with a warning (`_registry.mjs`).
- `detect(entry)` (optional) — return `{ url }` to claim a `portals.yml`
  entry, or `null`. Two styles exist: URL-pattern matching on
  `entry.careers_url` (e.g. `greenhouse.mjs`, `lever.mjs`) and explicit-only
  (`return entry?.provider === 'myboard' ? { url: FEED_URL } : null`) for
  board-wide feeds.
- `fetch(entry, ctx)` (required) — resolve the source and return an array of
  `Job` objects.

#### Job shape (see `_types.js` for the full typedef)

- `title` — required, non-empty after trim.
- `url` — required, absolute; used as the dedup key.
- `company`, `location` — strings, may be empty.
- `description` — optional; populate ONLY when the list payload carries it
  for free (no extra per-job request — the scanner is zero-token).
- `postedAt` — optional epoch ms; omit when the source has no usable date.

#### Context (`ctx`)

`fetch` receives an HTTP context built by [`_http.mjs`](_http.mjs):
`fetchText(url, opts?)` and `fetchJson(url, opts?)` with a 10s default
timeout and a `scope` user agent; non-2xx responses throw an `Error`
carrying `.status`, `.body`, and `.retryAfter`. Paginating providers should
honor the optional `ctx.maxPages` hint (the portal health probe passes 1) and
use the optional `ctx.sleep(ms)` pacing hook when present.

### Loading and routing

There is no index file — discovery is filesystem-convention-based
(`_registry.mjs`):

1. Every `providers/*.mjs` file NOT starting with `_` is dynamically
   imported, in alphabetical order (so `detect()` priority is deterministic).
2. For each `portals.yml` entry, routing precedence is: explicit
   `provider: <id>` field first (bypasses detect), then the configured
   `local-parser`, then each provider's `detect()` in load order — first
   non-null hit wins.

Underscore-prefixed files are shared helpers, never loaded as providers:
`_types.js` (contract typedefs), `_registry.mjs` (loader/router),
`_http.mjs` (HTTP transport), `_html-entities.mjs`, `_trust-validator.mjs`.

### Security conventions

Every provider validates the target host against an allowlist before
fetching and passes `redirect: 'error'` so a server-side redirect cannot be
used for SSRF (see `assertGreenhouseUrl` in `greenhouse.mjs` for the
pattern). A shared regression test enforces this across providers:
`tests/providers/ats-ssrf-hardening.test.mjs`.

### Adding a provider

1. Create `providers/<name>.mjs` with the default export above. Mirror a
   provider of the same type: `greenhouse.mjs` (per-tenant JSON API),
   `larajobs.mjs` (RSS parsed in-process), or `radancy.mjs` (server-rendered
   HTML). RSS/HTML providers should export their pure parser function for
   direct unit testing.
2. Add `tests/providers/<name>.test.mjs` — it is auto-discovered
   (`tests/**/*.test.mjs`), no registration needed. Follow the existing
   pattern: dynamic-import the provider, assert `id`, exercise `detect()`
   positive/negative cases, and call `fetch` with a mock `ctx` whose
   `fetchJson`/`fetchText` return fixtures. Run it with
   `node tests/run-suites.ts --only providers/<name>`.
3. Add a row to
   [docs/ARCHITECTURE.md#supported-job-boards](../docs/ARCHITECTURE.md#supported-job-boards) in the
   same PR.

Providers must be zero-auth against public endpoints.

## Template architecture and contracts

System-layer template files used by SCOPE scripts and modes. Put user customizations in the user-layer files instead (see docs/ARCHITECTURE.md).

### Files

| File | Used By | Purpose |
|------|---------|---------|
| `cv-template.html` | `generate-pdf.ts` | HTML/CSS template for ATS-optimized CV PDFs |
| `cv-template.{compact,executive,jake,leadership,modern}.html` | `generate-pdf.ts`, `build-cv-html.mjs` (via `cv-templates.mjs`) | Named CV variants selectable per CV or as a `cv.template` default. Same placeholder tokens and ATS rules as `cv-template.html`. See detailed section below. |
| `resume-template.html` | `generate-pdf.ts` (via `--template`) | Resume-branded variant of `cv-template.html`. Same layout and placeholder tokens; differs in: `<title>` reads "Resume" instead of "CV", omits Certifications section (but keeps Awards & Honors), targets 1–2 page US/industry format. See detailed section below. |
| `cv-template.tex` | `generate-latex.mjs` | LaTeX/Overleaf template for ATS-optimized CV PDFs |
| `portals.example.yml` | Onboarding | Example portal scanner configuration (copy to `portals.yml` to activate) |
| `states.yml` | `verify-pipeline.mjs`, `merge-tracker.mjs`, `tracker.ts` | Canonical application states and their aliases |
| `restrictive-covenants.yml` | `modes/offer-prep.md` (statutory-context notes) | Jurisdiction-keyed table of restrictive-covenant statutory rules, per covenant type (v1: non-compete only — seeds US-CA B&P §16600/§16600.5 and Ontario ESA s.67.2). Status spectrum: `prohibited` / `allowed_with_mandatory_compensation` / `allowed_with_limits` / `common_law_reasonableness`. Prompt-level data reference — no script reads it; local lookup, never online research. Feeds statutory-context notes and targeted lawyer questions; never a verdict about the candidate's clause. Contribution rule: no entry without a citable legal source, an effective date, and an `as_of` verification date; covenant types are never conflated. |
| `protected-grounds.yml` | `modes/interview-redflag.md` (Step 2c — protected-grounds question detection) | Jurisdiction-keyed table of protected grounds / do-not-ask topics in hiring (seeds: CA-ON — Ontario Human Rights Code s.5(1), 16 grounds; JP — MHLW 公正な採用選考 fair-hiring 14-item do-not-ask list, bilingual Japanese terms + English glosses). Prompt-level data reference — no script reads it; local lookup over local transcripts, nothing leaves the machine. Feeds topic-match observations weighed by the mode's existing evidence tiers; per-ground `legitimate_contexts` (BFOR, accommodation, post-offer) prevent false flags. Never a legal verdict — "touches {ground}, protected under {legal basis}", never "this was illegal". Contribution rule: no entry without a citable legal source (regulator/ministry guidance preferred) and an `as_of` verification date. |
| `agency-licensing.yml` | `modes/oferta.md` (Block G signal 10) | Jurisdiction-keyed table of agency/recruiter licensing regimes with official public registry lookups (e.g. Ontario THA/recruiter licensing mandatory since 2024-07-01, ministry status checker on ontario.ca). Prompt-level data reference — no script reads it, nothing ever fetches or scrapes a registry URL. Contribution rule: no entry without a regulator-grade source, an effective date, an `as_of` verification date, and an official government registry URL (never a third-party mirror). |
| `immigration-status-requirements.yml` | `modes/oferta.md` (Block G immigration-status signal), `modes/apply.md` (Step 5d) | Jurisdiction-keyed table of immigration-status requirements employers may not demand (e.g. "US citizens only" under 8 U.S.C. §1324b, the *Haseeb* permanence proxy under Ontario's Human Rights Code). Every row carries a mandatory `lawful_screening_contrast` — authorization/sponsorship questions are lawful and never flagged. Prompt-level data reference, agent-judged matching — no script reads it. Contribution rule: no entry without a citable legal source, `as_of` date, and non-empty `lawful_screening_contrast`. |
| `jurisdiction-ai-screening-disclosure.yml` | `modes/oferta.md` (Block G signal 15) | Jurisdiction-keyed table of AI-hiring-screening disclosure obligations (e.g. NYC Local Law 144 AEDT bias-audit + candidate-notice, keyed `US-NY-NYC` and split into `job_location_condition` / `candidate_residency_condition` since the two duties trigger on different facts; Illinois AI Video Interview Act pre-interview consent; EU AI Act Article 26 high-risk-recruitment-AI notice, effective 2027-12-02 per a provisional May 2026 Digital Omnibus deferral from the original 2026-08-02 date — see the row's `enforcement_notes` for the pending-adoption caveat). Presence-based half (posting names AI/automated screening) can fire standalone; absence half is corroborating-only per the umbrella's evidence-strength rule — a posting's silence is never proof no disclosure happens later in the process (e.g. Illinois' law attaches to the interview step, not the ad). Prompt-level data reference, agent-judged matching — no script reads it. Contribution rule: no entry without a regulator-grade source, an effective date, an `as_of` verification date, and an official government/regulator `official_source.url`. |

| `jurisdiction-prohibited-content.yml` | `modes/oferta.md` (Block G signal 10), `modes/apply.md` (Step 5c) | Jurisdiction-keyed table of content employers are legally prohibited from requiring/asking for (e.g. "Canadian experience" in Ontario postings, salary-history questions in California). Prompt-level data reference, agent-judged matching — no script reads it. Contribution rule: no entry without a citable legal source and effective date. |

#### cv-template.html

The HTML template rendered by Playwright into PDF. Uses placeholder tokens (`{{NAME}}`, `{{SUMMARY_TEXT}}`, `{{EXPERIENCE}}`, etc.) that the PDF pipeline fills at generation time.

**Design:** Space Grotesk headings + DM Sans body, single-column ATS-safe layout, self-hosted fonts from `fonts/`.

**Customization:** Edit this file to change colors, spacing, or section order. The placeholder tokens are documented in `batch/batch-prompt.md` under "Template placeholders."

**Optional sections:** Core Competencies, Work Experience, Projects, Education, Certifications, Awards & Honors, and Skills are dropped in full — section header included — when the payload carries no entries for them (see `src/cv/sections.mjs`). Their markers (`<!-- WORK EXPERIENCE -->`, `<!-- PROJECTS -->`, `<!-- AWARDS -->`, …) are what the strip matches on, so renaming or removing a marker disables the strip for that section. Note that Work Experience being *strippable* does not make `{{EXPERIENCE}}` optional in a custom template — `cv-templates.mjs` still requires the placeholder; it is the payload's `experience` array that may be empty.

**The `<!-- END -->` sentinel (custom templates, read this):** Skills is the last section in the shipped templates, so it has no following section marker for the strip to stop at. A template that renders a Skills section must therefore place a literal `<!-- END -->` comment immediately after it (`%%%%  END  %%%%` in the LaTeX template) — that sentinel is what bounds the strip.

Getting this wrong is safe, by design. If the sentinel is missing, the empty-Skills strip simply does not run: the template is left byte-for-byte untouched and the Skills section renders as a bare header. That is a cosmetic bug, deliberately chosen over the alternative — without the sentinel *and* without this fail-safe, the strip would run to end-of-file and delete the closing `</div></body></html>` (`\end{document}`), producing a truncated document. Custom templates are validated only for `{{NAME}}`, `{{EXPERIENCE}}`, and `{{EDUCATION}}` (see `cv-templates.mjs`); the sentinel is not required, precisely because its absence degrades gracefully.

#### Named CV templates

Five alternatives to the base design, discovered by filename (`cv-template.<name>.html`) and resolved by `cv-templates.mjs`:

| Name | Design | Suits |
|------|--------|-------|
| `modern` | Oversized name, accent-bar section headings, tinted summary panel, accent-coloured role titles | Product and tech roles |
| `compact` | Tight leading, small type, left-rail label column so headings cost vertical space once | Fitting a two-page history onto one page |
| `executive` | Serif, centred header, ruled small-caps headings, no colour fills | Banks, funds, traditional enterprises |
| `leadership` | Executive hybrid: short leadership summary, competencies block ahead of the chronology | Senior and leadership applications |
| `jake` | HTML port of the widely used "Jake's Resume" LaTeX layout: two-row job headers, full-width ruled headings | Engineering roles expecting the familiar format |

Pick one for a single CV, or set a default in `config/profile.yml`:

```yaml
cv:
  template: modern
```

```bash
node src/cv/templates.mjs list cv            # names + display names
node src/cv/templates.mjs resolve cv modern  # absolute path to fill
```

**These are not "just CSS".** Each carries the same contract as the base template, and `tests/cv-named-templates.test.mjs` enforces it: the `{{NAME}}`/`{{EXPERIENCE}}`/`{{EDUCATION}}` placeholders, every optional-section marker plus the `<!-- END -->` sentinel described above, a static system font stack (no bundled woff2), and ligatures disabled. Copy an existing variant when adding a sixth — a template that only looks right will drop a candidate's awards or leave a bare Skills heading.

**Single column, always.** All colour in these variants is decoration over a strictly top-to-bottom text flow, so PDF extraction order is unaffected. Multi-column page layouts are the classic ATS parse failure and none of these use one.

#### resume-template.html

Resume-branded variant of `cv-template.html` for US/industry job applications. Key differences from the CV template:

- **Title** reads "Resume" instead of "CV"
- **No Certifications section** — resumes focus on recent, relevant experience
- **Designed for 1–2 pages** — omits academic-style sections
- **Awards & Honors is kept** — unlike Certifications. A contest medal or dean's list is a competitive signal rather than academic filler, and it is the strongest line an early-career candidate has when the experience section is thin. It costs nothing when unused: no entries means no section.

Otherwise uses the same placeholder tokens (`{{NAME}}`, `{{SUMMARY_TEXT}}`, etc.) and is fully compatible with the existing PDF pipeline.

**Keep in sync:** When updating `cv-template.html`, apply matching changes to `resume-template.html` (preserving the differences noted above).

#### cv-template.tex

LaTeX template for Overleaf-compatible CV generation. Based on the [sb2nov/resume](https://github.com/sb2nov/resume) format. Uses placeholder tokens (`{{NAME}}`, `{{EXPERIENCE}}`, `{{PROJECTS}}`, etc.) that the LaTeX pipeline fills at generation time.

**Design:** Single-column ATS-safe layout using standard CTAN packages (`fontawesome5`, `enumitem`, `hyperref`, `titlesec`). No custom fonts or external dependencies — uploads directly to Overleaf.

**Usage:**
```bash
# Validate and compile .tex → .pdf (requires pdflatex on PATH)
node src/cli/cv/generate-latex.mjs output/cv-name-company-date.tex

# Or specify a custom output path
node src/cli/cv/generate-latex.mjs output/cv-name-company-date.tex output/custom-name.pdf
```

**Prerequisites:** `pdflatex` via [MiKTeX](https://miktex.org/) (Windows) or TeX Live (Linux/macOS). First compilation may auto-install missing LaTeX packages. Alternatively, upload the `.tex` file directly to [Overleaf](https://www.overleaf.com) — no local install needed.

**Customization:** Edit this file to change margins, section order, or formatting commands. The placeholder tokens are documented in `modes/latex.md` under "Template Placeholders."

#### portals.example.yml

Pre-configured portal scanner with 45+ tracked companies and search queries. Contains title filters, company career page URLs, Greenhouse API endpoints, and WebSearch queries.

**To activate:** Copy to project root as `portals.yml` and customize `title_filter.positive` keywords for your target roles. Add or remove companies as needed.

#### states.yml

Defines the 9 canonical application states (`Evaluated`, `Applied`, `Responded`, `Interview`, `Offer`, `Hired`, `Rejected`, `Discarded`, `SKIP`) with aliases for common variants. All pipeline scripts validate statuses against this file.

**Do not rename states** -- the dashboard and all scripts depend on these exact IDs. You can add aliases if you encounter new variants that should map to an existing state.

## Evaluation architecture

> **Status: v1.** The *mechanism* (`eval-golden.ts`) is design-invariant and runs
> today. Reference labels are now frozen (10 synthetic cases — see **Labeling
> methodology** below); the gate threshold and per-model cost remain tunable
> constants, and wiring into CI is still deferred (see **Open design questions**).

### What this is

A small labeled golden-set plus a harness that measures how well a *candidate*
cheap model agrees with reference labels, so "is model X good enough to route to?"
becomes a number instead of a hunch. It reuses the `---SCORE_SUMMARY---` contract
that every `*-eval.mjs` already emits (`SCORE` + `ARCHETYPE`), so there is no new
scoring surface.

### Labeling methodology (v1)

The metric is **agreement-with-reference, not absolute correctness.** For #1354's
purpose — *which cheap model can hold which task* — distance-to-reference is exactly
the right measure: if a candidate model reproduces the reference verdict, it is safe
to route that task to it.

**v1 labels are the frozen verdict of a reference (Claude-tier / premium) evaluation**
applied to each synthetic JD under the repo's own rubric (`modes/_shared.md` §
Scoring System + § Archetype Detection):

- **`archetype`** is the gate. It is a property of the JD alone (the 6-archetype
  keyword taxonomy in `_shared.md`), so it is profile-independent and reproducible.
- **`score`** (1–5) is the reference model's fit verdict. It is profile-relative by
  construction, but because both reference and candidate are scored under the *same*
  conditions, distance-to-reference stays meaningful regardless of whose profile
  drives it. It is a secondary, tolerance-banded signal — it does **not** gate.

The 10 cases cover all 6 archetypes and deliberately favor **edge archetypes over
easy wins**: four are hybrids/ambiguous (`platform-agentic-hybrid`,
`pm-architect-ambiguous`, `forward-deployed-vs-architect`, `transformation-vs-pm`)
where a cheaper model is most likely to diverge, and scores span 3.2–4.3 so the
tolerance band has real range to catch drift on red-flag postings.

**Future upgrade path:** hand-curated labels. Freezing the reference verdict is the
cheap, reproducible v1; a later pass can replace or reconcile individual labels with
human-graded ground truth (flip `provenance` to `hand-curated`) without changing the
harness.

### Layout

```
evals/
  golden/      labeled cases — one JSON per case (synthetic JDs, no user data)
  fixtures/    recorded candidate outputs for $0 deterministic replay in CI
  README.md    this file
eval-golden.ts  the harness (root level, sibling to openai-eval.ts)
```

#### Golden case format (`evals/golden/*.json`)

```json
{
  "id": "ai-platform-llmops",
  "synthetic": true,
  "jd": "<full synthetic job description text>",
  "label": { "archetype": "AI Platform / LLMOps", "score": 4.2, "provenance": "reference-frozen-v1" }
}
```

`provenance` records how the label was set (`reference-frozen-v1` today; future
hand-curated labels flip it). Edge cases may also carry an `edge_note` explaining
why the reference resolved an ambiguous JD the way it did. Both are advisory — the
harness only requires `archetype` (string) and `score` (number). All JDs are
**synthetic** so the set stays clear of the `no-user-data` guard.

#### Fixture format (`evals/fixtures/<case-id>__<model>.txt`)

A recorded candidate-model output containing a `---SCORE_SUMMARY---` block. Only
that block is parsed; surrounding prose is illustrative and trimmed. Slash-form
provider ids (`deepseek/deepseek-chat`) are flattened to a path-safe token for the
filename (`<case>__deepseek-deepseek-chat.txt`), so a fixture never lands in a
phantom subdirectory.

### Running

```bash
npm run eval:golden -- --replay --model cheap-stub   # offline, deterministic, $0
npm run eval:golden -- --live   --model gpt-4o-mini  # real call via openai-eval.ts (needs key + cv.md)
```

Replay is the CI-friendly path: no API keys, no `cv.md`, fully deterministic.
The harness reports per-case archetype/score agreement, mean |Δscore|, median
latency (live only), and a placeholder $/run, then exits `0/1` on the archetype
agreement gate.

### Open design questions (TODO #1354)

Resolved in v1:

- **Reference labels** — frozen reference (Claude-tier) verdict; see **Labeling
  methodology** above. Hand-curation is the documented future upgrade path.
- **Set size / spread** — grown from 2 to 10 cases across all 6 archetypes, favoring
  edge/hybrid archetypes, scores spanning 3.2–4.3.

Still tunable (named constants, safe defaults today):

| Question | Where it lives | v1 default |
|----------|----------------|------------|
| `SCORE` agreement: tolerance band width | `SCORE_TOLERANCE` in `eval-golden.ts` | ±0.5 (band, per distance-to-reference) |
| CI gate threshold for archetype agreement | `MIN_ARCHETYPE_AGREEMENT` in `eval-golden.ts` | 0.8 |
| Per-model $/run rates | `COST_PER_RUN_USD` in `eval-golden.ts` | empty — needs real provider rates |

Wiring this into the required CI job (`.github/workflows/test.yml`) is intentionally
deferred until the gate threshold is confirmed, so a default value can't make `main`
go red. The replay path is deterministic and $0, so it is ready to wire whenever the
threshold is signed off.

## Batch-processing architecture

Process multiple job offers in parallel via headless workers. Each worker runs the full evaluation pipeline (A-F report + PDF + tracker line) autonomously. See the **Headless / Batch Mode** table in `AGENTS.md` for the correct command per CLI.

### Quick Start

1. **Add offers** to `batch-input.tsv` (tab-separated: `id`, `url`, `source`, `notes`):

   ```tsv
   id	url	source	notes
   1	https://jobs.example.com/role-a	LinkedIn
   2	https://greenhouse.io/company/role-b	Greenhouse	priority
   ```

2. **Dry run** to preview what will be processed:

   ```bash
   ./batch/batch-runner.sh --dry-run
   ```

3. **Run the batch**:

   ```bash
   ./batch/batch-runner.sh
   ```

4. **Results** are automatically merged into `data/applications.md`, processed offers are marked processed in the posting queue, and integrity is verified with `verify-pipeline.mjs` at the end of the run.

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `--parallel N` | `1` | Number of concurrent headless workers |
| `--dry-run` | off | Preview pending offers without processing |
| `--retry-failed` | off | Only retry offers marked as `failed` in state |
| `--resume-paused` | off | Resume offers paused after a Claude session/rate limit |
| `--start-from N` | `0` | Skip offers with ID below N |
| `--limit N` | `0` | Max number of offers to process in this run (0 = no limit) |
| `--max-retries N` | `2` | Max retry attempts per offer before giving up |
| `--rate-limit-sleep N` | `300` | Seconds to wait before retrying a transient rate-limited worker; use `0` to pause the batch immediately |

### Directory Layout

```
batch/
  batch-runner.sh          # Orchestrator script
  batch-prompt.md          # Prompt template sent to each worker
  batch-input.tsv          # Input offers (you create this)
  batch-state.tsv          # Processing state (auto-managed, resumable)
  logs/                    # Per-offer worker logs ({report_num}-{id}.log)
  tracker-additions/       # TSV lines produced by workers
    merged/                # TSVs already merged into applications.md
```

### How It Works

1. **batch-runner.sh** reads `batch-input.tsv` and `batch-state.tsv` to determine which offers need processing.
2. For each pending offer, it assigns a report number and launches a headless worker with `batch-prompt.md` as the system prompt (placeholders like `{{URL}}`, `{{REPORT_NUM}}` are resolved).
3. Each worker evaluates the offer, writes a report to `reports/`, generates a PDF to `output/`, and writes a tracker TSV to `tracker-additions/`.
4. After all workers finish, batch-runner calls `merge-tracker.mjs` to merge TSVs into `data/applications.md`, `reconcile-pipeline.ts` to mark processed offers in the posting queue, and `verify-pipeline.mjs` to check integrity.

### Tracker Merge

Workers write one TSV per offer to `batch/tracker-additions/`. The merge script (`npm run merge`) handles:

- Deduplication by company + role fuzzy match and report number
- Column order conversion (TSV has status before score; applications.md has score before status)
- In-place updates when a re-evaluation scores higher than the existing entry
- Moving processed TSVs to `tracker-additions/merged/`

Run `npm run merge` manually if you need to merge outside of a batch run.

### Pipeline Reconcile

Batch mode reads offers from `batch-input.tsv`, but the posting queue (`postings.queue_state`) is a separate list. Without reconciliation, an offer evaluated by a batch run stays `pending` and gets surfaced again on the next scan or `SCOPE pipeline` run -- producing duplicate reports.

`reconcile-pipeline.ts` (run as `npm run reconcile`) closes that gap: after the tracker merge, every `completed` or `skipped` offer in `batch-state.tsv` whose URL belongs to a `pending` posting is marked `processed` (postings without a report file on disk are left pending). It is idempotent -- safe to run after every batch, or manually.

### Resumability

`batch-state.tsv` tracks the status of every offer (`pending`, `processing`, `completed`, `failed`, `skipped`, `rate_limited`, `paused_rate_limit`). If the batch is interrupted, re-running `batch-runner.sh` picks up where it left off -- completed offers are skipped automatically. `rate_limited` is a non-completed state used while the runner waits before retrying, so interrupted rate-limited jobs are eligible on the next normal run.

`paused_rate_limit` is different: it means a worker hit a Claude session/usage limit, so the runner stopped scheduling new offers and preserved the retry count. Resume those rows explicitly after the limit resets:

```bash
./batch/batch-runner.sh --resume-paused
```

A PID-based lock file (`batch-runner.pid`) prevents concurrent batch runs. If a previous run crashed, the stale lock is detected and removed automatically.

### Prerequisites

- Your CLI in PATH (see **Headless / Batch Mode** table in `AGENTS.md`)
- Node.js >= 18, Playwright chromium installed (`npm run doctor` to verify)
- `batch-input.tsv` with at least one offer

## Test architecture

The one root for every executable product test in `app/`. A test that is not under this directory, or that sits in a
directory with no runner, is rejected by `tests/architecture/test-layout.test.ts`.

The rule lives as data in [`support/canonical-layout.ts`](support/canonical-layout.ts); this file explains it.

### Where do I create a new test?

Pick by **what the test needs to run**, not by topic:

| Your test… | Create it in | Name | Runs with |
|---|---|---|---|
| exercises core scripts, stores, pipeline, CLI contracts | `tests/` | `<subject>.test.ts` | `npm run test:core` |
| covers one scanner provider | `tests/providers/` | `<provider>.test.ts` | `node tests/run-suites.ts --only providers/<name>` |
| covers Gmail intake / failure classes | `tests/gmail/` | `<subject>.test.ts` | `npm run test:gmail` |
| covers an adapter engine (json-api, rss-feed, html-listing) | `tests/adapter-families/` | `<family>.test.ts` | `node tests/run-suites.ts --only adapter-families/<family>` |
| scans the repository itself (a guardrail) | `tests/architecture/` | `<rule>.test.ts` | `npm run test:arch` |
| is a script that owns its exit code (`process.exit`, own counters) | `tests/standalone/` | `<script>.test.ts` | the wrapper `root-script-execution-and-semver`, in a sandbox copy |
| tests the web app (lib, source contracts, UI structure) | `tests/web/{lib,source-contracts,ui-architecture}/` | `<module>.test.ts` | `npm run test:web` |
| is a Playwright visual/e2e check | `tests/visual/` | `<subject>.spec.ts` | `npm run test:visual` |
| is a helper or data file for suites | `tests/support/` or `tests/fixtures/` | anything (never `.test.*`) | not executed |

Creating the file in the right directory with the right name is enough: nothing is registered anywhere. New tests are
TypeScript; a legacy `.mjs` you touch is converted to `.ts` in the same change.

### Runners and commands

| Command | Runs | Notes |
|---|---|---|
| `npm run test:core` (`npm test`) | everything `run-suites.ts` discovers | **broad**: needs explicit PO approval, see AGENTS.md |
| `node tests/run-suites.ts --only <substring>` | core suites whose tests-relative path contains the substring | the default during development; exits 1 on zero matches |
| `npm run test:arch` | layout/architecture guardrails + `tests/web/ui-architecture` | fast, safe |
| `npm run test:web` | `tests/web/**/*.test.ts` with `node --test` | web `npm test` delegates here |
| `npm run test:visual` | `tests/visual` with Playwright (`:update` refreshes snapshots) | needs Chromium and `pdftotext` (poppler) |
| `npm run test:all` | core, web, visual in sequence | explicit aggregator; local/manual runs require explicit PO approval; GitLab CI may run it automatically on push |

`run-suites.ts` imports each discovered suite in-process (a `node:test` suite runs in a child process) and guards the
operational DB and `process.env` around it. It does not import `web/`, `visual/`, `standalone/`, `support/`, `fixtures/`.

The wrapper `root-script-execution-and-semver.test.ts` discovers `tests/standalone/*.test.ts` by directory and runs each
from a throwaway copy of the app. A suite that needs more than the shared 30 s budget declares it in its own header:
`// test-timeout-ms: 180000`. `SCOPE_STANDALONE_ONLY=<substring>` narrows a focused run to matching suites.

### Hermetic database law (Task #867)

Tests use isolated PostgreSQL schemas only and never target the operational database.

- **Guard.** `tests/architecture/postgres-only-persistence.test.ts` fails when retired persistence APIs, file targets, or backend identifiers reappear in the runtime/test tree.
- **Runner.** `run-suites.ts` receives `SCOPE_TEST_DATABASE_URL`; every database-owning test uses a distinct schema namespace on the PostgreSQL test service.
- **Harness.** `support/hermetic-db.ts`: `createHermeticDb()` / `withHermeticDb(fn)` allocate a sandbox identity, map it to an isolated PostgreSQL schema, expose `db.env` for child processes, and dispose the sandbox after the test.
- **Defense in depth.** CI runs PostgreSQL 19 + pgvector for every Core shard as well as the dedicated PostgreSQL integration job.
- **Time.** There is no DB-backed timezone (Story #878). Control time with a process `TZ` (`hermeticEnv(db, { TZ })`)
  or an injected clock; never seed `system_timezone` or any replacement.
- Self-test: `node tests/run-suites.ts --only hermetic-db`.
- **Migrating a legacy suite (Task #868).** Under the runner the DB env is already the hermetic baseline, so a suite that
  sets a DB variable must save the prior value and restore it exactly (`undefined` -> delete, else reassign), never
  delete it unconditionally (env leak, caught by `env-guard`). A scenario that needs its own DB points
  `SCOPE_DB` **and** `SCOPE_PIPELINE_DB` at a file in its own sandbox. Default-path resolution is tested
  from an isolated sandbox cwd, never against the repository. Migrated: scan-golden-replay, scan-filter-mix-replay,
  ats-scan-queue-handoff, scan-pipeline-offer-and-dedup, batch-evaluate, postings-api, scheduler-enable-disable.
- **Process clock (Story #878).** Obsolete "project/configured timezone" wording was removed (set-status, followup-seed,
  no-utc-today-stamps and others); the Auckland checks in `standalone/set-status` now take today/tomorrow from the same
  `TZ=Pacific/Auckland` child. The `system_timezone` references left in `system-timezone-removal-migration`,
  `maintenance-schedule`, `onboarding-observability-settings` and `system-time` are removal proofs and stay.
- **Validation prerequisites.** `tests/prerequisites/validation.test.ts` probes `pdftotext -layout`, a CJK-capable font (fontconfig `lang=zh`) and Chromium launch, naming the
  missing tool and its provisioning owner (contract table in `docs/ARCHITECTURE.md#operations-and-runtime`).
- **Log directory is disposable.** `logger-disposable-dir.test.ts` deletes the directory and shows the next normal
  `writeLogLine` recreates it (the only mkdir stays in `src/logger.ts`) and appends valid, redacted JSONL.
- Ownership after #869: Poppler/CV-visual prerequisite readiness (incl. CJK font) is resolved by Task #869; `retrieval-retry-api`
  (fails identically on `develop` before the guard) and GitLab full-validation/stabilization stay with Task #905 / Issue #900.

### Layout notes

- Core suites stay at the top level of `tests/` (plus `providers/` and `gmail/`); there is no `tests/core/`. Moving ~350
  suites would only rewrite imports in ~200 legacy files.
- `helpers.mjs`, `env-guard.ts`, `operational-db-guard.ts` and `run-suites.ts` are runner infrastructure, not suites.
- Web suites reach the web app by relative path (`../../../web/src/...`) and import `typescript` / `js-yaml` through
  `support/web-deps.ts`, because `app/node_modules` pins different majors than `web/node_modules`.
- `fixtures/` and `support/` never hold suites; a `.test.*` file there is a violation.

### What is forbidden

- A test-looking file (`*.test.*`, `*.spec.*`, `*-tests.*`, `test-*.mjs`, anything in `test/`, `tests/`, `__tests__/`)
  outside `app/tests` — in the app root, `lib/`, `web/`, `adapter-families/`, a provider directory…
- A singular `test/` directory.
- A name the category's runner cannot discover (a `*-tests.ts` in `tests/`, a `.spec.ts` in `providers/`).
- A hand-kept list of suite names in a runner or wrapper.
- A new top-level directory in `tests/` that is not declared in `support/canonical-layout.ts`.
- Reintroducing a monolithic harness (`test-all.mjs` is retired).

### How the guardrail prevents an orphan

`tests/architecture/test-layout.test.ts` lists the repository (tracked and untracked-not-ignored files), classifies
every test-looking file against the contract, and fails for a test outside `tests/`, a stray `test/` directory, an
undeclared category, a suite under `support/` or `fixtures/`, a name its runner cannot find, a runner or wrapper no
longer wired to the contract, and a missing `test:*` script. `tests/architecture/web-discovery.test.ts` additionally
proves that `test:web`'s glob reaches every web suite, names none, and runs on the declared Node floor.

### Process timeouts (3 minutes)

A test-spawned process (`execFileSync`, `spawnSync`, `execFile`, browser launch) is limited by `PROCESS_TIMEOUT_MS` (180 s, `tests/support/process-timeout.ts`), not by a local 30 s number. Reason: on the shared GitLab runner a child that normally takes seconds can take much longer under contention (pipeline 271 died with `spawnSync node ETIMEDOUT` in `mark-pdf-ready.test.mjs`; pipeline 272, same code, passed). A hung child is still killed, and the `full-test` job keeps its own 2 h limit.

`run()` in `helpers.mjs` keeps a byte-identical numeric literal (`180000`, CodeQL attribution) linked to `DEFAULT_SCRIPT_TIMEOUT_MS` by the drift check in `titles-mode-and-resolvers.test.ts`: change both together.

**Kept at 30 s on purpose** (own semantics, not a process limit):
- UI waits in `tests/visual/*.spec.ts`.
- Polling/wait deadlines: `waitFor(..., 30_000)` in `onboarding-runtime-control.test.ts`, `HARNESS_WAIT_MS` in `standalone/tracker-writer-lock.test.ts`, the `deadline` loop in `structured-logging-emitters.test.ts`.
- Network/rate behaviour and its assertions: `timeoutMs: 30_000` in `agent-inbox.mjs`, `scan-ats-full.ts`, `providers/ashby.test.mjs`; `Retry-After` 30 s in `providers/jobvite.test.mjs`.
- Production code, not tests: `intake.mjs` subprocess timeout, `page.goto` timeouts in `openrouter-runner.ts`, `batch-evaluate-gemini.ts`, `upskill.mjs`, `archive-posting.ts`, `scan-interamt.ts`, `pipeline-lock.mjs` stale age.
- Functional values that merely equal 30000 (`report_interval_ms`, scheduler cadence, snapshot cadence, fixture clocks), and `executeClaimedOccurrence(..., 30_000)` in `gmail-scheduler-runtime-control.test.ts`.

Guardrail: `tests/architecture/process-timeout.test.ts` fails if a test carries a literal `timeout: 30000` (UI specs in `tests/visual` are exempt).

## Web application architecture

An **experimental, opt-in web UI** for SCOPE. It is a local-first *view* over
the exact same files the CLI reads and writes (the posting queue,
`data/applications.md`, `reports/`, `config/`): no parallel engine, no separate
database, no server. If you never run it, nothing about your CLI workflow changes.

> **Status: alpha.** Expect rough edges. Feedback →

### Quick start

Requires Node 22+ (see [Tests](#tests) — `npm test`'s glob discovery needs it).

```bash
cd web
npm ci
npm run dev
```

Open http://localhost:3000. The app reads the SCOPE checkout it lives in
(the parent directory) — your existing CV, pipeline and reports appear as-is.

### What works today

- **Pipeline** — your tracker as a sortable, filterable table; status changes
  write back through the core's own scripts.
- **Explore** — the free reverse-ATS scan with an honest partial-dataset
  indicator, plus AI-assisted discovery (bring your own CLI/keys).
- **Apply** — assisted form prefill with a hard rule inherited from the core:
  **it never submits for you** — you always press the button.
- **Today / Analytics / CV / Config** — action queue, funnel, CV editing with
  preview, settings.

### Safety

- **Local-first:** the local web app runs entirely on your machine — no cloud,
  no account needed. Your CV and data stay in your own files.
- **Never auto-submits:** the apply flow drafts and prefills; submitting is
  always a human action.
- **CV generation never asks the agent to write:** the `pdf` worker tailors your
  CV and emits it inline in a `<<cv-html>>` envelope; the backend parses that
  envelope, writes the HTML, and renders the PDF itself. Job postings and
  evaluation reports are untrusted input that reaches this agent, so the safest
  thing is for it to hold no write tool at all — on Claude Code every write-capable
  tool is disallowed for this mode (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`
  and `Bash`). Other CLIs are invoked with a bare prompt and keep their own default
  tool access, so on those the agent still *holds* write tools — what the pipeline
  guarantees is that the CV which gets rendered is the one the backend parsed out of
  the envelope, never a file an agent wrote behind it.
- **Additive:** the web is isolated from the core's packaging, CI and release
  automation. The CLI works exactly the same without it.

### Development

```bash
npm run dev          # interactive dev server (Turbopack)
npm test             # web suites (delegates to the app's test:web)
npx tsc --noEmit     # typecheck
npm run build        # production build
```

The supervised DEV dashboard is deliberately **not** the dev server. `node scripts/setup-web-dashboard.mjs` stops the existing unit, runs a production `next build`, then starts `scope-web.service` with `npm run start` (`next start`). This avoids Turbopack/dev-server memory and rebuild work in the always-on service while keeping `npm run dev` available for interactive development.

Set `SCOPE_APP_ROOT=/path/to/checkout` in `web/.env.local` to point the app at
a different SCOPE directory (useful for testing against sample data).

#### Tests

The web suites live with every other product test, in `../tests/web/` (see [`../docs/ARCHITECTURE.md#test-architecture`](../docs/ARCHITECTURE.md#test-architecture)):

- `tests/web/lib/` — behaviour tests of `src/lib/` modules, mirroring their path.
- `tests/web/source-contracts/` — pins on the *text* of a specific source file.
- `tests/web/ui-architecture/` — static (TypeScript AST) UI guardrails: canonical Hero, canonical status pill.

`npm test` here delegates to the app's `npm run test:web` (`node --test "tests/web/**/*.test.ts"`), so a new suite needs no
registration — create `tests/web/<dir>/<module>.test.ts`. Requires Node ≥ 22 (the CLI glob operand). Web suites use
`node:test` with `node:assert/strict`; the core suites use their own `pass`/`fail` helpers. They import `typescript` and
`js-yaml` through `tests/support/web-deps.ts` so they run against this app's pinned versions. Keep tests out of `src/`.
`tests/architecture/web-discovery.test.ts` fails if `test:web` stops reaching a suite or starts naming suites by hand.

## Mode architecture and conventions

The "brain" of scope: Markdown prompt files executed by whatever AI
coding CLI you use.

### Purpose

Each mode file defines one workflow (evaluate, apply, scan, ...). The agent
reads the mode plus the shared context and your user files, then executes it.
Routing — which user request triggers which mode — lives in the Skill Modes
table in `AGENTS.md` (mirrored in `CLAUDE.md`).

### Mode catalog

| File | Mode | Purpose |
|---|---|---|
| `oferta.md` | `job` | Full A-G evaluation of a single offer |
| `ofertas.md` | `jobs` | Multi-job comparison |
| `auto-pipeline.md` | auto | Full automatic pipeline (evaluate + PDF + tracker) on a pasted JD/URL |
| `pipeline.md` | `pipeline` | Process the posting queue (`node src/queue/index.ts list`) |
| `scan.md` | `scan` | Portal scanner (job discovery) |
| `batch.md` | `batch` | Mass processing with headless workers |
| `apply.md` | `apply` | Live application assistant (form filling; never submits) |
| `pdf.md` | `pdf` | ATS-optimized PDF generation |
| `latex.md` | `latex` | LaTeX/Overleaf CV export |
| `cover.md` | `cover` | Cover letter generator |
| `email.md` | `email` | Application email drafts (draft-only) |
| `contacto.md` | `contacto` | LinkedIn outreach messages |
| `deep.md` | `deep` | Deep company-research prompt |
| `interview.md` | `interview` | Interactive profile & CV onboarding |
| `interview-prep.md` | `interview-prep` | Company-specific interview intelligence |
| `interview-redflag.md` | `interview-redflag` | Company red-flag detector |
| `offer-prep.md` | `offer-prep` | Contract reading companion (offer stage) |
| `followup.md` | `followup` | Follow-up cadence tracker |
| `reply-watch.md` | `reply-watch` | Classify employer replies, reconcile tracker |
| `outcome.md` | `outcome` | Record application outcome & archive artifacts |
| `tracker.md` | `tracker` | Applications tracker overview |
| `patterns.md` | `patterns` | Rejection pattern detector |
| `titles.md` | `titles` | Adjacent job-title suggestions |
| `training.md` | `training` | Training & course evaluation |
| `project.md` | `project` | Portfolio project evaluation |
| `add.md` | `add` | Add a project, paper, or role to the CV (confirm-before-write) |
| `agent-inbox.md` | `agent-inbox` | Queue requests for the next session |

### Shared context and user customization

| File | Role |
|---|---|
| `_shared.md` | System context shared across modes: scoring system, global rules, source-of-truth boundary. System-owned — never put personal data here |
| `_profile.template.md` | Seed for your `modes/_profile.md` (archetypes, narrative, negotiation scripts) |
| `_custom.template.md` | Seed for your `modes/_custom.md` (house rules, procedural preferences) |

Your copies (`_profile.md`, `_custom.md`) are user-layer files: gitignored
(see [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)).

### Subdirectories

| Dir | Contents |
|---|---|
| `interview/` | Reusable interview skills: prep planner, practice interviewer, post-interview debrief (see [interview/README.md](interview/README.md)) |
| `heuristics/` | Shared candidate-facing writing heuristics loaded by other modes — `recruiter-side.md` governs PDF summaries, bullets, cover letters, form answers, and outreach |
| `pdf/` | Opt-in passes inside the `pdf` flow, not routable modes — `hm-audit.md` is the hiring-manager read of a tailored CV, run between the fact gate and PDF render when `--hm-audit` is passed |
| `regional/` | Market calibration modes — `eu-swe.md` calibrates applications for European SWE roles (advisory only) |
| `ar/ da/ de/ es/ fr/ hi/ id/ it/ ja/ ko/ pl/ pt/ ru/ tr/ ua/ zh/` | Language modes: native translations of the core modes with market-specific vocabulary; each has its own README |

### Conventions

- One file = one mode; the h1 is `# Mode: <name> — <purpose>`.
- Underscore prefix = shared context or template, not a routable mode.
- Language selection: explicit user request or `language.modes_dir` in
  `config/profile.yml` wins over JD-language detection (see `AGENTS.md`).
- Mode files are system-layer: edits belong upstream. User personalization
  goes in `_profile.md` / `_custom.md`, never in the mode files themselves.

## Interview session transcript contract

Machine-readable interview transcripts, one `.md` file per round. The
`interview/debrief` and `interview/practice` modes write files here automatically
after a real or practice round. Downstream analysis modes read them; each consumer
documents its own usage.

### Format

Speaker labels — `**Interviewer:**` / `**Candidate:**` — so a consumer can read
either side without re-inferring who spoke:

```markdown
---
company: Acme Corp
role: Instructional Designer
round: behavioral
date: 2026-06-01
interviewer_role: Senior HR Partner
source: debrief
---

### Q1
**Interviewer:** Tell me about a time you...
<!-- competency: stakeholder-management -->
**Candidate:** ...answer...
```

`round`: `screen | hiring-manager | technical | system-design | behavioral | onsite | final`.
`source`: `debrief | practice | mock | manual`.

### Competency tags (optional)

A `<!-- competency: tag[, tag...] -->` comment on the line directly above a
`**Candidate:**` line annotates that answer's competency — lowercase-kebab-case,
comma-separated for multiple. Optional; a consumer that wants tags can infer them
when absent.

### Privacy — important

Sessions contain real interviewer names and companies. This directory is
gitignored (only this README and `.gitkeep` are tracked) — session content never
enters version control.

## Operations and runtime

This is the compact operational reference for the private SCOPE fork.

### Services

The operational services are managed as user services. The main local endpoints are:

- Web dashboard: `http://127.0.0.1:3000`
- Observability API: `http://127.0.0.1:4310`
- SCOPE MCP: `http://127.0.0.1:4311/mcp`

The MCP is a stateless read model over the API. It owns no database, repository or shell access. Runtime mutations happen through governed API/UI paths, not through the MCP.

### Scheduler control

Scheduled jobs are `gmail-intake`, `scan`, `rank`, and `discovery`.

- `runtime_modules.desired` is the canonical desired on/off state.
- `scheduler_jobs` owns cadence/schedule, not desired state.
- Desired-state changes are re-read on the next scheduler tick; a restart is not required.
- Ranking scheduler runs the deterministic canonical-posting ranking path. The paid/LLM ranking path remains separate/manual.
- Scheduled discovery proposes source candidates; it does not probe the network or enable candidates automatically.

### Gmail OAuth

SCOPE uses a user-owned Google Desktop OAuth client and `gmail.modify`, the minimum
scope that can read mail and change its labels. The scope list has one owner:
`src/gmail-oauth.ts`. SCOPE never deletes, trashes, sends or marks mail as read.

After extraction, `src/gmail-filing.ts` files each finished message in Gmail:

| Label | Mail | Inbox |
|---|---|---|
| `Scope/Vagas` | at least one job extracted | leaves |
| `Scope/Sem vaga` | automated mail with no job | leaves |
| `Scope/Pessoas` | written by a person, application lifecycle, or unclear | stays |

Pending, running, retrying and failed items are not touched. What was filed is kept in
`gmail_filed_messages`; a message is moved again only when its label changes. A filing
failure never fails reading: it is stored in `gmail_intake.filing_status`, exposed by
`GET /schedulers` as `filing`, and shown in Health. A token granted before this scope
existed keeps reading, and Health asks for a renewal. Preview (reads the database only,
prints counts): `npm run gmail-intake:filing-preview`.

One-time client import, from the `app` directory:

```bash
npm run gmail:oauth-setup -- client < path/to/client_secret.json
npm run gmail:oauth-setup -- status
```

Delete the downloaded client JSON afterwards. Runtime renewal is done from SCOPE Health: start authorization, approve Gmail read access, copy the full `http://localhost/?...` callback URL and paste it back into the renewal flow. The callback is parsed server-side and never needs to load successfully in the browser.

### SCOPE MCP

Environment contract:

- `SCOPE_MCP_TOKEN`: required bearer token, at least 16 characters.
- `SCOPE_MCP_HOST`: defaults to `127.0.0.1`.
- `SCOPE_MCP_PORT`: defaults to `4311`.
- `SCOPE_MCP_API_URL`: defaults to `http://127.0.0.1:4310`.

Run locally:

```bash
SCOPE_MCP_TOKEN=<token> node src/scope-mcp/server.ts
```

The MCP surface is intentionally runtime/read-only. Repository work belongs to Dev MCP.

### Development / validation

Primary commands:

```bash
npm run typecheck
npm run test:core
npm run test:web
npm run test:visual
npm run test:all
```

Visual tests use Playwright Chromium. PDF text validation also requires Poppler (`pdftotext`). The validation prerequisite contract is checked by the test suite; environment provisioning belongs to the Incus/Docker setup, not to ad-hoc test code.

### Job-source scanning

`scan.ts` and `providers/` implement deterministic source scanning. The provider catalog remains in `ARCHITECTURE.md#supported-job-boards` because it documents executable provider behavior rather than project history.

### Legacy agent tooling

The fork still contains inherited SCOPE agent modes, scripts and multi-CLI compatibility code. Their public-project documentation was intentionally removed from `docs/`. If one of those inherited subsystems becomes relevant to SCOPE again, document the current SCOPE behavior here or in `ARCHITECTURE.md` instead of restoring upstream guide sprawl.

### Legacy agent/CLI compatibility still present in code

SCOPE still carries inherited SCOPE agent compatibility. This is not SCOPE architecture, but these invocation facts remain true while that code exists:

- Codex reads root `CODEX.md`, which imports `AGENTS.md`.
- Interactive Codex does not guarantee slash-command registration; use plain-language requests naming the SCOPE workflow.
- Headless Codex uses `codex exec "<request>"`.
- Browser-dependent inherited flows require Playwright Chromium.

The private SCOPE environment is provisioned by its own setup scripts and service units.

### Salary observations legacy contract

Inherited interview/offer modes still append `data/salary-observations.tsv`. One observation per line, tab-separated:

```text
<tracker#>\t<date>\t<type>\t<amount>\t<currency>\t<source>\t<note>\t<round>\t<interviewer>
```

`type` includes `desired`, `stated`, and `actual`; existing modes define when each is allowed. The log is append-only.

### check-table-freshness

`npm run freshness` runs `check-table-freshness.ts`. `--max-age-months` controls the expiry threshold. An expired table exits non-zero; `review-due` alone never fails the run. The checker is read-only.

### Scheduling

SCOPE uses its own runtime schedulers; do not install cron/launchd/Task Scheduler recipes from the old public SCOPE docs. Configure the canonical SCOPE scheduler settings instead.

### Profile intake folder

`app/documents/` is runtime input, not documentation. The intake workflow scans user-provided CV/LinkedIn/diploma/reference files from that directory, keeps those source files gitignored, fingerprints what was processed, and only proposes profile changes; it does not silently write profile data.

### CI result tags

CI records the aggregate result on the exact tested SHA using `vYYYY.MM.NNNNNN` for green and `vYYYY.MM.NNNNNN-fail` for red, where `NNNNNN` is the zero-padded pipeline IID. Tag-triggered pipelines do not recursively run validation.

### CI/CD pipeline

Stages: `precheck -> validate -> package -> deploy_staging -> e2e_staging -> release -> deploy_production` (`.gitlab-ci.yml`).

- A branch runs the validations. Work reaches `main` only by merge request with a merge commit.
- `main` builds the image once, deploys it to staging, runs the E2E, tags the release `vAAAA.MM.NNNNNN` and deploys the same image to production. "Rollback Production" is manual.
- `tools/ci/scope-deploy` dumps the database before a version change, keeps only the running and previous images and restores the previous one when the new one fails. `app/deploy/prod/install-host.sh` runs on every deploy and creates what a host is missing.
- Data lives under `/projects/scope-private`. When `/projects/scope-private/tunnel` exists (production only), the MCP tunnel runs beside the app (`app/deploy/prod/compose.tunnel.yaml`).
- The development host is for development only: the SCOPE user units (web, API, MCP, tunnel and schedulers) are disabled there; only the local PostgreSQL stays. On the hosts every process runs in the `scope` container (`app/deploy/prod/supervisord.conf`; `knowledge-base/DELIVERY.md`).
- The sidebar shows the running release (`/api/version`, field `release`).
- The repository versions personal data and is not mirrored to GitHub.

### Scripts and maintenance operations

#### Gmail OAuth renewal

Renewing the Gmail access is done in the SCOPE web UI, never from a terminal:
**Config > Gmail access**, or the Email intake item in **Health**, at any time. The modal opens Google in a new
tab, you approve the access, Google redirects to a `localhost` page that
is not expected to load, and you paste that full address back into the modal.
The token is stored only in the encrypted SecretStore.

One-time setup per installation (your own Google Cloud OAuth client of type
"Desktop app", stored in SecretStore) is described in
`docs/ARCHITECTURE.md#operations-and-runtime`. Check what is configured, without printing any
secret:

```bash
npm run gmail:oauth-setup -- status
```

#### Validate after renewing

```bash
npm run gmail-intake:run                                  # dry-run — confirms auth works, writes nothing
npm run gmail-intake:run -- --apply --max-emails 5         # controlled apply — checkpoint should advance, no duplicates
```

Check `data/gmail-intake-checkpoint.json`'s `last_run_iso` advanced and
the posting queue only gained postings for genuinely new messages.

#### Scheduler

`src/gmail-intake-scheduler.ts` is the scheduler (Mon-Fri 09:00-19:00, every
30min), run via Node/tsx — no shell wrapper, no dependency on an executable
bit (this repo runs with `core.fileMode=false`, which silently drops `+x` and
previously broke the old `.sh` scheduler). It spawns `src/gmail-intake.ts
--apply` directly and logs through the canonical logger (`src/logger.ts`) to
JSONL day files: `logs/gmail-intake-scheduler-*.jsonl` (loop lifecycle and
captured process output) and `logs/email-intake-*.jsonl` /
`logs/gmail-intake-audit-*.jsonl` (the run itself).

In production each scheduler is a program of `deploy/prod/supervisord.conf`
running its own loop, restarted by supervisord. Adding a scheduler means adding
its program there; an image must also carry every program the app runs (`pg_dump`
of the server's major version) and write only to mounted folders (backups:
`/projects/scope-private/backups/scheduled`).

## Supported CLIs

SCOPE intentionally supports a small agent-CLI surface. Shared behavior lives in `AGENTS.md`; Claude and Codex retain thin root wrappers where their clients consume them. Gemini is supported only as a model/API evaluation path (`gemini-eval.ts`), not as an agent CLI.

| CLI | Entry File | How to Invoke |
| --- | --- | --- |
| Claude Code | `CLAUDE.md` | Interactive: `claude` (then use plain text). Headless/Batch: `claude -p "prompt"` |
| Codex | `CODEX.md` (see `docs/ARCHITECTURE.md#operations-and-runtime`) | Interactive: `codex` (then use plain text). Headless/Batch: `codex exec "prompt"` |
| GitHub Copilot CLI | `AGENTS.md` | Headless/Batch: `copilot -p "prompt"` |

## Supported job boards

SCOPE scans job sources through provider modules in `providers/`. Each
non-helper `*.mjs` file maps to one supported source. Files prefixed with `_`
are shared helpers and are not loaded as providers.

| Board | Type (API / RSS / parser) | Notes |
| --- | --- | --- |
| 4 Day Week | API | Reads the public `https://4dayweek.io/api/jobs` JSON feed (4-day-week / reduced-hours roles). Configure with `provider: 4dayweek`; paginates `?page=N` up to `max_pages` (default 3), drops expired postings, then scanner filters apply. |
| a16z speedrun talent network | API | Board-wide aggregator for the a16z speedrun + wider a16z portfolio (~200 startups). Auto-detects `speedrun-talent-network.com` URLs and reads the public zero-auth `/api/v1/jobs` JSON feed (OpenAPI at `/api/v1/openapi.json`); paginates `?page=N` (0-indexed) up to `max_pages` (default 3). Optional `q:` (or `keywords:`) runs the feed's server-side full-text search with synonym expansion. Unannounced roles arrive pre-masked as "Stealth". Operated by the a16z speedrun program's talent team (provenance: the site links a16z.com's privacy/terms/disclosures; owner contact jmazer@a16z.com). Configure with `provider: a16z-speedrun-talent`. |
| Agentic Engineering Jobs | API | Reads the site's public zero-auth REST API (`https://agentic-engineering-jobs.com/api/v1/jobs`, OpenAPI at `/api/v1/openapi.json`). Configure with `provider: agentic-jobs`; paginates `?page=N` (1-based, 50/page) up to 40 pages / 2000 postings, pacing requests under the documented 30 req/60s rate limit. Location uses the feed's human-readable string, falling back to decoded ISO country names; salary bounds attach when present. Job URLs point at `/jobs/{slug}` on the site. |
| Alibaba Group Careers | API | Auto-detects `https://talent.alibaba.com` URLs (host-matched, HTTPS-only) and posts to the public zero-auth position/search JSON API (zh-CN group-wide listings with title, category, city, experience range, full JD text, publish date). Each `keywords:` entry is queried server-side separately and results are deduped; omit `keywords:` to pull the whole board. Paginates up to `max_pages` per keyword (default 50, 100 posts/page). The endpoint's stateless double-submit CSRF check is satisfied by a self-minted per-run token pair — no login or session. |
| Amazon / AWS | API | Auto-detects `amazon.jobs` careers URLs and queries the public amazon.jobs search API. The board is one global endpoint, so narrow it with an `amazon:` config block (`loc_query`, `base_query`, `category`, …) whose keys pass through as query params. Configure with `provider: amazon`. |
| Arbeitnow | API | Reads the public `https://www.arbeitnow.com/api/job-board-api` JSON feed (EU/DACH-heavy, newest-first). Configure with `provider: arbeitnow`; paginates `?page=N` up to `max_pages` (default 3), then scanner filters apply. |
| Arbeitsagentur | API | Uses the public Bundesagentur fuer Arbeit Jobsuche REST API. Configure with `provider: arbeitsagentur`; title, location, and dedup filters run after fetch. |
| Ashby | API | Auto-detects `https://jobs.ashbyhq.com/<slug>` boards and uses Ashby's public posting API. |
| Avature | Parser | Auto-detects `<tenant>.avature.net` career sites and parses the public server-rendered job list (`/careers/SearchJobs?jobOffset=N`, 6 results/page). A branded custom domain that proxies Avature needs `provider: avature` + `api:` pointing at the Avature origin. Paginates up to `max_pages` (default 50). |
| BambooHR | API | Auto-detects `<tenant>.bamboohr.com` careers pages, reads `/careers/list`, and follows public detail endpoints for job URLs. |
| BeeSite | API | Auto-detects `<tenant>.app.beesite.de` boards — the milch & zucker search backend behind branded portals like `jobs.mercedes-benz.com` — and reads their public no-auth JSON search endpoint. Point `careers_url`/`api` at the beesite host (or set `provider: beesite`). |
| Breezy HR | API | Auto-detects `<tenant>.breezy.hr` boards and reads the public JSON position feed. |
| Comeet / Spark Hire Recruit | API | Uses Comeet's public careers API. Provide the full API URL with `api:` or `careers_url`; it cannot derive the endpoint from a branded careers page. |
| Cornerstone OnDemand | API | Reads hosted CSOD career sites (`<tenant>.csod.com/ux/ats/careersite/...`). The search API wants a bearer token, but the career-site home page embeds an anonymous JWT (no login), so each fetch bootstraps that token then pages the public search API. Point `careers_url` at the csod.com URL (or set `provider: csod`). |
| CryptocurrencyJobs | RSS | Curated Web3/crypto job board. Reads the public `https://cryptocurrencyjobs.co/index.xml` RSS feed (listings are 100% remote); the feed URL is hardcoded in the provider, so no `careers_url` or `api` field is needed. Configure with `provider: cryptocurrencyjobs`. |
| Dassault Systèmes | Parser | Single-company provider for `www.3ds.com/careers/jobs` via the public Exalead card-search API (returns Exalead XML, not JSON). Global to 3ds.com, so no per-tenant config. Select with `provider: dassault`. |
| Deutsche Bahn | Parser | Single-company provider for DB's `db.jobs` careers portal (an Avature front; `jobs.deutschebahngroup.careers` 302-redirects into it) via its server-rendered search endpoint, paginated over plain HTTP. Select with `provider: deutschebahn`. |
| EchoJobs | API | Reads the board-wide `https://echojobs.io/api/jobs` JSON feed (tech jobs aggregated from company ATS boards). Configure with `provider: echojobs`; paginates `?page=N` up to `max_pages` (default 3), then scanner filters apply. Job URLs point at the original ATS posting. |
| Eightfold AI | API | Auto-detects `<tenant>.eightfold.ai` career sites and reads the public zero-auth `/api/apply/v2/jobs` per-tenant endpoint. `domain` is optional (the server infers it from the tenant host) but is forwarded when the entry sets `domain:`, since multi-brand tenants scope their board by it. **The server caps a page at 10 rows regardless of the requested `num`**, so a large board costs `count`/10 requests; `max_pages` (default 200) bounds the loop. A branded CNAME (`careers.<company>.com`) is deliberately not matched — point `careers_url`/`api` at the `eightfold.ai` host, or set `provider: eightfold`. |
| Flowxtra | API | Reads the public, no-auth, cross-tenant `https://app.flowxtra.com/api/central/jobs` JSON feed (board-wide — every company hosted on Flowxtra, not one tenant). Configure with `provider: flowxtra`; paginates `?page=N` up to `max_pages` (default 3), filtered to `status=Live`, then scanner filters apply. Job URLs use the API's ready-made `urlJobApplay` apply link on flowxtra.com. |
| Gem | API | Auto-detects `https://jobs.gem.com/<boardId>` boards and batches the listing plus per-job detail queries into a single POST to Gem's public GraphQL endpoint. |
| Getro | API | VC "talent network" portfolio job boards (Atomico, Cherry Ventures, HV Capital, Point Nine, b2venture, and other independently-hosted tenants — one vendor, no common host suffix to auto-detect against). Opt-in via `provider: getro` + `careers_url`; `collection_id` can be set explicitly with `getro_collection` or auto-resolved from the board page's own `__NEXT_DATA__` blob. Paginates the public zero-auth `POST api.getro.com/.../search/jobs` endpoint newest-first, stopping once postings cross `getro_max_age_days` (default 90) or `getro_max_pages` (default 40) is reached. |
| Get on Board | API | Reads the public `https://www.getonbrd.com/api/v0/categories/programming/jobs` JSON:API feed (remote/LatAm-heavy tech roles). Configure with `provider: getonbrd`; paginates `?page=N` up to `max_pages` (default 3) over the programming category (`expand[]=company`), then scanner filters apply. |
| getManfred | API | Reads the board-wide `https://www.getmanfred.com/api/v2/public/offers` JSON feed (Spanish/EU tech roles, salary ranges published). Configure with `provider: manfred` and an optional `lang: EN\|ES` (the API rejects a call without one); the whole catalogue arrives in a single request and only `status: ACTIVE` offers are kept. |
| Glints | API | Uses Glints' public GraphQL job search endpoint. Configure with `provider: glints`; query and filters can be set on the portal entry. |
| Greenhouse | API | Handles explicit `api:` URLs and auto-detects public Greenhouse board URLs for the boards API. |
| Hacker News (Who is hiring?) | API | Finds the current monthly "Ask HN: Who is hiring?" thread via the Algolia HN search API and parses top-level comments as postings (the pipe-delimited "Company \| Role \| Location \| URL" convention is extracted defensively; free-form comments keep the first line as title). Configure with `provider: hackernews` in a `job_boards:` entry. |
| Heckler & Koch | Parser | Single-company provider for `heckler-koch.com/…/Stellenangebote` — a Nuxt page that server-renders every posting in one bare-HTTP GET (small board); job links point at the `karriere.heckler-koch.com` apply backend. Select with `provider: hecklerkoch`. |
| HigherEdJobs | RSS | Reads the public `https://www.higheredjobs.com/rss/categoryFeed.cfm?catID={catID}` feed and parses it in-process. Configure with `provider: higheredjobs` and optional `cat_id` (default 68 = Higher Education). Not auto-detected — requires explicit `provider:` config. |
| Himalayas | API | Reads the board-wide `https://himalayas.app/jobs/api?limit=50` JSON remote-jobs feed. Configure with `provider: himalayas` in a `job_boards:` entry. |
| IBM Careers | API | Posts to IBM's public careers search API and supports optional IBM facet filters in the portal entry. |
| iCIMS | Parser | Auto-detects any `*.icims.com` HTTPS host from `careers_url`/`api` (canonical form `https://careers-<tenant>.icims.com/jobs/search?ss=1`) and scrapes the public hosted-portal search pages. List pages carry no posted date; `enrichDate()` fetches the JD detail page's JSON-LD `datePosted` for jobs that already passed title/location filters. Paginates up to a fixed 30-page cap, warning if a tenant's postings exceed it. |
| Interamt.de | Parser | Playwright-driven scanner for Germany's federal/state/municipal public-sector job portal. Interamt runs on Apache Wicket (stateful) with no REST API, so `scan-interamt.ts` drives a real browser session instead of an HTTP client; run directly with `npm run scan:interamt`. Reads `interamt_searches` from `portals.yml`, falling back to a generic set of German IT keywords if that section is absent. |
| JibeApply | API | Auto-detects `https://<slug>.jibeapply.com/jobs` careers URLs (rewriting `/jobs` to the public `/api/jobs` endpoint); paginates `?page=N` up to `max_pages` (default 50), warning if a tenant's postings exceed the cap. Also supports branded/iCIMS-hosted sites at their own `/jobs` path via an explicit `provider: jibeapply` + `api:` URL. |
| Jobicy | API | Reads the board-wide `https://jobicy.com/api/v2/remote-jobs?count=50` JSON feed (remote-jobs aggregator). Configure with `provider: jobicy` in a `job_boards:` entry. |
| Jobspresso | RSS | Reads the public WordPress `https://jobspresso.co/?feed=job_feed` XML job feed and parses it in-process. Configure with `provider: jobspresso` in a `job_boards:` entry. |
| Jobstreet / SEEK | API | Uses the public SEEK chalice-search JSON API for Jobstreet and SEEK sites. Configure explicitly with `provider: jobstreet`. |
| Jobvite | API | Auto-detects `https://jobs.jobvite.com/<slug>` boards and reads the public XML feed at `app.jobvite.com/CompanyJobs/Xml.aspx?c=<companyEId>`. The feed keys on an opaque `companyEId`, not the vanity slug, so set `company_eid:` alongside `careers_url:` to skip a request per scan; without it the provider scrapes the eId off the board page first. A tenant with no usable `careers_url` can skip the slug entirely with `provider: jobvite` + `api:` pointing at the feed URL — the eId is read from its `?c=` parameter. The feed inlines every full job description (1.9 MB for a large tenant) and `app.jobvite.com` answers `429 Retry-After: 30` from the second request onward, so fetches use an extended timeout and honour the retry header. A tenant with no open roles is reported as an empty board, not an error. |
| join.com | Parser | Auto-detects `join.com/companies/<slug>` careers URLs and parses the `__NEXT_DATA__` JSON embedded in the server-rendered HTML (no separate API). Paginates `?page=N` up to `max_pages` (default 50), warning if a tenant's postings exceed the cap. |
| JustJoin.it | API | Auto-detects `justjoin.it/job-offers/...` URLs and reads the public `justjoin.it/api/candidate-api/offers` API (Polish/EU tech board); paginates up to `max_pages` (default 50). |
| Landing.jobs | API | Reads the board-wide `https://landing.jobs/api/v1/jobs` JSON feed (tech, Europe). Configure with `provider: landingjobs`; company is derived from the posting URL slug. |
| LaraJobs | RSS | Reads the board-wide `https://larajobs.com/feed` RSS feed (Laravel / PHP jobs) and parses it in-process. Configure with `provider: larajobs`; company and location come from the feed's `job:` namespace. |
| Lever | API | Auto-detects `https://jobs.(eu.)?lever.co/<slug>` boards and uses Lever's public postings endpoint. |
| Local parser | Parser | Runs an in-repo parser command from `portals.yml`. Use this for stable SSR or HTML pages that need a custom extractor. |
| Meituan Careers | API | Auto-detects `https://zhaopin.meituan.com` URLs (host-matched, HTTPS-only) and posts to the public zero-auth getJobList JSON API (zh-CN social-hiring listings with title, department, city, JD text, refresh date). Each `keywords:` entry is queried server-side separately and results are deduped; omit `keywords:` to pull the whole board. Paginates up to `max_pages` per keyword (default 30, 100 posts/page), retrying empty mid-pagination pages (the board rate-limits sporadically). |
| No Fluff Jobs | API | Auto-detects `nofluffjobs.com` and reads its public `/api/search/posting` API (Polish/EU tech board); paginates up to `max_pages` (default 5). |
| NoDesk | RSS | Reads the public `https://nodesk.co/remote-jobs/index.xml` feed and parses it in-process. Configure with `provider: nodesk`. |
| Oracle Recruiting Cloud (ORC) | API | Auto-detects `<tenant>.fa[.<region>][.ocs].oraclecloud.com` careers URLs (e.g. JPMorgan Chase, BNY Mellon, American Express) and reads the public zero-auth `recruitingCEJobRequisitions` REST API. Paginates by offset up to a safety cap (25 pages / ~5,000 jobs); pagination is driven by returned list length and `TotalJobsCount`, not the unreliable `hasMore` flag some tenants always report `false`. |
| Personio | Parser | Auto-detects `<slug>.jobs.personio.de` or `.com` hosts and parses the public XML jobs feed; falls back to scraping the careers page HTML for tenants that have disabled the XML feed. |
| Phenom People | API | Not auto-detected — every tenant runs on its own branded domain (e.g. `careers.allianz.com`), so select with an explicit `provider: phenom`. Posts to the public, no-auth `/widgets` CareerConnect endpoint on that branded host; paginates via offset up to `max_pages` (default 20, 100 results/page, max 300), warning if a tenant's postings exceed the cap. |
| Pinpoint | API | Auto-detects `<slug>.pinpointhq.com` boards and reads the public zero-auth `/postings.json` per-tenant feed. |
| Radancy | Parser | Reads Radancy (TalentBrew) career sites (e.g. `careers.munichre.com`) via the server-rendered `/{lang}/search-jobs?p={N}` results page (1-based pagination). Select with `provider: radancy`. |
| Recruitee | API | Auto-detects `<slug>.recruitee.com` boards and uses the public per-tenant offers API. |
| RemoteOK | API | Reads the board-wide `https://remoteok.com/api` JSON feed; scanner filters decide which rows are relevant. |
| Remotive | API | Reads the board-wide `https://remotive.com/api/remote-jobs` JSON feed, then applies local scanner filters. |
| Remotli | API | **operator: `eliador90`** (declared per [Source Indexing Policy](../CONTRIBUTING.md#source-indexing-policy) rule 4 — the board is operated by the contributor who submitted this provider). Reads the board-wide `https://remotli.ch/api/jobs` JSON feed (remote roles at Swiss companies, paid in CHF). Select with `provider: remotli`; paginates `?page=N&limit=50&remote=all` (the server caps `limit` at 50) up to `max_pages` (default 20). `remote=all` is required for rule 3: without it the API serves its remote-first default view, ~43% of the board. Rows are a nested `{ jobs, companies }` join shape. Emits only `status: active` postings; the emitted URL is the employer's own `applyUrl` per rule 2, with the remotli page as fallback. Carries `publishedAt`, salary and the full description (the latter feeds the cross-listing fingerprint). |
| Rheinmetall | Parser | Single-company provider for `www.rheinmetall.com/<lang>/career/vacancies` — the Nuxt page server-renders its job cards, so plain `?page=N` pagination works over bare HTTP (no XHR API is exposed). Select with `provider: rheinmetall`. |
| Rippling | API | Auto-detects `https://ats.rippling.com/<slug>/jobs` careers pages and reads the public zero-auth board API (`api.rippling.com/platform/api/ats/v1/board/<slug>/jobs`). |
| SAP SuccessFactors | Parser | Reads SF Recruiting Marketing (RMK) career sites — branded boards like `jobs.sap.com`, `jobs.zf.com`, `jobs.schaeffler.com` — via the public no-auth `/tile-search-results/?startrow=N` HTML fragment. Branded hosts carry no "successfactors" string, so select with `provider: successfactors` + `api:` the board origin. |
| Senjob | Parser | Reads the Senegalese board `https://senjob.com/offres-d-emploi.php` (Dakar and the regions) — the project's first African source. Configure with `provider: senjob`; paginates `?page=N` (10 pages by default, raise with `max_pages` up to 50), merges the sticky rows the board repeats on every page, and reads title, place and the hidden ISO publication date. Employer names are absent from the listing rows, so `company` is left empty rather than guessed. `robots.txt` disallows candidate CVs and employer pages; this parser reads neither. If the FIRST listing page still contains postings but parses to none, the provider throws, so a markup change surfaces as a broken board instead of an empty one; a later page that parses to nothing simply ends the pagination. |
| SmartRecruiters | API | Auto-detects SmartRecruiters careers URLs or uses `provider: smartrecruiters` for branded custom domains. |
| softgarden | Parser | Reads the hosted softgarden job widgets at `<tenant>.softgarden.io/<lang>/widgets/jobs` — a server-rendered page listing every posting (no auth, no JS, no pagination). Select with `provider: softgarden`. |
| SolidJobs | API | Auto-detects `https://solid.jobs/public-api/offers/<division>` and reads the public offers API. |
| Teamtailor | RSS | Auto-detects `<slug>.teamtailor.com` career sites and reads the public zero-auth `/jobs.rss` per-tenant feed. For a branded careers domain, set `provider: teamtailor` and it reads `/jobs.rss` off that host. Job links may point at a branded custom domain; location comes from the `tt:` city/country tags, falling back to `Remote` when a posting carries no `tt:city`/`tt:country` but its `remoteStatus` is remote (`fully` or `temporary`). |
| Tencent Careers | API | Auto-detects `https://careers.tencent.com` URLs (host-matched, HTTPS-only) and reads the public zero-auth Query JSON API (zh-CN listings with title, BG, category, JD text, last-update date). Each `keywords:` entry is queried server-side separately and results are deduped; omit `keywords:` to pull the whole board. Paginates up to `max_pages` per keyword (default 20, 100 posts/page). |
| The Hub | API | Reads the board-wide `https://thehub.io/api/v2/jobsandfeatured` JSON feed (Nordic/EU startups). Configure with `provider: thehub`; paginates `?page=N` up to `max_pages` (default 3), then scanner filters apply. Every request also sends `countryCode` (default `EU`, override via a `thehub: { countryCode: ... }` config block) since the API scopes results to the caller's geo-IP when it's omitted. Set `thehub: { includeRemote: true }` to also run a separate `isRemote=true` pass and merge it in — the site's own "remote" filter is a distinct query mode, not combinable with `countryCode`. The v2 payload carries no publication date, so Hub postings have no `postedAt`: date filters (`--since`, `max_age_days`) never exclude them, and they sort last among dated results. |
| The Muse | API | Reads the public `https://www.themuse.com/api/public/jobs?page={n}` JSON feed, fetching all pages sequentially before normalizing. Configure with `provider: themuse` in a `job_boards:` entry. |
| TKMS (thyssenkrupp Marine Systems) | API | Single-employer provider for `jobs.tkmsgroup.com` via the public `POST /api/filter/query` endpoint; the `subclient` and locale come from a config block. Select with `provider: tkms`. |
| VDAB | API | Reads VDAB's public `vindeenjob` search API for Flanders/Belgium roles. Configure with `provider: vdab`; nested `vdab.keywords` is an explicit override, otherwise falls back to `config/profile.yml`'s target roles. Optional `fetchDetails: true` follows bounded public detail JSON calls for descriptions (`detailLimit`, default 25). |
| We Work Remotely | RSS | Reads the public `https://weworkremotely.com/remote-jobs.rss` feed and parses it in-process. |
| Welcome to the Jungle | API | Queries WTTJ's public Algolia search index (`wttj_jobs_production_en`) — the same one the welcometothejungle.com jobs UI calls. The public app id + referer-locked client search key are fetched fresh from `https://www.welcometothejungle.com/api/env` on every run (they rotate), and every Algolia request sends a welcometothejungle.com Referer. The board is global, so an explicit `wttj: { queries: ["…"] }` config block is required (the provider throws without one); optional `max_hits` per query (default 100, cap 200). Salary attaches from `salary_yearly_minimum`/`salary_maximum`; ", Remote" is appended for fulltime-remote postings. Configure with `provider: wttj`. |
| Workable | API | Auto-detects `https://apply.workable.com/<slug>` and reads the public no-auth widget API (`/api/v1/widget/accounts/<slug>?details=true`), which returns the account's full posting list in one request; falls back to the older, 30-row-capped markdown feed (`/<slug>/jobs.md`) only if that request fails. Requests carry browser-like headers, retry transient failures with backoff (giving up early on a long `Retry-After` rather than stall the scan), and are serialized process-wide against the host. |
| Workday | API | Auto-detects `<tenant>.<instance>.myworkdayjobs.com[/<locale>]/<site>` careers URLs and posts to the public CXS jobs endpoint; paginates via offset up to `max_pages` (default 100), warning if a tenant's postings exceed the cap. |
| Working Nomads | API | Reads the board-wide `https://www.workingnomads.com/api/exposed_jobs/` JSON feed, then applies scanner filters. |
| Yourator | API | **operator: 友睿資訊股份有限公司 (Yourator)** — declared per [Source Indexing Policy](../CONTRIBUTING.md#source-indexing-policy) rule 4; the submitting contributor is not affiliated with the board (provenance: the operating entity is named on the site's own [privacy page](https://www.yourator.co/privacy)). Taiwanese job board for startup and digital roles (1,760 listings across 151 employers when sampled on 2026-08-18). Reads the board-wide zero-auth `https://www.yourator.co/api/v4/jobs?page=N` JSON feed (20/page; no key, cookie or `Referer` required). Select with `provider: yourator`. The API exposes no free-text search parameter — `q`/`keyword`/`search`/`term`/`query`/`title` are accepted and silently ignored — and no filter parameter is needed for full coverage, so the provider walks every page until `payload.hasMore` turns false and lets `title_filter` gate the results (rule 5); `max_pages` (default 120) is a safety bound above the observed 88 pages, not a coverage setting. Per rule 2 the emitted URL is each row's `thirdPartyUrl` — the employer's own ATS (teamdoor.io, Greenhouse, Lever, BambooHR, Breezy, self-hosted) — with the board's `utm_*` ad parameters stripped, falling back to the Yourator posting page on the 63.9% of rows that carry none. No absolute timestamp is published (only a relative `lastActiveAt` string), so `postedAt` is always omitted. |

When adding a new provider, add a new non-helper module under `providers/` and
update this table in the same PR.
