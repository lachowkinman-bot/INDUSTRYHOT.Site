<p align="center">
  <b>A framework for industry news sites that finds its own hot topics and writes its own daily digest.</b><br>
  Swap in your own sources and your own selection criteria, and it becomes your industry news site.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-176b75?style=flat-square" alt="Apache License 2.0"></a>
  <img src="https://img.shields.io/badge/Node.js-24-176b75?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 24">
  <img src="https://img.shields.io/badge/PostgreSQL-17-176b75?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/Docker-Compose-176b75?style=flat-square&logo=docker&logoColor=white" alt="Docker Compose">
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <b>English</b>
</p>

<p align="center">
  <a href="#run-it">Run it</a> ·
  <a href="docs/customize.md">Make it yours</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#docs">Docs</a>
</p>

<br>

## What this is

This is the open-source repository of **INDUSTRYHOT.Site**, a **framework for industry news sites**. Every day it collects material from a set of sources, pre-filters it, scores it twice with a large language model, picks what is actually worth reading, writes a Chinese headline and summary, groups reports of the same story into an event, ranks events by how many people are talking about them, and publishes a daily digest each morning.

The default configuration in this repository is a demo site covering **nine fields: AI & tech, hotels, restaurants, e-commerce, HR, marketing, corporate finance & tax, legal compliance, and consulting**. To make it about any other field, swap in your own sources and selection criteria — the code barely needs to change (see [Make it yours](#make-it-yours)).

The website, admin panel, selection pipeline, clustering and heat algorithms, and **the full text of every prompt and every selection threshold** live in this repository. After downloading the source, one Docker command runs it locally (see [Run it](#run-it)).

## Before you start

- **This is an independently deployable open-source project.** The code is released under the [Apache License 2.0](LICENSE); personal, research and open-source evaluation use is governed by that license. **Any commercial use (including internal production deployment, hosted/SaaS operation, or integration into a paid product or service) requires prior written authorization from the repository author (GitHub [@lachowkinman-bot](https://github.com/lachowkinman-bot)).** Redistribution must retain `LICENSE` and [NOTICE](NOTICE), and prominently attribute both the upstream [AIHOT](https://github.com/KKKKhazix/AIHOT) repository and this repository [INDUSTRYHOT.Site](https://github.com/lachowkinman-bot/INDUSTRYHOT.Site) with their authors.
- **This repository is built on the open-source AIHOT framework.** It runs the same engine as the live AIHOT site; updates from AIHOT are synced back whenever possible, but not every update is guaranteed to arrive.
- **The default config ships with 190 public demo sources** (167 official sources across 75 countries/regions plus 23 media/official demo sources) — enough to run it and see the effect. The real sources and selection criteria are yours to fill in (see [Make it yours](#make-it-yours)).
- **Please do not use the AIHOT name or logo.** Put your own name on it and it becomes your site.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-dark.png">
  <img src="docs/assets/how-light.png" alt="Six steps: collect, pre-filter, score twice, write, cluster, then hot topics and publications" width="100%">
</picture>

Material arrives from a source, gets de-duplicated and pre-filtered; anything potentially important is scored twice independently, gets a Chinese headline and summary, and is clustered into events with other reports of the same story, which feeds the heat ranking. X posts without body text or with only links keep their original link and image and never trigger the writing or translation models. Items that clear the threshold and are not duplicates of something already selected enter the selection; the daily digest is compiled by rules, and the weekly and monthly digests are compiled from the dailies. The prompts for every step live in [`industry/prompts/`](industry/prompts/) — changing the criteria never requires changing code. See [Selection and calibration](docs/selection.md).

### Clustering and hot topics

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cluster-dark.png">
  <img src="docs/assets/cluster-light.png" alt="Reports from five sources cluster into one event, which enters the current hot-topics ranking" width="100%">
</picture>

When one story is published by the official site, retweeted by ten outlets, and argued about on X all day, the reader only needs to see it once. The framework clusters them into an **event**: first it finds candidates from the last two weeks by embedding similarity of headlines and summaries (or text overlap when no embedding service is configured), then a model decides whether they are the same story, follow-ups, or two different stories; uncertain merges are re-checked by a model before being written (the review can use a different model via `GROUP_REVIEW_MODEL`).

**Heat** is computed per event, not per article: within 48 hours each independent source counts once, halved after 24 hours. Re-fetches never inflate the count, and ten posts by one outlet still count once — so what ranks at the top is genuinely what many people are talking about.

### Speed

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/perf-dark.png">
  <img src="docs/assets/perf-light.png" alt="Measured on the live site: median page 10 ms, 95% within 50 ms; median API 6 ms, 95% within 12 ms; article pages 95% within 14 ms" width="100%">
</picture>

## What you get

| | |
|---|---|
| **Six kinds of sources** | RSS, webpage lists, JSON APIs, X accounts, WeChat public accounts, and content your own scripts push in. Sources are tiered (official first-party, official accounts and quasi-official, media and individuals), each tier with different selection thresholds; fetch frequency adjusts automatically to output |
| **Selection** | Pre-filter, two independent scores from the same rubric, then tiered thresholds decide admission; the same story occupies one slot and paraphrased duplicates stay out. Prompts and thresholds are all public and all editable; calibrate with your own labeled samples in SelectBench |
| **Writing** | Chinese headlines, answer-first summaries, recommendation reasons, full-text translation of foreign articles; category, tags and factual claims extracted separately; the model is kept from writing companies into headlines the original never mentioned |
| **Clustering** | Reports of the same story from different sources cluster into one event; follow-ups hang under the same event, which has an overview; the follow-up and report timeline can switch between "newest first" and "oldest first"; manual merges are never overwritten |
| **Hot topics** | Heat per event: more independent sources rank higher, X discussion counts too; compared with 6 hours ago, fast risers are marked "rising" and new ones "new" |
| **Daily, weekly, monthly digests** | A daily digest each day (default 08:00) compiled by rules — one item per story, previously covered stories only get follow-ups, no model calls. A weekly digest on Mondays and a monthly digest on the 1st (default 10:00 / 10:30) compiled from the dailies, with the model only writing the overview and section intros. Publication times live in `EDITION_TIMES` in `site/site.ts` |
| **Topics and search** | Three kinds of topic pages (companies, directions, content formats); headline/summary search and full-text relevance search |
| **Reading preferences** | Light/dark appearance, site default or browser default font; favorites and reading preferences stay on your machine, exportable and importable |
| **For agents** | RSS (selection, all, full text, daily, weekly, monthly), public API, MCP, Agent Markdown, `llms.txt` — the same content for humans and agents |
| **Admin panel** | Source management and trial fetches, content diagnostics and manual score corrections, selection evaluation, per-step model selection, budget circuit breakers for paid services, run logs and alerts |

## A look

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/shots-dark.png">
  <img src="docs/assets/shots-light.png" alt="Daily selection on the homepage, source river on the about page" width="100%">
</picture>

<p align="center"><sub>Screenshots from a local site running on the demo sources.</sub></p>

## Run it

The commands below are for trying out this repository directly (if you already have the source, skip `git clone` and run the rest from the repository root).

You need [Docker](https://docs.docker.com/get-started/get-docker/), [Node.js 24](https://nodejs.org/en/download) (to run `init-env`, which generates the configuration), and an API key for any OpenAI-compatible model API (DeepSeek, Qwen, Zhipu GLM and so on).

`init-env` configures DeepSeek by default. For another provider, change `LLM_BASE_URL`, `LLM_MODEL` and `LLM_EXTRA_JSON` in `.env`, following the examples in `.env.example`. With a reasoning model (one that thinks before answering), also set `LLM_REASONING_TOKENS` to leave output room for the reasoning.

```bash
git clone https://github.com/lachowkinman-bot/INDUSTRYHOT.Site.git myhot
cd myhot
node scripts/init-env.ts --llm-key <your model API key>
docker compose up -d --build
```

To keep the model key out of files, run `node scripts/init-env.ts` without `--llm-key` to generate the other random settings, then set the `LLM_API_KEY` environment variable in your shell before `docker compose up -d --build`. Compose passes `LLM_API_KEY` to the backend containers through the environment without writing it into `.env`; `LLM_BASE_URL`, `LLM_MODEL` and the rest remain in `.env`. Never commit the key to Git or paste it into logs or issues.

Open <http://localhost:3000>. The admin is at `/admin`, and the admin password is `ADMIN_PASSWORD` in `.env`. Content starts to appear after a minute or two, and the first import takes about half an hour to process.

For machines without Node, servers in mainland China, domains and HTTPS, or running directly on Linux or macOS without Docker (WSL2 on Windows), see [Deployment](docs/deploy.md).

Once the site is running, open `/agent` to copy the MCP, RSS or API setup; a web-only agent starts at `/api/v1/agent`; the API reference is at `/openapi-v1.json`.

## Reproduce and fix: SOP

Follow these steps on a clean machine to reproduce a running site and verify a fix.

### 1. Requirements and pinned source

- Node.js 24.11+, Git, Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux); port `3000` must be free.
- No local PostgreSQL is needed; Compose starts `postgres:17-alpine`.
- Pin a release: `git clone https://github.com/lachowkinman-bot/INDUSTRYHOT.Site.git myhot && cd myhot && git checkout v1.0.1`. Releases: <https://github.com/lachowkinman-bot/INDUSTRYHOT.Site/releases>.

### 2. Configure without writing the key to disk

```bash
node scripts/init-env.ts          # generates random ADMIN_PASSWORD / POSTGRES_PASSWORD / session secrets
```

Pass the model key through the shell environment (PowerShell example; never commit or paste the key into issues/logs):

```powershell
$env:LLM_API_KEY = $env:DEEPSEEK_API_KEY
docker compose up -d --build
```

On Bash use `export LLM_API_KEY="$DEEPSEEK_API_KEY"`. Alternatively set `LLM_API_KEY` in `.env` via `scripts/init-env.ts --llm-key ...`, which writes it to the local file.

### 3. Start and verify

```bash
docker compose ps                       # db healthy; api/web/worker running; setup Exited (0)
docker compose logs --tail=100 setup
npm ci                                  # install Node dependencies once before running host-side checks
node scripts/smoke.ts --base http://localhost:3000
node scripts/mcp-check.ts http://localhost:3000/api/mcp
```

Open <http://localhost:3000>; `/admin` uses `ADMIN_PASSWORD` from `.env`. The admin Source Evaluation page should load status, packs and weights; public pages must not expose quality or weight metrics.

`/all` acceptance: all 11 top category tabs (All, First-party and the nine categories) are visible on desktop without being clipped; Country/region is a dropdown (not a text input) with "All countries/regions" plus the 75 countries/regions covered by the demo sources; the same dropdown appears at the top on phones. The `GET /api/site/pool` response includes `countryOptions`.

### 4. Exercise collection and the model pipeline (cost-controlled)

A fresh install's `setup` enables all 190 demo sources; the first full collection and analysis takes longer and costs model usage, so keep only the sources you need while testing. **Public lists only show enabled sources whose items pass analysis**, so enabling just a few sources only shows those sources' content.

1. In `/admin/sources`, enable one working source and click Fetch now (or let the worker schedule it).
2. Watch `docker compose logs -f worker` for `sources.fetch → content.extract-body → content.analyze → events.group`.
3. For real model calls set `MODEL_CALLS_ENABLED=true` with `LLM_API_KEY` in the environment, then inspect receipts with `docker compose exec db psql -U aihot -d aihot -c "SELECT service,status,count(*) FROM receipt_attempts GROUP BY 1,2;"`.
4. Content/selection/daily pages and `/api/v1/items`, `/feed.xml` reflect the results when the pipeline passes.
5. Check latest content: `/` and `/all` are ordered newest first on the timeline, so newly collected items that pass analysis appear at the top. If the page only shows old items, confirm the sources you want are enabled in `/admin/sources`, check `docker compose logs worker` for backlog/errors, and inspect `freshness` and `items[].timelineAt` from `/api/site/pool`; with only OpenAI News enabled its own newest post may be older than today, so enable other demo sources.

### 5. Standard verify-and-fix loop

```bash
npm ci
npm run typecheck
npm run build -w @aihot/web
node --test apps/web/tests/*.test.ts
# Database tests need PostgreSQL; the database name must end in _test or _ci.
docker run -d --name aihot-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:17-alpine
DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/aihot_test npm test
node scripts/smoke.ts --base http://localhost:3000
```

- Reproduce a bug with a failing test or a real HTTP/command loop first (keep redacted logs/errors), then fix and rerun these checks; green `.github/workflows/check.yml` CI is required before release.
- Schema changes need a new migration file (`database/migrations/`, or the module's `migrations/`), online-safe single statements for release migrations, and `node scripts/check-migrations.ts --base main`; never edit released migrations.
- For collection, extraction, selection or grouping changes, compare before/after against public real feeds or local stubs and record the sample and result counts in the PR.
- Never commit `.env`, `models.env`, keys, cookies, user data or `.data/`; redact keys/tokens from logs and issues.

### 6. Troubleshooting

| Symptom | Check and fix |
|---|---|
| `docker compose up` fails | Ensure Docker daemon is running; `docker compose config`; read `docker compose logs setup db` |
| Worker logs LLM 401 / missing key | Set `LLM_API_KEY` in the shell or `.env` (never echo it); `docker compose up -d --force-recreate api worker`; `llmKeyConfigured` on `/api/admin/source-eval/status` must be `true` |
| Fetch fails/403/timeout | Check network and `EGRESS_PROXY_URL`; try Trial Fetch in the source page; optional `JINA_API_KEY` only affects body fallback |
| Home/all page only shows old content or is not latest | Public lists only include items from enabled sources that pass analysis; a fresh install enables all 190 sources. Verify the enabled count with `docker compose exec db psql -U aihot -d aihot -c "SELECT count(*) FROM sources WHERE enabled;"`, enable the sources you want in `/admin/sources`, inspect the worker fetch/analyze queues and model receipts, then check `freshness`, `items[].timelineAt` and `countryOptions` on `/api/site/pool` |
| Page/API returns 500 | Read `docker compose logs --tail=100 api web`; run `scripts/smoke.ts`; check `DATABASE_URL` and migrations |
| Reset demo data | `docker compose down -v` deletes the database volume and uploads; confirm data is disposable first |

## Make it yours

The easiest way: hand this repository to your agent (Claude Code, Codex, whatever) and say:

```text
Read AGENTS.md and docs/customize.md, and turn this site into an "XX industry" news site.
What I care about is: …… (write which sources you want to watch, what you consider important and what is noise — the more specific, the better).
When done, run npm run typecheck, npm test and node scripts/smoke.ts, and tell me what is left for me to decide.
```

Almost everything you would change lives in [`site/`](site/) and [`industry/`](industry/); the code barely needs to move:

| File | Change |
|---|---|
| `site/site.ts` | Site name, field word, publication times, homepage copy, about page, wording on items and digests, public API categories |
| `industry/taxonomy.ts`, `industry/topics.json` | Categories, tags, topics |
| `industry/sources.json` | Sources imported on first launch |
| `industry/prompts/` | Selection criteria and writing requirements. **Your field's KnowHow goes here** |
| `industry/selection.ts` | Selection thresholds |
| `site/models.ts` | Which model each step uses by default (optional: everything uses the one from `.env`) |
| `site/brand/`, `site/pages/`, `site/public/`, `site/changelog.json` | Icons and logo, terms and privacy pages, root-level files such as `robots.txt`, changelog |
| `modules/` | Features the framework lacks and only your site needs, as modules — see "Modules" in [Architecture](docs/architecture.md) |

The most worthwhile investment is the scoring rubric (`industry/prompts/selection-score.md`) and the thresholds: run a hundred or two of your own labeled items through `scripts/eval-selection.ts`, see how well it selects, and iterate. How, in [Selection and calibration](docs/selection.md).

## Docs

| Doc | What it covers |
|---|---|
| [Make it yours](docs/customize.md) | Site name, categories, topics, sources, prompts, thresholds, models, branding — step by step |
| [Sources](docs/sources.md) | The six source kinds, tiers and full text, fetch frequency, old items and archives, fixed starting point `publishedAfter`, external ingestion API |
| [Selection and calibration](docs/selection.md) | How an item becomes a selection and is compiled into the digests, and how to calibrate with your own samples |
| [Event grouping and relation evaluation](docs/grouping.md) | How event relations are decided, and how to evaluate with your own labeled pairs |
| [Story digest evaluation](docs/story-digest-evaluation.md) | How to compare new prompt candidates side by side on the same events before changing the digest prompt |
| [Deployment](docs/deploy.md) | Docker, domains and HTTPS, mainland China, updates, backups, cost; and running without Docker on Linux or macOS (WSL2 on Windows) |
| [Architecture](docs/architecture.md) | The three processes, the rules that never change, directories, modules, database migrations, public surface, tests |

Stack: Node.js 24 · TypeScript · React Router (server-side rendering) · Fastify · PostgreSQL · pg-boss · Tailwind CSS · Docker Compose.

## Community and contributing

For deployment and usage questions, new ideas, and show-and-tell, head to the upstream AIHOT repository's [Q&A](https://github.com/KKKKhazix/AIHOT/discussions/categories/q-a) and [Ideas](https://github.com/KKKKhazix/AIHOT/discussions/categories/ideas); for a bug or a concrete feature request, [open an issue](https://github.com/KKKKhazix/AIHOT/issues/new/choose). Before changing code, read the [contributing guide](CONTRIBUTING.md); report security vulnerabilities through the [private reporting channel](SECURITY.md).

## License

The code is released under the [Apache License 2.0](LICENSE); personal, research and open-source evaluation use is governed by that license. **Any commercial use (including internal production deployment, hosted/SaaS operation, or integration into a paid product or service) requires prior written authorization from the repository author (GitHub [@lachowkinman-bot](https://github.com/lachowkinman-bot)).** Redistribution or distribution of modified versions must retain `LICENSE` and [NOTICE](NOTICE), and prominently attribute both the upstream [AIHOT](https://github.com/KKKKhazix/AIHOT) repository and this repository [INDUSTRYHOT.Site](https://github.com/lachowkinman-bot/INDUSTRYHOT.Site) with their authors (see [NOTICE](NOTICE)). The AIHOT name and logo are not covered by the license. The fonts have their own licenses; see [NOTICE](NOTICE).
