# Source-eval acceptance records

## User decisions (2026-12-30)

- **Subagent model:** Muse Ember 1.1 (`opencode-go/muse-ember-1.1`) is explicitly authorized for the L5 independent Standards/Spec reviews and interrogate adversaries.
- **L1 environment baseline failures — WAIVED (user explicit):** User confirmed the environment-baseline failures may be waived if they do not affect the application's components running and current tools still ensure source-quality verification. Recorded as `WAIVED (user explicit, 2026-12-30)`:
  - Windows has no POSIX SIGTERM semantics (analyze/receipt/translate shutdown tests time out).
  - `pg_dump` (and Windows shell assumptions) missing for backup tests.
  - Windows Node HTTP header process assertion in `outbound-headers.standalone.test.ts`.
  - Playwright browser binaries missing for web browser tests.
  - Full-suite concurrency flakes whose files pass when run individually (`topics`, `share-image-warm`, `reports`, `hot`, `reading-group-performance`, `recall-cache`, `receipt-shutdown`, `translate-shutdown`).
  - Business gates remain enforced: typecheck, web build, source-pack lint, module behavior tests, architecture tests, real-app verification, formal bounded check.
- **L4 Lean toolchain — environment unverified / WAIVED (user explicit):** User confirmed the Lean toolchain may be marked environment-unverified/waived if it does not affect the app running and current tools provide an equivalent degree of verification quality. Recorded as `WAIVED (environment, user explicit, 2026-12-30)` for the Lean CLI check only; the executable bounded exhaustive verification `formal-source-eval` passed (406,425 inputs, must-fail proven).

## L5 independent reviews (Muse Ember 1.1)

Round-1 Standards review (`ses_d3bf72adeffeBccRgCagQb7Gtm`, head `c2be828`) and Spec review (`ses_d3bf72adcffeQNDuYaVbduTO2N`, head `c2be828`) completed with findings; subsequent fixes are in commits `923352b`, `c2be828`, `4d30c32`.

Interrogate round (4 adversaries, head `c2be828`/working tree):
- Adversary A state/retries: `ses_d3bed67a3ffeuPqpo9G0xwStoN` — findings on blocked guard recovery, race conditions, Phase A mutual exclusion/resume, Phase B TOCTOU/resume/crashed-run, pre-analysis quarantine skip.
- Adversary B spec/functional: `ses_d3bed67a1fferLE8jhetoBoL1d` — findings on first-install pack baseline, pre-existing local override adoption, Phase A guard rules, runtime network state, feedback exposure stats, URL normalization, outbound slice, LLM button, pending/deprecated enable, pack tier publication update, admin filters.
- Adversary C integrity/security: `ses_d3bed679fffe00u2wBi9rNIEw9` — findings on manual fetch valve bypass, settings partial/validation, feedback audit, nonexistent source success, Phase B auto-resume, plus checked auth/migrations/secrets.
- Adversary D UI/API edges: `ses_d3bed679effeIoBR0fnlQRgR41` — findings on hidden-category leaks in detail/markdown/OG/availability, timeline country, first-party from current tier, single-source badge, settings validation, weight min sample, nonexistent enable/disable, malformed id/query inputs.

Fixes applied in `4d30c32` (guard serialization/advisory locks + blocked-state preservation + Phase A unified guard + recovery; Phase B allowance/resume/waiting/crashed handling; pre-analysis quarantine skip; hidden display scope in detail/OG/availability; timeline country; current-tier firstParty and honest source badge; settings atomic validation; feedback stats exposure-only + audit; source existence and pending/deprecated enable; global baseline and pre-existing override adoption; tier first_party + republish re-derivation; URL-normalized candidate dedupe; outbound slice; admin UI filters/coverage/exports).

Round-3 follow-up review (`ses_d3bde7b07ffe1It2jgwDjpo8A9`, head `c3fec9c`) found H1–H5 (canonical override compare, pack identity moves, restore/resolve/enable side effects, report hidden scope, unlocked transitions) — fixed in `5874172`. Round-3 adversary (`ses_d3bde7b05ffeQJW3ADbICtj6pQ`) found surviving issues (Phase A audit quarantined downgrade, budget allowance backlog double-queue, module Phase B/core fetch valve gates, weights pause type coercion) — fixed in `8210e02`. Core `/api/admin/sources/preview` remains a documented manual-preview exception (`docs/sources.md`: preview may fetch while `COLLECT_ENABLED=false`); module fetch endpoints and core `fetchNow` are gated.

## Evidence at head `8210e02`

