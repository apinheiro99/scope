# The one SCOPE image: supervisord runs the API, the web dashboard, the MCP server and every worker (supervisord.conf).
# The Playwright base brings the Chromium that onboarding and extraction use. Personal data and secrets live outside, under /projects/scope-private.
FROM mcr.microsoft.com/playwright:v1.62.1-noble
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl poppler-utils fonts-noto-cjk supervisor xvfb
# pg_dump and pg_restore of the server's major version, for the scheduled backups.
RUN install -d /etc/apt/keyrings && curl -fsSL --retry 5 --retry-all-errors https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /etc/apt/keyrings/postgresql.asc \
 && . /etc/os-release && echo "deb [signed-by=/etc/apt/keyrings/postgresql.asc] https://apt.postgresql.org/pub/repos/apt $VERSION_CODENAME-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-19 && rm -rf /var/lib/apt/lists/*
# The agents the owner can select on the Config page. No credential is in the image: he signs in once inside the
# container, and compose.yaml keeps those two folders outside it.
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0
ENV CLAUDE_CONFIG_DIR=/root/.claude DISABLE_AUTOUPDATER=1
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY web/package.json web/package-lock.json web/
RUN npm ci --prefix web --include=dev --no-audit --no-fund
# The panel browser (src/browser) is Google Chrome on a virtual screen, run by a user that owns nothing but its profile.
RUN npx playwright install chrome && rm -rf /var/lib/apt/lists/*
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin scope-browser && install -d -m 1777 /tmp/.X11-unix
COPY . .
ARG BUILD_COMMIT=dev
# The API address of the web proxy is fixed at build time (Next rewrites).
RUN mkdir -p web/public && echo -n "$BUILD_COMMIT" > web/public/build.txt && npm run build --prefix web
# How the processes find each other inside the container; only the web and the MCP listen outside it.
ENV OBSERVABILITY_API_HOST=127.0.0.1 OBSERVABILITY_API_PORT=4310 OBSERVABILITY_API_INTERNAL_URL=http://127.0.0.1:4310 \
    SCOPE_MCP_HOST=0.0.0.0 SCOPE_MCP_PORT=8831 SCOPE_MCP_API_URL=http://127.0.0.1:4310 SCOPE_LOG_STDOUT=1
COPY deploy/prod/supervisord.conf /etc/supervisor/supervisord.conf
EXPOSE 3000 8831
# Healthy = every process is RUNNING and the three servers answer (the MCP refuses an anonymous call, which is an answer).
HEALTHCHECK --interval=10s --timeout=9s --start-period=60s --retries=6 \
  CMD supervisorctl status >/dev/null && curl -fsS -o /dev/null http://127.0.0.1:4310/health && curl -fsS -o /dev/null http://127.0.0.1:3000/build.txt && curl -sS -o /dev/null http://127.0.0.1:8831/mcp
CMD ["supervisord", "-c", "/etc/supervisor/supervisord.conf"]
