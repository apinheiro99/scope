# Delivery

## The three pipelines

| Push to | What runs |
|---|---|
| a work branch | validation: public release check, lint, types, tests |
| `main` | validation (reused when an identical tree already passed), one image build, staging, browser tests on staging, release tag, GitHub, production |
| `staging` | the same as `main` up to the browser tests on staging, and stops there |

The image is built once and named by digest: production runs the bytes that were tested on staging. A release is a tag `vYYYY.MM.NNNNNN`.

To test a branch on staging: `git push --force origin <branch>:staging`. A migration that will not reach `main` is discarded with the manual job `Reset Staging`, followed by a retry of `Deploy Staging`.

## The stack

| Container | Role |
|---|---|
| `scope` | web, API, MCP, onboarding and the Gmail, discovery, scan and rank schedulers, under supervisord |
| `scope-postgres` | the database |
| `scope-tunnel` | the MCP tunnel; only where `/projects/scope-private/tunnel` exists, so not on staging |

One image and one supervisor, because all processes share the code, the version and the data folder and are always released together. supervisord is a packaged program with restart, ordered stop and a status command, so SCOPE owns only a configuration file. The price: the processes share memory and restart together at a deploy. The container is healthy when every process is running and the three servers answer.

Everything persistent is in `/projects/scope-private`: `.env`, `postgres/`, `personal/` (profile, portals, CV), `data/`, `reports/`, `output/`, `secrets/`, `logs/`, `backups/`, `tunnel/`.

The panel answers `/api` only to the host names in `SCOPE_WEB_HOSTS` of `.env`, written at the first install with the names of the server. A reverse proxy that serves it under another name needs that name added there, followed by a deploy.

A deploy dumps the database, updates the schema, starts the new version and waits for it to be healthy; otherwise the previous version comes back. Migrations only expand the schema, which is what lets `Rollback Production` run the previous image.

## Staging

Staging holds only invented data, written by `app/src/staging-seed.ts` after each deploy: postings, companies, email items, applications and scores computed by the real ranking. The seed refuses a database with postings it did not create. The schedulers start switched off, so the browser tests in `app/tests/staging` see the same data every time.

## GitHub

GitHub receives one commit without parents, with the released tree, and one tag; each release replaces the previous one. The job exists only when `PUBLISH_GITHUB` is `true`, and waits for the Public Release Check of the same commit.

## GitLab variables

| Variable | Meaning |
|---|---|
| `STAGING_HOST`, `STAGING_KNOWN_HOSTS` | staging and its pinned host key |
| `PROD_HOST`, `PROD_KNOWN_HOSTS` | the same for production; **where `PROD_HOST` is set, a push to `main` deploys to production** |
| `DEPLOY_USER`, `DEPLOY_SSH_KEY_B64` | deploy account |
| `GITHUB_REPOSITORY`, `GITHUB_SSH_KEY_B64` | publication target and key |
| `PUBLISH_GITHUB` | `true` turns the publication on |

They are protected variables, so the branch `staging` must be a protected branch that accepts force push.

## Publishing and versions

A version exists only after a merge into `main`: the `Release Tag` job creates it once `E2E Staging` passes, and the application shows it. Work branches and `staging` create no version.

To publish, open a merge request from the work branch to `main` and set auto-merge with the expected source SHA (GitLab MCP: `create_merge_request`, then `set_merge_request_auto_merge`). GitLab merges when the branch pipeline is green and removes the source branch. That merge deploys to production.

## Local clones

The development machine runs `git-sync` from a systemd timer (`git-sync.timer`, every 30 s), shared by all projects and installed outside this repository. It fetches with prune, brings and removes tags, fast-forwards `main`, and deletes a local branch only when GitLab removed it and all its commits are in `main`. It skips a repository in the middle of a merge or rebase. If the checked out branch is one of those deleted and no tracked file is modified, it switches that folder to `main`. Do not add another fetch timer or editor auto-fetch.
