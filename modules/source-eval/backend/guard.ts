// Four-state health guard: normal, degraded, quarantined, pending_review. Transient failures back off
// without isolation; structural failures degrade then isolate after repeated confirmation; isolated
// sources are probed every seven days and restored after two consecutive passes.
import { sql, type Db } from "@aihot/backend/db";
import { getSettings } from "./settings.ts";
import { loadSourceRow, probeWithTimeout, type ProbeMetrics, type ProbeResult } from "./probe.ts";

export type GuardState = "normal" | "degraded" | "quarantined" | "pending_review";

export const GUARD_STATES: readonly GuardState[] = ["normal", "degraded", "quarantined", "pending_review"];

export interface GuardRow {
  source_id: string;
  state: GuardState;
  reason: string;
  fail_streak: number;
  structural_streak: number;
  recovery_streak: number;
  last_probe_at: Date | null;
  next_probe_at: Date | null;
  override_by: string | null;
  detail: Record<string, unknown>;
  updated_at: Date;
}

const WEEK_MS = 7 * 86400_000;

export async function getGuardState(sourceId: string, db: Db = sql): Promise<GuardRow> {
  const [row] = await db<GuardRow[]>`SELECT source_id, state, reason, fail_streak, structural_streak, recovery_streak,
    last_probe_at, next_probe_at, override_by, detail, updated_at FROM source_eval_states WHERE source_id = ${sourceId}`;
  return row ?? {
    source_id: sourceId, state: "normal", reason: "ok", fail_streak: 0, structural_streak: 0, recovery_streak: 0,
    last_probe_at: null, next_probe_at: null, override_by: null, detail: {}, updated_at: new Date(),
  };
}

interface TransitionPatch {
  fail_streak?: number;
  structural_streak?: number;
  recovery_streak?: number;
  last_probe_at?: Date | null;
  next_probe_at?: Date | null;
  override_by?: string | null;
  detail?: Record<string, unknown>;
}

export async function transitionState(
  sourceId: string,
  to: GuardState,
  reason: string,
  actor = "system",
  detail: Record<string, unknown> = {},
  patch: TransitionPatch = {},
  db: Db = sql,
): Promise<GuardRow> {
  const before = await getGuardState(sourceId, db);
  const next = {
    fail_streak: patch.fail_streak ?? before.fail_streak,
    structural_streak: patch.structural_streak ?? before.structural_streak,
    recovery_streak: patch.recovery_streak ?? before.recovery_streak,
    last_probe_at: patch.last_probe_at !== undefined ? patch.last_probe_at : before.last_probe_at,
    next_probe_at: patch.next_probe_at !== undefined ? patch.next_probe_at : before.next_probe_at,
    override_by: patch.override_by !== undefined ? patch.override_by : before.override_by,
    detail: { ...before.detail, ...detail, ...(patch.detail ?? {}) },
  };
  const [row] = await db<GuardRow[]>`
    INSERT INTO source_eval_states (source_id, state, reason, fail_streak, structural_streak, recovery_streak,
      last_probe_at, next_probe_at, override_by, detail, updated_at)
    VALUES (${sourceId}, ${to}, ${reason}, ${next.fail_streak}, ${next.structural_streak}, ${next.recovery_streak},
      ${next.last_probe_at}, ${next.next_probe_at}, ${next.override_by}, ${db.json(next.detail as never)}, now())
    ON CONFLICT (source_id) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason,
      fail_streak = EXCLUDED.fail_streak, structural_streak = EXCLUDED.structural_streak,
      recovery_streak = EXCLUDED.recovery_streak, last_probe_at = EXCLUDED.last_probe_at,
      next_probe_at = EXCLUDED.next_probe_at, override_by = EXCLUDED.override_by,
      detail = EXCLUDED.detail, updated_at = now()
    RETURNING source_id, state, reason, fail_streak, structural_streak, recovery_streak,
      last_probe_at, next_probe_at, override_by, detail, updated_at`;
  if (before.state !== to || before.reason !== reason) {
    await db`INSERT INTO source_eval_state_log (source_id, from_state, to_state, reason, actor, detail)
      VALUES (${sourceId}, ${before.state}, ${to}, ${reason}, ${actor}, ${db.json(detail as never)})`;
  }
  return row!;
}

