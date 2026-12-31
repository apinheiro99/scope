# Pipeline stage contracts (v1.4.0)

<!-- GENERATED from src/lib/pipeline-registry.ts by scripts/gen-pipeline-contract-doc.ts. Do not edit by hand: change the registry and regenerate. A test fails when this file drifts. -->

Origin: Taiga SCOPE Epic #186, Story #189. The component names below are approved and immutable. This is the TARGET contract; the `As-is` column says what the code does today. Nothing here changes runtime behavior.

```
Email Intake and ATS Source Scan -> Unified Intake Queue -> Opportunity Extraction -> Posting Enrichment -> Canonical Postings -> Opportunity Ranking
ATS Source Discovery (independent): Canonical Postings signals -> Discovery -> enabled sources -> ATS Source Scan
```

## Stages

| Id | Component | Role | As-is |
|---|---|---|---|
| `email-intake` | Email Intake | Reads Gmail and delivers intake envelopes. | src/gmail-intake.ts reads Gmail, decodes each message and enqueues one envelope per message (Story #191); extraction runs behind the queue. |
| `ats-source-scan` | ATS Source Scan | Queries known sources and delivers intake envelopes. | scan.ts (portals.yml + sources) fetches each source and enqueues one envelope per source per run (Story #192); the legacy filters then run behind the queue. scan-ats-full.ts is a separate vacancy sweep (Explorer / manual, not scheduled since Story #196): it fetches, filters, dedups and persists inline (appendToPipeline) and creates no sources. |
| `unified-intake-queue` | Unified Intake Queue | Contract plus persistent storage (a NEW clean table) between collectors and extraction. | Table intake_items and src/intake-queue-store.ts exist (Story #190); Email Intake writes to it (Story #191) and Opportunity Extraction claims its email items; ATS Source Scan writes to it (Story #192) and Opportunity Extraction claims its own run's ats items (Story #193, Issue #242). The pending/processed/expired lifecycle is postings.queue_state and the dedup guard is Posting Enrichment over posting_sources (Story #254 retired the legacy pool). |
| `opportunity-extraction` | Opportunity Extraction | Selects adapters and turns one payload into zero or N opportunities. | Adapter dispatch in src/opportunity-extraction.ts selects by source kind and then provider/sender and emits zero or N opportunities with per-link position and per-field reliability. Email adapters include gmail-generic and the tested MyJobHelper digest adapter (enabled by canonical Gmail-intake config); ATS envelopes wrap output from the versioned provider layer under providers/. Posting Enrichment is the canonical downstream identity/dedup sink. |
| `posting-enrichment` | Posting Enrichment | Resolves links, completes data, reconciles identity and strong dedup. | src/posting-enrichment.ts (Story #194): link resolution (src/link-resolution.ts), one canonicalizer (src/posting-identity.ts) and one transactional identity decision (created \| merged \| duplicate \| ambiguous \| blocked \| unresolved); replaces the Gmail appendPending and the scan appendToPipeline sinks. Tracker src/postings/url-key.mjs and the ranking key stay outside (Issue #243). |
| `canonical-postings` | Canonical Postings | The persistent structured model: postings, posting_sources, posting_snapshots, posting_facts. | Exists (ADR-0013); best-aligned block. |
| `opportunity-ranking` | Opportunity Ranking | Scores postings and serves them through API/UI. | src/opportunity-ranking.ts matches every eligible posting that has facts text with the active resume and stores the percentage in posting_matches; GET /ranking serves the read model; postings are served by the S02 read API. |
| `ats-source-discovery` | ATS Source Discovery | Runs independently: Canonical Postings signals feed it; newly enabled sources feed ATS Source Scan. Never blocks the funnel. | Implemented (Story #196): src/ats-source-discovery.ts reads Canonical Postings signals (and operator-invoked seeds), records candidate boards in sources as proposed with provenance, and keeps its own persisted runs (discovery_runs). The scheduler 'discovery' runs it; promotion to enabled is an explicit command. discover-ats.ts stays the manual name resolver. |

## Shared vocabulary

Unit-of-work status, used by every stage: `pending`, `running`, `success`, `partial`, `failed`, `retry`.

Every arrow defines the same seven facets: `envelope`, `identity`, `payload`, `status`, `handoff`, `errors`, `idempotency`.

## Arrows

### A1: Email Intake -> Unified Intake Queue

| Facet | Contract |
|---|---|
| envelope | source_kind ('email' \| 'ats') and collector name+version, collected_at, optional origin_timestamp; provider_hint (ATS provider id or sender domain/label) kept for adapter selection. Provenance is never dropped or hidden. |
| identity | origin_ref = Gmail message_id (+ link index when one message yields several items). Unique on (source_kind, origin_ref). |
| payload | Message body/links by value or payload_ref + content_type + payload_hash. Large bodies by reference to a snapshot row, never duplicated. Collector company/title are hints flagged unverified, never verbatim facts. |
| status | Enqueue creates the item as 'pending'. The collector never writes a later status. |
| handoff | One transaction commits every item of a message; only then is the message id added to the processed set (delivery confirmation). |
| errors | Collector failures stay in the collector (scheduler_occurrences.failure_class). A rejected enqueue is a failed delivery: the collector must not mark its own checkpoint (e.g. a Gmail message id) as processed. |
| idempotency | Re-collection of the same (source_kind, origin_ref) is a no-op that returns the existing item. |
| implemented by | Queue table and store implemented (Story #190, migration v21); Email Intake enqueues one envelope per Gmail message and checkpoints it only after the queue confirmed the commit (Story #191). |

### A2: ATS Source Scan -> Unified Intake Queue

| Facet | Contract |
|---|---|
| envelope | source_kind ('email' \| 'ats') and collector name+version, collected_at, optional origin_timestamp; provider_hint (ATS provider id or sender domain/label) kept for adapter selection. Provenance is never dropped or hidden. |
| identity | origin_ref = (provider, source_job_id) or canonical_url when the provider has no job id. Unique on (source_kind, origin_ref). |
| payload | Raw provider payload (offer JSON) by value or payload_ref + content_type + payload_hash. Whether the 76 providers keep fetch+parse whole is an open PO/Story #193 decision; the envelope is identical either way. |
| status | Enqueue creates the item as 'pending'. The collector never writes a later status. |
| handoff | One transaction per fetched batch commits its items; scan checkpoints (source last_scan_at, scan_runs) advance only after the commit. |
| errors | Collector failures stay in the collector (scheduler_occurrences.failure_class). A rejected enqueue is a failed delivery: the collector must not mark its own checkpoint (e.g. a Gmail message id) as processed. |
| idempotency | Same key rule as A1: re-scanning an unchanged offer enqueues nothing new. |
| implemented by | Queue table and store implemented (Story #190); ATS Source Scan enqueues one envelope per scanned source per run (Story #192). |

### A3: Unified Intake Queue -> Opportunity Extraction

| Facet | Contract |
|---|---|
| envelope | The queue row itself: intake_id, source_kind, provider_hint, collector, collected_at, attempts, next_attempt_at. |
| identity | intake_id. Extraction never needs the collector's code or raw source (Gmail, ATS) again. |
| payload | payload or payload_ref + content_type + payload_hash. Payload is retained until every downstream stage confirms (Epic #186 invariant 5), then for the bootstrap-owned intake_payload_retention_days (PO decision, 30 days, Story #197); afterwards only the key and payload_hash remain. |
| status | Extraction claims 'pending' or 'retry' items -> 'running' -> 'success' \| 'partial' \| 'failed' \| 'retry'. |
| handoff | Extraction commits its opportunities and the item's new status in ONE transaction; the claim carries a lease so a crash returns the item to 'retry'. |
| errors | Each error carries {class, retryable, message, stage}. Transient (network, lock) -> 'retry' with backoff and attempts+1; permanent -> 'failed' with the reason kept on the row. |
| idempotency | Opportunities are unique on (intake_id, ordinal). Re-extracting an item replaces its opportunities atomically, never appends. |
| implemented by | Queue table, claim with lease and guarded completion implemented (Story #190); Opportunity Extraction (Story #193) consumes both kinds through the adapter registry; the ATS consumer is run-scoped and closes envelopes stranded by another run as failed (Issue #242). |

### A4: Opportunity Extraction -> Posting Enrichment

| Facet | Contract |
|---|---|
| envelope | intake_id + ordinal, adapter id + version, source_kind, provider_hint. |
| identity | (intake_id, ordinal). Natural identity (source_job_id, resolved URL) is Enrichment's job, not Extraction's. |
| payload | Per opportunity: raw extracted url (unresolved), title, company, location, description?, source_job_id?, posted_at?, with per-field confidence/extraction_method (posting_facts vocabulary). |
| status | extraction_status ok \| partial \| unrecognized, mapped to item status success \| partial \| success-with-zero-opportunities (an unrecognized message is not retried forever; Health shows it). |
| handoff | Enrichment reads opportunities committed by Extraction; a digest yields N opportunities from one intake item (the structural fix for Issues #179/#180, not applied here). |
| errors | A bad opportunity does not fail its siblings: it is marked partial with the reason; the item completes. |
| idempotency | Unique (intake_id, ordinal) + adapter version, so a newer adapter can re-extract the same item deterministically. |
| implemented by | Output contract implemented in memory (Story #193): per-link position (intakeId + linkIndex) and per-field reliability. The persisted (intake_id, ordinal) form is not stored yet: opportunities are consumed by the legacy sinks until Posting Enrichment (Story #194). |

### A5: Posting Enrichment -> Canonical Postings

| Facet | Contract |
|---|---|
| envelope | The opportunity's provenance (source_kind, provider, collector) is copied onto posting_sources; nothing is hidden by merging. |
| identity | posting_id decision recorded as an event: created \| merged \| duplicate \| ambiguous \| blocked \| unresolved. Strong dedup only (canonical URL, provider job id); never title or company; a blocked link (401/403/429, login wall, captcha) never proves identity; 'ambiguous' is representable and is never guessed (Epic #186, ADR-0047). |
| payload | posting_sources row (provider, source_job_id/namespace, resolved canonical_url, first/last seen), snapshot ref, facts. |
| status | Opportunity enriched = rows committed; the intake item becomes 'success' only when every opportunity of it is enriched. |
| handoff | Rows and the dedup outcome commit in ONE transaction with the item/opportunity status. |
| errors | Unresolved link -> rejected, event only; blocked link (403/429/login wall/captcha) -> kept as a blocked stub and the item goes to posting-owned 'retry' (link_blocked) with its own next-at; no provider-wide timing hold is created; the stub is upgraded in place when it resolves; ambiguous -> item 'partial' (identity_ambiguous). |
| idempotency | Unique source identity (provider, id_namespace, source_job_id) / canonical_url once verified (Story #194); re-running adds 0 rows. |
| implemented by | Implemented (Story #194, migration v22): src/posting-enrichment.ts, src/link-resolution.ts, src/posting-identity.ts; both collectors reach the same decision; posting_sources carries intake_id/link_index. |

### A6: Canonical Postings -> Opportunity Ranking

| Facet | Contract |
|---|---|
| envelope | Postings with latest facts, liveness and application status; provenance available through posting_sources. |
| identity | posting_id x resume version. |
| payload | Read-only: ranking reads Canonical Postings, it does not copy them. |
| status | A scoring run is a unit of work with the stage status vocabulary; the served result is the stored match with the active resume (one row per posting x resume version). |
| handoff | Pool membership comes from persistent posting attributes (a posting with facts text; liveness and application status only deprioritise), not from the queue lifecycle (postings.queue_state). |
| errors | A posting with too few recognised requirements is stored as not_enough_data, without a percentage; a run without an active resume fails. |
| idempotency | A run computes only matches that are missing or were computed with another algorithm version or older posting facts; running it again writes nothing. |
| implemented by | Implemented (migration 82): src/opportunity-ranking.ts, src/resume-match/, src/ranking-policy.ts, src/lib/read/ranking.ts, GET /ranking. posting_scores and scoring_runs keep the former 0-5 scores as closed history. |

### A7: Canonical Postings -> ATS Source Discovery

| Facet | Contract |
|---|---|
| envelope | Signals only: posting_sources URLs observed in Canonical Postings, resolved to a provider and board endpoint by the shared provider detect(). Seeds (yc, a16z) are operator-invoked and enter only as probe-confirmed boards. |
| identity | Source identity in the sources registry (company + provider + board endpoint). |
| payload | Read-only signal reader; no payload is moved. |
| status | Discovery has its own scheduler occurrence and its own persisted run (discovery_runs: running \| success \| partial \| failed); it never appears in the funnel's item statuses. |
| handoff | None blocking: discovery reads whatever is committed and never holds a lock the funnel needs. |
| errors | A discovery failure never stops intake, extraction, enrichment or ranking. |
| idempotency | Proposing on the source identity; a repeated signal updates last_seen_at, creates nothing and never changes the status or the provenance of an existing row. |
| implemented by | Implemented (Story #196, migration v24): src/ats-source-discovery.ts + src/source-discovery-store.ts; GET /sources and GET /sources/candidates show the result. |

### A8: ATS Source Discovery -> ATS Source Scan

| Facet | Contract |
|---|---|
| envelope | A source row with discovery_method, discovery_signal/discovery_evidence (provenance) and, once a live probe succeeded, confirmed_at/confirmation_evidence. |
| identity | The sources row. Promotion proposed -> enabled is explicit; nothing silently enables a source. |
| payload | The source registry is the single list of what to scan (portals.yml tracked_companies is absorbed later). |
| status | sources.registry_status: proposed \| enabled \| unsupported \| disabled. Promotion rule: proposed + known provider + endpoint + live confirmation -> enabled, by the explicit command only (never the scheduler). A found URL is never confirmation; unknown or unconfirmed sources are refused with a reason. |
| handoff | ATS Source Scan reads registry_status = 'enabled' at the start of its run. |
| errors | A source that fails scans is recorded in sources.scan_status / source_health_events and does not affect other sources. |
| idempotency | Enabling an already-enabled source is a no-op. |
| implemented by | Implemented (Story #196, migration v24): promoteSource in src/source-discovery-store.ts (CLI: node src/ats-source-discovery.ts promote <id>); scan.ts reads registry_status = 'enabled'. Absorbing portals.yml tracked_companies is still later. |

## Scheduler jobs

| Job key (persisted) | UI label today | Runs today | Target stage | Unit | Log file |
|---|---|---|---|---|---|
| `gmail-intake` | Email intake | Email Intake (`src/gmail-intake.ts`) | Email Intake | `scope-gmail-intake.service` | `gmail-intake-scheduler-YYYY-MM-DD.jsonl` |
| `scan` | ATS Source Scan | ATS Source Scan (`src/scan/legacy-scan.ts`) | ATS Source Scan | `scope-scan.service` | `scan-scheduler-YYYY-MM-DD.jsonl` |
| `rank` | Opportunity Ranking | Opportunity Ranking (`src/opportunity-ranking.ts`) | Opportunity Ranking | `scope-rank.service` | `rank-scheduler-YYYY-MM-DD.jsonl` |
| `discovery` | ATS Source Discovery | ATS Source Discovery (`src/ats-source-discovery.ts`) | ATS Source Discovery | `scope-discovery.service` | `discovery-scheduler-YYYY-MM-DD.jsonl` |

## Persisted-key checklist

Nothing is renamed by Story #189. This is the checklist a future rename must cover with one controlled migration.

| Where it is stored | Keys today | Rename policy |
|---|---|---|
| scheduler_jobs.job_key (seeded by migration v15) | `gmail-intake`, `scan`, `rank`, `discovery` | Migration renames rows in place; schedulers and API switch in the same release. |
| scheduler_occurrences.job_key (UNIQUE with scheduled_for; 14-day retention) | `gmail-intake`, `scan`, `rank`, `discovery` | Same migration as scheduler_jobs; the UNIQUE claim must never see both spellings. |
| runtime_settings (Gmail-only knobs, retention settings, namespaced keys) | `email_lookback_days`, `gmail_intake.last_run_iso`, `gmail_intake.filing_status`, `concurrency`, `scheduler_occurrences_retention_days`, `intake_payload_retention_days`, `tracker.header_line`, `tracker.md_sha256` | Only the gmail_intake.* keys follow an Email Intake rename; they are read by Gmail code and Health, so rename with read-compat. |
| API route /schedulers/:name and openapi.json (SchedulerName) | `gmail-intake`, `scan`, `rank`, `discovery` | Rename the route and every caller (web, API, openapi) in the same change; the old name is not accepted. |
| production services (`deploy/prod/compose.yaml`) | `gmail-intake`, `scan`, `rank`, `discovery` | Rename the service, its container and its log service name (`scope-<key>.service`) in the same release. |
| scheduler log files and logger components | `gmail-intake-scheduler-YYYY-MM-DD.jsonl`, `scan-scheduler-YYYY-MM-DD.jsonl`, `rank-scheduler-YYYY-MM-DD.jsonl`, `discovery-scheduler-YYYY-MM-DD.jsonl` | Health log viewer reads the component day files; the legacy .log names are gone (Taiga Story #325). |
| web monitored-systems registry ids (/health?issue= anchors) | `email-intake`, `scan`, `rank`, `discovery` | Rename the id and every /health?issue= link in the same change; no redirect from the old id. |
