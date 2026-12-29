# Source-eval acceptance records

## User decisions (2026-12-30)

- **Subagent model:** Muse Ember 1.1 (`opencode-go/muse-ember-1.1`) is explicitly authorized for the L5 independent Standards/Spec reviews and interrogate adversaries.
- **L1 environment baseline failures — WAIVED (user explicit):** User confirmed the environment-baseline failures may be waived if they do not affect the application's components running and current tools still ensure source-quality verification. Recorded as `WAIVED (user explicit, 2026-12-30)`:
  - Windows has no POSIX SIGTERM semantics (analyze/receipt/translate shutdown tests time out).
  - `pg_dump` (and Windows shell assumptions) missing for backup tests.
  - Windows Node HTTP header process assertion in `outbound-headers.standalone.test.ts`.
  - Playwright browser binaries missing for web browser tests.
  - Full-suite concurrency flakes whose files pass when run individually (`topics`, `share-image-warm`, `reports`, `hot`, `reading-group-performance`, `recall-cache`, `receipt-shutdown`, `translate-shutdown`).
  - Business gates remain enforced: typecheck, web build, source-pack lint, module behavior tests (15/15), architecture tests, real-app verification, formal bounded check.
- **L4 Lean toolchain — environment unverified / WAIVED (user explicit):** User confirmed the Lean toolchain may be marked environment-unverified/waived if it does not affect the app running and current tools provide an equivalent degree of verification quality. Recorded as `WAIVED (environment, user explicit, 2026-12-30)` for the Lean CLI check only; the executable bounded exhaustive verification `formal-source-eval` passed (406,425 inputs, must-fail proven).

## Evidence at head `19ac80f` (plus L5 review commits to follow)

- `npm run typecheck` — exit 0
- `npm run build -w @aihot/web` — exit 0
- `npm run lint:source-eval` — `packs: 84, sources: 190, compliance: 100, problems: []`
- `modules/source-eval/tests/source-eval.test.ts` — 15/15 pass (includes Phase B `budget_exhausted` integration test)
- `modules/source-eval/tests/invariants.standalone.test.ts` — 3/3 pass
- `tests/architecture.test.ts` + targeted regression set — pass (59/60 in one run; `outbound-protocol` passes 4/4 with Git `usr/bin` on PATH)
- Full `npm test` — 764 tests / 746 pass / 15 environment-baseline failures (WAIVED above)
- Real-app verification `verify-industryhot` — launch/doctor/drive/stop pass; committed evidence `.opencode/skills/verify-industryhot/evidence/run-my8qnd5b/drive.json`
- Formal `formal-source-eval` — `checked: 406425`, ok true; must-fail proven earlier
- L5 reviews — pending/recorded below after Muse Ember runs