- `npm run typecheck` — exit 0
- `npm run build -w @aihot/web` — exit 0
- `npm run lint:source-eval` — `packs: 84, sources: 190, compliance: 100, problems: []`
- `modules/source-eval/tests/source-eval.test.ts` — 18/18 pass (includes blocked-state recovery, Phase B resume and budget_exhausted, settings validation, hidden detail/availability)
- `modules/source-eval/tests/invariants.standalone.test.ts` — 3/3 pass
- `tests/architecture.test.ts` + targeted regression set (`publication`, `pool-relevance`, `public-categories`, `source-health`, `topics`, `reports`) — 66/66 pass
- Full `npm test` at earlier head — 764 tests / 746 pass / 15 environment-baseline failures (WAIVED above; see prior log `C:\Users\Kinman\AppData\Local\Temp\opencode\source-eval-full-test.log`)
- Real-app verification `verify-industryhot` — launch/doctor/drive/stop pass; evidence `.opencode/skills/verify-industryhot/evidence/run-my9evjr0/drive.json` (local run artifacts are gitignored; drive.json committed)
- Formal `formal-source-eval` — `checked: 406425`, ok true; must-fail proven earlier
- Release state: not requested

## Final L5 review rounds (Muse Ember 1.1)

- Final Standards review at `e39ce70` (`ses_d3b92ee4fffeAozgwWRE67WugV`): no blocking findings; judgement items country coverage, duplicated enable logic, hook docs, duplicate spec.
- Final Spec review at `e39ce70` (`ses_d3b92ee4effe2WvDlY1gxuDXct`): blocking finding on unreachable single-source label; fixed in `250237f` using `additionalSourceCount === 0`; follow-up confirmed **no blocking findings** (`ses_d3b7d48a5ffeIVLDTpRxvDQbYI`).
- Final2 adversaries at `7d7e648`:
  - A (`ses_d3b7d48a4ffeey6cYPsH5KTiLh`): Phase B failed/interrupted not auto-retried, far-future/malformed lease edge, Phase A detached workers after failure — fixed in `e427325`; retest **no verified findings**.
  - B (`ses_d3b7d48a3ffemW0wHqTsodB4ET`): pack re-add still deprecated, local ID claimed by pack, convergence/revert false conflicts, outbound slice based on capped sample, feedback attribution divergence, stale-running lease contention, future/hidden exposure/sample, insights sampleCount bound — fixed in `e427325`; retest only remaining finding: `sources/:id/action enable` on pending entry with existing source row did not activate — fixed in `8e24e34` with regression test; all others verified fixed.
  - C (`ses_d3b7d48a1ffeoFuMZhgIlXCiX4`): groups reports ignored country, insights import not transactional with audit, MCP country not trimmed, RSS duplicate country dropped filter, Agent guide/llms lacked country, snapshot/v1 non-eligible alignment — fixed in `e427325`; retest **no verified findings**.
  - D (`ses_d3b7d48a0ffezK4aIRoVqdjOgS`): pack-only active enable 404, feedback/review note type, lastModelError empty model/whitespace, lease far-future, badge — fixed in `e427325`; retest only remaining finding: whitespace-only model filter — fixed in `8e24e34`; all others verified fixed.
- Combined independent Standards+Spec review at `e427325` (`ses_d3b6b0ab1ffeLRvppHFK44kYCV`): **no blocking findings**.
- Duplicate `docs/specs/source-eval.md` removed in `250237f`; canonical spec is `.scratch/source-eval/spec.md`.

## Final evidence at code head `8e24e34` (acceptance/docs commit follows without code changes)

- `npm run typecheck` — exit 0
- `npm run build -w @aihot/web` — exit 0
- `npm run lint:source-eval` — `packs: 84, sources: 190, compliance: 100, problems: []`
- `node scripts/check-migrations.ts --base main` — pass
- `modules/source-eval/tests/source-eval.test.ts` — **34/34 pass**
- `modules/source-eval/tests/invariants.standalone.test.ts` — **3/3 pass**
- Targeted regression suite (`architecture`, `publication`, `reports`, `topics`, `public-categories`, `pool-relevance`, `source-health`, `reading`, `reading-group-performance`, `seats`, `content-publication`, `timeline-group-scope`, `independent-selected`, `backend-read-load`, `report-outlets`, `category-corrections`, `agent-public`, `rss-conditional`, module tests) — **149/149 pass**
- Full `npm test` on this environment — 756 tests / 730 pass / 23 failures, all environment/compat baseline classes (Windows shutdown/pg_dump/sh/openssl/HTTP-header child-process/Playwright missing/concurrency DB-copy flakes), covered by the recorded user waiver; business gates above pass on clean per-file DBs
- `formal-source-eval` — `{"ok":true,"checked":406425,...}`; must-fail test performed at final code (temporarily returning 1.2 from `boundWeightFactor` → `COUNTEREXAMPLE boundWeightFactor out of bounds`, exit 1; restored and green)
- Real-app verification `verify-industryhot` — launch/doctor/drive/stop pass; evidence `.opencode/skills/verify-industryhot/evidence/run-my9h2yeu/drive.json` (drive.json committed; local artifacts gitignored)
- Release state: not requested (no deployment, no switch enabled in production)
