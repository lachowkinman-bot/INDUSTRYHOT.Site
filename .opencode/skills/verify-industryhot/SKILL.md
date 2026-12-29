---
name: verify-industryhot
description: Launch and drive the IndustryHot site locally (SSR web + api + isolated PostgreSQL) to verify user-facing behavior and capture evidence. Use for acceptance of UI, admin, API and module changes; never for pure unit tests.
---

# Verify IndustryHot

The site is a Node 24 TypeScript app: api (`apps/api/src/main.ts`), web SSR (`apps/web/server.ts`, after `npm run build -w @aihot/web`) and PostgreSQL. This skill starts an isolated PostgreSQL container and local api/web processes, drives the real HTTP surface, and saves evidence.

## Launch

From the repository root:

```powershell
node .opencode/skills/verify-industryhot/scripts/launch.mjs
```

It creates a unique PostgreSQL container (`industryhot-verify-pg-<run>`), runs migrations and seed against it (the seed syncs the source-eval baseline packs), starts api and web on random free localhost ports, and writes the run state to `.opencode/skills/verify-industryhot/evidence/<run>/state.json`. It prints the run id and URL. Critical environment for the run is passed only in child processes (database URL with throwaway credentials, `DEV_AUTH_ROLE=admin`, collection and model calls disabled, no egress/real secrets).

Readiness: the script waits until the web `/` answers 200 and the api `/api/admin/source-eval/status` answers 200. Then the app is usable.

## Doctor

```powershell
node .opencode/skills/verify-industryhot/scripts/doctor.mjs <run>
```

Checks both processes are alive, web `/` returns 200 with the site title, api module status returns 200, and the PostgreSQL container is running. Never drive a failed doctor.

## Drive

```powershell
node .opencode/skills/verify-industryhot/scripts/drive.mjs <run>
```

This drives the real user path for the source-eval work through the actual web/api HTTP surfaces:

1. requests the public home page (`/`) and saves the rendered HTML;
2. opens the admin module page (`/admin/source-eval`) through the web server and saves the rendered HTML (dev-admin session accepted outside production);
3. calls `GET /api/admin/source-eval/status`, `GET /api/admin/source-eval/sources`, `GET /api/admin/source-eval/weights`, `GET /api/admin/source-eval/insights` through the web proxy and saves JSON;
4. asserts the source-eval page contains “信源检索评估”, status reports `llmKeyConfigured`/`settings`, sources include the seeded baseline, and unpublish/quality data is not on the public page.

For a new feature, extend `drive.mjs` or add a new `features/<name>.md` and call the app's real HTTP routes the same way. Use the state's `baseUrl` and `apiUrl` from `state.json`.

## Evidence

Each run's proof stays at `.opencode/skills/verify-industryhot/evidence/<run>/`:

- `launch.log`, `api.log`, `web.log` — process output
- `home.html`, `admin-source-eval.html` — rendered pages
- `status.json`, `sources.json`, `weights.json`, `insights.json`, `drive.json` — HTTP responses and assertions

Evidence survives cleanup. Never delete evidence during cleanup.

## Cleanup

```powershell
node .opencode/skills/verify-industryhot/scripts/stop.mjs <run>
```

Stops only the api/web PIDs recorded in that run's state and removes only that run's PostgreSQL container. It never kills by process name and keeps `evidence/<run>/` intact.

## Helpers

- `scripts/launch.mjs` — isolated launch; supports `SKIP_BUILD=1` to reuse `apps/web/build`.
- `scripts/doctor.mjs <run>` — read-only health check.
- `scripts/drive.mjs <run>` — HTTP drive + assertions + evidence.
- `scripts/stop.mjs <run>` — teardown for the run.
- `features/README.md` and feature files — maintained user-facing map.