async function withSourceLock<T>(sourceId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`source-eval-state:${sourceId}`}))`;
    return await fn(tx);
  }) as Promise<T>;
}

/** Serialized state transition for callers outside guard.ts (pack deprecation/enable). */
export async function lockedTransition(
  sourceId: string,
  to: GuardState,
  reason: string,
  actor: string,
  detail: Record<string, unknown> = {},
  patch: TransitionPatch = {},
): Promise<GuardRow> {
  return withSourceLock(sourceId, (tx) => transitionState(sourceId, to, reason, actor, detail, patch, tx));
}

/**
 * Phase A audit verdict: decide inside the source lock so a concurrent manual quarantine cannot be
 * overwritten by a stale pre-lock read. Already blocked sources keep their state and recovery rule.
 */
export async function applyAuditOutcome(sourceId: string, actor: string, detail: Record<string, unknown> = {}): Promise<GuardRow> {
  return withSourceLock(sourceId, async (tx) => {
    const before = await getGuardState(sourceId, tx);
    if (before.state === "quarantined" || before.state === "pending_review") {
      return transitionState(sourceId, before.state, before.reason, actor, detail, {}, tx);
    }
    return transitionState(sourceId, "pending_review", "audit_review", actor, detail, {
      last_probe_at: new Date(), next_probe_at: new Date(Date.now() + WEEK_MS),
    }, tx);
  });
}

async function recordFetchOutcomeTx(tx: Db, input: {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  error?: string;
  budget?: boolean;
  detail?: Record<string, unknown>;
}, confirmations: number): Promise<void> {
  const before = await getGuardState(input.sourceId, tx);
  const error = input.error ?? "";
  const detail = { lastFound: input.found, lastError: error.slice(0, 300), ...input.detail };
  const ok = input.status === "ok";
  const network = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|fetch failed|network/i.test(error);
  const structural = /no items|selector|parse|unsupported config|\b404\b|\b410\b|invalid html|challenge/i.test(error);

  // Blocked states stay blocked unless the success/recovery rule is met.
  if (before.state === "quarantined") {
    if (ok && input.found > 0) {
      const passes = before.recovery_streak + 1;
      if (passes < 2) {
        await transitionState(input.sourceId, "quarantined", "probe_passed_once", "system", detail, {
          recovery_streak: passes, last_probe_at: new Date(), next_probe_at: new Date(Date.now() + WEEK_MS),
        }, tx);
      } else {
        await transitionState(input.sourceId, "normal", "probe_recovered", "system", detail, {
          fail_streak: 0, structural_streak: 0, recovery_streak: passes, last_probe_at: new Date(), next_probe_at: null,
        }, tx);
      }
      return;
    }
    await transitionState(input.sourceId, "quarantined", before.reason || "structural_failure", "system", detail, {
      recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
    }, tx);
    return;
  }
  if (before.state === "pending_review") {
    if (ok && input.found > 0) {
      await transitionState(input.sourceId, "normal", "ok", "system", detail, {
        fail_streak: 0, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
      }, tx);
    } else {
      await transitionState(input.sourceId, "pending_review", network ? "network_unreachable" : before.reason, "system", detail, {
        next_probe_at: new Date(Date.now() + WEEK_MS),
      }, tx);
    }
    return;
  }

  if (ok && input.found > 0) {
    const [median] = await tx<{ median: number | null }[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY found_count)::float AS median
      FROM (SELECT found_count FROM fetch_runs WHERE source_id = ${input.sourceId} AND status = 'ok'
            ORDER BY id DESC OFFSET 1 LIMIT 20) prior_runs`;
    const dropped = median?.median != null && median.median >= 5 && input.found <= median.median * 0.2;
    if (dropped) {
      const streak = before.structural_streak + 1;
      const nextState: GuardState = streak >= confirmations ? "quarantined" : "degraded";
      await transitionState(input.sourceId, nextState, "item_drop", "system", { ...detail, median: median!.median }, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0,
        next_probe_at: nextState === "quarantined" ? new Date(Date.now() + WEEK_MS) : null,
      }, tx);
      return;
    }
    if (before.state !== "normal" || before.reason !== "ok") {
      await transitionState(input.sourceId, "normal", "ok", "system", detail, {
        fail_streak: 0, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
      }, tx);
    } else {
      await tx`UPDATE source_eval_states SET detail = ${tx.json({ ...before.detail, ...detail } as never)}, updated_at = now() WHERE source_id = ${input.sourceId}`;
    }
    return;
  }
  if (ok) {
    const streak = before.structural_streak + 1;
    if (streak >= confirmations) {
      await transitionState(input.sourceId, "quarantined", "zero_items", "system", detail, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
      }, tx);
    } else {
      await transitionState(input.sourceId, "degraded", "zero_items", "system", detail, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0, next_probe_at: null,
      }, tx);
    }
    return;
  }
  if (network && !structural) {
    await transitionState(input.sourceId, "pending_review", "network_unreachable", "system", detail, {
      fail_streak: before.fail_streak + 1, structural_streak: 0, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
    }, tx);
    return;
  }
  if (structural) {
    const streak = before.structural_streak + 1;
    if (streak >= confirmations) {
      await transitionState(input.sourceId, "quarantined", "structural_failure", "system", detail, {
        fail_streak: before.fail_streak + 1, structural_streak: streak, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
      }, tx);
    } else {
      await transitionState(input.sourceId, "degraded", "structural_failure", "system", detail, {
        fail_streak: before.fail_streak + 1, structural_streak: streak, recovery_streak: 0, next_probe_at: null,
      }, tx);
    }
    return;
  }
  await transitionState(input.sourceId, "degraded", "transient_failure", "system", detail, {
    fail_streak: before.fail_streak + 1, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
  }, tx);
}

