<div align="center">

<img src="docs/images/banner.png" alt="SCOPE: Search and Classification of Opportunities for Professional Employment" width="100%">

# SCOPE

### Search and Classification of Opportunities for Professional Employment

**A self-hosted platform that finds job openings around the clock, scores each one against your CV, and shows you why.**

[![TypeScript](https://img.shields.io/badge/TypeScript-Node.js_24-3178c6?logo=typescript&logoColor=white)](app/package.json)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs&logoColor=white)](app/web)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-19_+_pgvector-4169e1?logo=postgresql&logoColor=white)](app/db/postgres/schema.sql)
[![Playwright](https://img.shields.io/badge/Playwright-browser_+_E2E-2ead33?logo=playwright&logoColor=white)](app/tests/staging)
[![MCP](https://img.shields.io/badge/MCP-default--deny-8a2be2)](app/src/scope-mcp/route-exposure.ts)
[![License: MIT](https://img.shields.io/badge/License-MIT-green)](LICENSE)

[See it](#see-it) · [What it does](#what-it-does) · [Engineering](#engineering-highlights) · [Architecture](#architecture) · [Install](#install) · [Guides](#guides)

</div>

> **Install it with your AI agent.** Copy [one prompt](#install-with-an-ai-agent) into Claude Code, Codex, Gemini CLI or another coding agent. It installs SCOPE, checks that it works, and helps you set it up.

---

Looking for a job is a data problem wearing a suit. The same opening shows up on five sites under three titles, alerts pile up in the inbox, boards break without telling anyone, and half of what is left does not fit.

SCOPE treats it as an operations problem. It scans career sites, reads your job alerts, merges the copies, and scores what is left against your CV. Then it gives you a short list with the reasons attached.

On the installation in these screenshots, **6,501 source links came down to 1,958 distinct postings, and 33 of them match the CV at 80% or more.** The collecting, merging and scoring used no AI call.

## See it

Real screens from a running installation. Personal details are blurred.

**Every match, best first.** Filter by age, level, location or score, and open the original posting in one click.

![The Pipeline screen, filtered to matches of 80% or more and sorted by score](docs/images/pipeline.png)

**A score with its reasons.** Four separate parts, then the requirements your CV covers and the ones it is missing.

![A posting with an 87% match, split into requirements, role, seniority and location](docs/images/posting-match.png)

**What is new since you last looked.**

![The Today screen with this week's new matches](docs/images/today.png)

**A pipeline you can watch.** What came in, what each worker did last, and when it runs next.

![The Observability overview, with the job flow of the last 24 hours and the workers table](docs/images/observability.png)

<details>
<summary><b>Health of each of the eight pipeline stages</b></summary>
<br>

![The Health screen, with the counters of all eight pipeline stages](docs/images/health.png)

</details>

## What it does

| | |
|---|---|
| **Collects** | Scans company career sites and applicant tracking systems through 80+ provider modules, and reads job alerts from Gmail every 10 minutes, day and night |
| **Cleans** | Merges the same opening seen in several places, follows redirects to the real page, fetches the full description, notices when a posting closes |
| **Ranks** | Compares each posting with your active CV on your own server and shows a percentage, with the requirements matched and missing |
| **Evaluates** | Hands deeper work to the AI tool you already use: a written fit report, a tailored CV in PDF, research on a posting |
| **Tracks** | Applications, statuses, follow-ups and analytics |
| **Shows its work** | Workers, schedules, queues, failures, logs, backups and restores, all in the panel |

**SCOPE never submits an application.** It can read an application form and suggest answers from your CV; the final click is always yours.

## Engineering highlights

What I would point at in a code review:

- **AI only where it earns its cost.** Scanning, extraction, deduplication and ranking are ordinary, testable code. Models are kept for judgement and for writing, so the pipeline keeps running with no AI connected at all.
- **A score that can be argued with.** Requirements weigh 55, role 25, seniority 10 and location 10, in [one pure, deterministic module](app/src/resume-match/matcher.ts). What a posting does not state is left out of the average, never counted as zero. A posting that states fewer than four recognizable requirements says "not enough data" instead of inventing a number.
- **Crash-safe intake.** Every source writes to one idempotent queue, and a checkpoint moves only after the data is committed. A crash repeats work; it does not lose or duplicate it.
- **A polite retrieval ladder.** [Provider API, plain HTTP, then real browsers](app/src/retrieval-ladder.ts), with an explicit outcome at the end. Per-host pacing, `Retry-After`, and an identity check that the page is really the posting asked for.
- **New sources are proven before they are trusted.** Onboarding a site produces an immutable, fingerprinted strategy version that is tested before it can feed the pipeline.
- **An agent interface that is closed by default.** The MCP server only exposes routes listed in an [explicit permission matrix](app/src/scope-mcp/route-exposure.ts), and a parity test fails when a new API route has no decision. Database restore and Gmail consent are out of reach for agents.
- **One browser, shared by a person and an agent.** Chrome runs in the server under its own unprivileged user, and you watch and use the same window from the panel. The agent steps aside while you are active, asks for you at a sign-in or CAPTCHA, and has no tool to submit a form, fill a password or run a script.
- **Secrets as a design concern.** Gmail credentials are sealed with AES-256-GCM envelope encryption. The repository is scanned for private material on every push.
- **Build once, prove, then promote.** The image tested on staging is the same digest that reaches production. A failed deploy returns to the previous version by itself.

## Architecture

```mermaid
flowchart LR
    subgraph Sources
        ATS["Career sites and ATS"]
        MAIL["Gmail job alerts"]
    end

    subgraph Pipeline["Deterministic pipeline (no AI)"]
        direction LR
        SCAN["ATS source scan"]
        INTAKE["Email intake"]
        QUEUE[["Unified intake queue"]]
        EXTRACT["Opportunity extraction"]
        ENRICH["Posting enrichment"]
        POSTINGS[("Canonical postings<br/>PostgreSQL")]
        RANK["Opportunity ranking"]
        SCAN --> QUEUE
        INTAKE --> QUEUE
        QUEUE --> EXTRACT --> ENRICH --> POSTINGS --> RANK
    end

    ATS --> SCAN
    MAIL --> INTAKE
    ATS -. "discovery proposes new sources" .-> SCAN

    RANK --> API["Fastify API"]
    API <--> WEB["Next.js panel"]
    API <--> MCP["MCP server<br/>default-deny matrix"]
    API <--> JOBS[["AI job queue"]]
    CHROME["Shared Chrome"] <--> API

    YOU(("You")) <--> WEB
    CLI["Claude Code or Codex<br/>in the container"] <--> JOBS
    GPT["ChatGPT"] <-- "Secure MCP Tunnel<br/>(outbound only)" --> MCP
```

Two containers do the work: `scope` (API, panel, MCP server, browser and workers under `supervisord`) and `scope-postgres`. The optional ChatGPT tunnel is a third. The processes share one version and one data folder and are always released together, so splitting them further would add moving parts without adding independence.

**Read more:** [architecture and operations](app/docs/ARCHITECTURE.md) · [pipeline stage contracts](app/docs/PIPELINE_STAGE_CONTRACTS.md), generated from the code · [delivery](knowledge-base/DELIVERY.md)

### Stack

| Layer | Choice |
|---|---|
| Language | TypeScript on Node.js 24 |
| API and contracts | Fastify 5, zod |
| Panel | Next.js 16, React 19, Tailwind CSS 4 |
| Data | PostgreSQL 19 with pgvector |
| Browsers | Playwright, Google Chrome |
| Agents | Model Context Protocol over Streamable HTTP; Claude Code, Codex, ChatGPT |
| Delivery | Docker Compose, GitLab CI/CD |

## Delivery

```mermaid
flowchart LR
    PUSH["Push"] --> CHECK["Private-material scan<br/>lint · types · tests"]
    CHECK --> IMAGE["Build the image once"]
    IMAGE --> STAGING["Deploy to staging<br/>invented data"]
    STAGING --> E2E["Browser tests"]
    E2E --> TAG["Release tag"]
    TAG --> PROD["Production<br/>dump · deploy · health check"]
    TAG --> GITHUB["GitHub snapshot"]
    PROD -. "unhealthy" .-> BACK["Previous version returns"]
```

Around 590 test files cover the pipeline, the providers, the API, the panel and the deploy scripts themselves. Staging only ever holds invented data. This repository is the published snapshot of the latest release, which is why it shows a single commit.

## Install

You need a **Debian or Ubuntu** server (x86-64) with `git`, root access and internet access. Everything else is installed for you. The image contains browsers, so allow several gigabytes of disk and several minutes for the first build.

```bash
git clone https://github.com/apinheiro99/scope scope
cd scope
sudo ./install.sh
```

The script installs Docker if it is missing, generates random internal passwords, builds the image, starts SCOPE, waits until it is healthy and prints the address of the panel (port `8830`). **No account, API key or credential is needed.**

> [!IMPORTANT]
> The panel has no login screen. Keep it on a trusted network or behind a VPN or an authenticating proxy, and never publish ports `8830` and `8831` to the internet.

A new installation starts with its workers **switched off**, so nothing is collected before you have described what you want. Follow [Setup](docs/SETUP.md) next: profile, CV, sources, then the switches.

**Updating means a fresh clone:** each release replaces the repository history, so `git pull` does not work. Move the old folder aside, clone again and run `sudo ./install.sh` ([Setup, Update](docs/SETUP.md#8-update)). Your data is in `/projects/scope-private`, outside the repository, and is kept.

## Install with an AI agent

Copy this into **Claude Code, Codex, Gemini CLI**, GitHub Copilot CLI or any agent that can run commands on the server. It installs SCOPE by itself and stops only where a human is really needed.

```text
Install SCOPE on this machine and help me set it up.
Repository: https://github.com/apinheiro99/scope

RULES
- Read README.md, install.sh and docs/SETUP.md in the repository before you run anything.
- Never print, log, commit or send me passwords, tokens or keys. Never ask me to paste one in this chat.
- /projects/scope-private is my private data. If it exists, reuse it: do not delete, overwrite or show its contents.
- Do not open firewall ports or expose anything to the internet.
- Ask me only for a decision or an action that only I can do. If a step fails, show me the error, find the cause and fix it before you go on.

PART 1 - BASE INSTALL (needs no account, key or credential; do not ask me for any)
1. Check: Debian or Ubuntu, x86-64, git, root or sudo, internet access, ports 8830 and 8831 free, free disk space. Tell me what is missing.
2. Clone the repository, or use the clone that is already here. To update an existing clone, move it aside and clone again (never git pull: each release replaces the history).
3. Run: sudo ./install.sh   (the first build takes several minutes; use a long timeout or run it in the background)
4. Verify, and do not say it works before all of these pass:
   - sudo docker ps shows scope and scope-postgres as healthy
   - sudo docker exec scope supervisorctl status shows every process RUNNING
   - curl -fsS http://127.0.0.1:8830/build.txt answers
   - curl -fsS http://127.0.0.1:8831/health answers
5. Give me the address of the panel. If I will open it by another name or IP, follow "Opening the panel under another name" in docs/SETUP.md.

PART 2 - MY PROFILE (docs/SETUP.md)
6. Ask me for my target roles, locations, work authorization and CV, a few questions at a time. Write the profile, the sources file and the CV as the guide says, then validate the sources file.
7. Tell me which worker switches to turn on in the panel, and wait for me to do it.

PART 3 - OPTIONAL (ask me about each one; skip what I do not want)
8. AI tool: docs/SETUP.md, "Choose the AI tool". Pause while I sign in.
9. Gmail job alerts: docs/GMAIL.md. Guide me one screen at a time and pause: only I can use the Google console and give consent. I will save the client file on the server myself.
10. ChatGPT: docs/CHATGPT.md. Guide me and pause: only I can create the tunnel and its key and add the connector. I will write the key into its file myself.

Finish with a short summary: what is running, what is on, what was skipped, and how to update and back up.
```

## Guides

| Guide | What it teaches |
|---|---|
| [Setup](docs/SETUP.md) | Profile, CV, job sources, workers, choosing the AI tool, running, updating, backup and restore, problems |
| [Connect Gmail](docs/GMAIL.md) | Google Cloud project, consent, client, authorizing, and renewing when access expires |
| [Connect ChatGPT](docs/CHATGPT.md) | Creating the tunnel and its key, running it, adding it in ChatGPT, testing. Also: other MCP clients |

## Repository layout

```text
install.sh            one-command install and update
docs/                 user guides
app/src/              pipeline, API, MCP server, schedulers, browser
app/providers/        job-board and ATS modules
app/web/              Next.js panel
app/db/postgres/      schema and seeds
app/modes/            instructions the AI tools follow
app/tests/            test suite, including staging browser tests
app/deploy/prod/      Dockerfile, Compose files, host preparation
tools/ci/             pipeline scripts: public-surface scan, deploy, publish
knowledge-base/       delivery and operations notes
```

## Honest limits

- It is a single-user system. There are no accounts or roles.
- The assistant's shared browser and the application-form reader are still two separate browsers, so a sign-in made in the panel browser does not carry over to the form reader.
- Sites that refuse automated access are reported as such. SCOPE does not try to defeat a CAPTCHA.
- The match percentage compares what a posting says with what a CV says. It does not predict an interview.

## Why I built it

I wanted my own job search to run like a system I would be proud to operate: observable, recoverable, honest about what it does not know, and with AI agents as supervised colleagues instead of a magic box. SCOPE is that system, and also where I practise agentic software delivery end to end: product, data pipeline, interface, security and release engineering.

**Built and maintained by [André Pinheiro](https://github.com/apinheiro99).** If SCOPE is useful to you, a star helps other people find it.

## License

Released under the [MIT License](LICENSE); the copyright notices are in that file.
