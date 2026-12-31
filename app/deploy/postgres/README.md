# Local PostgreSQL + pgvector for SCOPE

Development database for the development host only (production uses `../prod`). The database is local-only and its Docker named volume lives under Docker's local storage, never under `/scope` (the NAS/NFS source tree).

```bash
./scripts/postgres/local-postgres.sh init
./scripts/postgres/local-postgres.sh up
./scripts/postgres/local-postgres.sh health
```

Secrets are generated into `${SCOPE_POSTGRES_CONFIG_DIR:-$HOME/.config/scope-postgres}/env` with mode `0600`; the script never prints them. `SCOPE_DATABASE_URL` in that file is the one runtime selector for SCOPE services. The image, port, container name, database/user and volume can all be overridden through environment variables before `init`.

The compose file contains only the PostgreSQL service. The SCOPE application runs from `../prod`; its old user units on the development host are disabled.