/** Runtime fetch outcome hook: transient failures never isolate; confirmed structural failures do. */
export async function recordFetchOutcome(input: {
  sourceId: string;
  status: "ok" | "failed" | "skipped";
  found: number;
  error?: string;
  budget?: boolean;
  detail?: Record<string, unknown>;
}): Promise<void> {
  if (input.budget || input.status === "skipped") return;
  const settings = await getSettings();
  await withSourceLock(input.sourceId, (tx) => recordFetchOutcomeTx(tx, input, Math.max(1, settings.structural_confirmations)));
}

/** Apply a probe result under the same serialized guard rules used by fetch outcomes. */
export async function applyProbeOutcome(sourceId: string, result: ProbeResult, opts: { actor?: string; confirmations?: number } = {}): Promise<GuardRow> {
  const settings = await getSettings();
  const confirmations = Math.max(1, opts.confirmations ?? settings.structural_confirmations);
  const actor = opts.actor ?? "system";
  return withSourceLock(sourceId, async (tx) => {
    const before = await getGuardState(sourceId, tx);
    const now = new Date();
    const detail = { probe: result.metrics, ...(result.error ? { probeError: result.error } : {}) };
    if (result.ok) {
      if (before.state === "quarantined") {
        const passes = before.recovery_streak + 1;
        if (passes < 2) {
          return transitionState(sourceId, "quarantined", "probe_passed_once", actor, detail, {
            recovery_streak: passes, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
          }, tx);
        }
        return transitionState(sourceId, "normal", "probe_recovered", actor, detail, {
          fail_streak: 0, structural_streak: 0, recovery_streak: passes, last_probe_at: now, next_probe_at: null,
        }, tx);
      }
      return transitionState(sourceId, "normal", "probe_recovered", actor, detail, {
        fail_streak: 0, structural_streak: 0, recovery_streak: 0, last_probe_at: now, next_probe_at: null,
      }, tx);
    }
    const reason = result.network ? "network_unreachable" : result.structural ? "structural_failure" : "transient_failure";
    if (before.state === "quarantined") {
      return transitionState(sourceId, "quarantined", before.reason || "structural_failure", actor, detail, {
        recovery_streak: 0, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
      }, tx);
    }
    if (before.state === "pending_review") {
      return transitionState(sourceId, "pending_review", reason, actor, detail, {
        recovery_streak: 0, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
      }, tx);
    }
    if (result.network) {
      return transitionState(sourceId, "pending_review", "network_unreachable", actor, detail, {
        recovery_streak: 0, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
      }, tx);
    }
    if (result.structural) {
      const streak = before.structural_streak + 1;
      const nextState: GuardState = streak >= confirmations ? "quarantined" : "degraded";
      return transitionState(sourceId, nextState, "structural_failure", actor, detail, {
        structural_streak: streak, recovery_streak: 0, last_probe_at: now,
        next_probe_at: nextState === "quarantined" ? new Date(now.getTime() + WEEK_MS) : null,
      }, tx);
    }
    return transitionState(sourceId, "degraded", "transient_failure", actor, detail, {
      structural_streak: 0, recovery_streak: 0, last_probe_at: now, next_probe_at: null,
    }, tx);
  });
}

