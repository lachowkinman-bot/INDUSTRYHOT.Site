---
name: formal-source-eval
description: Exhaustively check the pure source-eval admission-weight invariants in the real TypeScript implementation. Use when weights.ts or the selection-weight formula changes; reports the exact counterexample in the code's words.
---

# Formal verification: source-eval weight invariants

This project has no TLA+/Lean/Java toolchain, so this skill checks the **real TypeScript functions** with exhaustive generated inputs (bounded enumeration) rather than a hand-reimplemented model.

## Property and harm

1. **Downweight never admits a sub-threshold report.** For a raw double-score sum below `2 * threshold`, a factor in `[0, 1]` must never pass the admission gate. Harm: a feedback factor would let a low-score report into 精选.
2. **Factors are bounded downweights only.** `boundWeightFactor` always returns a value in `[0.85, 1]`; no input can boost a source.

## Covered code

- `packages/backend/src/editorial/gate.ts`: `passesAdmissionGate` and `boundDownweight` — the same functions the live engine (`analyze.ts`) and feedback weight layer (`weights.ts`) call.
- `modules/source-eval/backend/weights.ts`: `passesWeightedGate` and `boundWeightFactor` delegate to the engine gate.
- Not covered (use integration tests): DB-driven exposure/feedback aggregation in `computeWeights`, settings/feature switches, selection hook integration in the engine, pack merging, guard timers. Those are exercised by `modules/source-eval/tests/source-eval.test.ts`.

## Run

```powershell
node .opencode/skills/formal-source-eval/scripts/check.mjs
```

The command exits non-zero and prints the first counterexample (inputs + code names) when a property fails. Exit 0 means the bounded check passed.

## Checker proof (must-fail test)

To verify the checker can fail, temporarily break the real code (for example clamp `boundWeightFactor` to a value above 1), run the command and confirm it reports `boundWeightFactor` out of bounds, then restore the code and re-run to green. Do not weaken the checker.

## Updating coverage

Record the sync commit at which the covered code was last confirmed. If `weights.ts` or the weight formula changes, update the bounds/assertions and re-run the must-fail test; then move the sync commit forward.

**Sync commit:** `8e24e34` (covered gate helpers unchanged since; computeWeights aggregation changes validated by module tests; must-fail re-proven at final code)