/** Reasons automatic collection must skip a source; manual force fetches bypass this hook. */
export async function blockReason(sourceId: string): Promise<string | null> {
  const [entry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  if (entry?.status === "deprecated") return "deprecated";
  if (entry?.status === "pending") return "pending";
  const state = await getGuardState(sourceId);
  if (state.state === "quarantined") return `quarantined:${state.reason}`;
  if (state.state === "pending_review") return `pending_review:${state.reason}`;
  return null;
}

export async function manualOverride(sourceId: string, state: GuardState, reason: string, actor: string): Promise<GuardRow> {
  if (!GUARD_STATES.includes(state)) throw Object.assign(new Error("unknown guard state"), { statusCode: 400 });
  const isProbeBlocked = state === "quarantined" || state === "pending_review";
  return withSourceLock(sourceId, (tx) => transitionState(sourceId, state, reason || "manual_override", actor, { manual: true }, {
    fail_streak: 0, structural_streak: 0, recovery_streak: 0,
    next_probe_at: isProbeBlocked ? new Date(Date.now() + WEEK_MS) : null,
    override_by: actor,
  }, tx));
}

export interface ReprobeResult {
  sourceId: string;
  state: GuardState;
  reason: string;
  ok: boolean;
  metrics: ProbeMetrics;
}

/** Probe one source as a re-probe, updating recovery streaks and state. */
export async function reprobeSource(sourceId: string, actor = "system"): Promise<ReprobeResult | null> {
  const source = await loadSourceRow(sourceId);
  if (!source) return null;
  const settings = await getSettings();
  const result = await probeWithTimeout(source, settings.phase_a_timeout_ms);
  const row = await applyProbeOutcome(sourceId, result, { actor });
  return { sourceId, state: row.state, reason: row.reason, ok: result.ok, metrics: result.metrics };
}

/** Quarantined or pending-review sources due for a low-frequency probe. */
export async function dueReprobes(): Promise<string[]> {
  const settings = await getSettings();
  const rows = await sql<{ source_id: string; domain: string | null }[]>`
    SELECT st.source_id, e.domain FROM source_eval_states st
    LEFT JOIN source_eval_pack_entries e ON e.source_id = st.source_id
    WHERE st.state IN ('quarantined', 'pending_review')
      AND st.next_probe_at IS NOT NULL AND st.next_probe_at <= now()
      AND coalesce(e.status, 'local') NOT IN ('pending', 'deprecated')
    ORDER BY st.next_probe_at LIMIT 50`;
  const out: string[] = [];
  for (const row of rows) {
    if (row.domain && settings.domain_auto_run[row.domain] === false) continue;
    await reprobeSource(row.source_id, "system");
    out.push(row.source_id);
  }
  return out;
}

export async function guardStatesFor(sourceIds?: string[]): Promise<GuardRow[]> {
  return sourceIds?.length
    ? sql<GuardRow[]>`SELECT source_id, state, reason, fail_streak, structural_streak, recovery_streak, last_probe_at,
        next_probe_at, override_by, detail, updated_at FROM source_eval_states WHERE source_id = ANY(${sourceIds}::text[])`
    : sql<GuardRow[]>`SELECT source_id, state, reason, fail_streak, structural_streak, recovery_streak, last_probe_at,
        next_probe_at, override_by, detail, updated_at FROM source_eval_states ORDER BY source_id`;
}

export async function stateLog(sourceId: string, limit = 20) {
  return sql<{ id: number; from_state: string | null; to_state: string; reason: string; actor: string; detail: Record<string, unknown>; created_at: Date }[]>`
    SELECT id, from_state, to_state, reason, actor, detail, created_at FROM source_eval_state_log
    WHERE source_id = ${sourceId} ORDER BY id DESC LIMIT ${limit}`;
}
