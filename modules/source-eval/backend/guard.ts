// Four-state health guard: normal, degraded, quarantined, pending_review. Transient failures back off
// without isolation; structural failures degrade then isolate after repeated confirmation; isolated
// sources are probed every seven days and restored after two consecutive passes.
import { sql } from "@aihot/backend/db";
import { getSettings } from "./settings.ts";
import { loadSourceRow, probeWithTimeout, type ProbeMetrics } from "./probe.ts";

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

export async function getGuardState(sourceId: string): Promise<GuardRow> {
  const [row] = await sql<GuardRow[]>`SELECT source_id, state, reason, fail_streak, structural_streak, recovery_streak,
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
): Promise<GuardRow> {
  const before = await getGuardState(sourceId);
  const next = {
    fail_streak: patch.fail_streak ?? before.fail_streak,
    structural_streak: patch.structural_streak ?? before.structural_streak,
    recovery_streak: patch.recovery_streak ?? before.recovery_streak,
    last_probe_at: patch.last_probe_at !== undefined ? patch.last_probe_at : before.last_probe_at,
    next_probe_at: patch.next_probe_at !== undefined ? patch.next_probe_at : before.next_probe_at,
    override_by: patch.override_by !== undefined ? patch.override_by : before.override_by,
    detail: { ...before.detail, ...detail, ...(patch.detail ?? {}) },
  };
  const [row] = await sql<GuardRow[]>`
    INSERT INTO source_eval_states (source_id, state, reason, fail_streak, structural_streak, recovery_streak,
      last_probe_at, next_probe_at, override_by, detail, updated_at)
    VALUES (${sourceId}, ${to}, ${reason}, ${next.fail_streak}, ${next.structural_streak}, ${next.recovery_streak},
      ${next.last_probe_at}, ${next.next_probe_at}, ${next.override_by}, ${sql.json(next.detail as never)}, now())
    ON CONFLICT (source_id) DO UPDATE SET state = EXCLUDED.state, reason = EXCLUDED.reason,
      fail_streak = EXCLUDED.fail_streak, structural_streak = EXCLUDED.structural_streak,
      recovery_streak = EXCLUDED.recovery_streak, last_probe_at = EXCLUDED.last_probe_at,
      next_probe_at = EXCLUDED.next_probe_at, override_by = EXCLUDED.override_by,
      detail = EXCLUDED.detail, updated_at = now()
    RETURNING source_id, state, reason, fail_streak, structural_streak, recovery_streak,
      last_probe_at, next_probe_at, override_by, detail, updated_at`;
  if (before.state !== to || before.reason !== reason) {
    await sql`INSERT INTO source_eval_state_log (source_id, from_state, to_state, reason, actor, detail)
      VALUES (${sourceId}, ${before.state}, ${to}, ${reason}, ${actor}, ${sql.json(detail as never)})`;
  }
  return row!;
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
  const before = await getGuardState(input.sourceId);
  const confirmations = Math.max(1, settings.structural_confirmations);
  const error = input.error ?? "";
  const detail = { lastFound: input.found, lastError: error.slice(0, 300), ...input.detail };
  if (input.status === "ok" && input.found > 0) {
    const [median] = await sql<{ median: number | null }[]>`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY found_count)::float AS median
      FROM (SELECT found_count FROM fetch_runs WHERE source_id = ${input.sourceId} AND status = 'ok'
            ORDER BY id DESC OFFSET 1 LIMIT 20) prior_runs`;
    const dropped = median?.median != null && median.median >= 5 && input.found <= median.median * 0.2;
    if (dropped) {
      const streak = before.structural_streak + 1;
      const nextState: GuardState = before.state === "quarantined" || streak >= confirmations ? "quarantined" : "degraded";
      await transitionState(input.sourceId, nextState, "item_drop", "system", { ...detail, median: median!.median }, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0,
        next_probe_at: nextState === "quarantined" ? new Date(Date.now() + WEEK_MS) : null,
      });
      return;
    }
    if (before.state === "quarantined") {
      const passes = before.recovery_streak + 1;
      if (passes < 2) {
        await transitionState(input.sourceId, "quarantined", "probe_passed_once", "system", detail, {
          recovery_streak: passes, last_probe_at: new Date(), next_probe_at: new Date(Date.now() + WEEK_MS),
        });
        return;
      }
      await transitionState(input.sourceId, "normal", "probe_recovered", "system", detail, {
        fail_streak: 0, structural_streak: 0, recovery_streak: passes, last_probe_at: new Date(), next_probe_at: null,
      });
      return;
    }
    if (before.state !== "normal" || before.reason !== "ok") {
      await transitionState(input.sourceId, "normal", "ok", "system", detail, {
        fail_streak: 0, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
      });
    } else {
      await sql`UPDATE source_eval_states SET detail = ${sql.json({ ...before.detail, ...detail } as never)}, updated_at = now() WHERE source_id = ${input.sourceId}`;
    }
    return;
  }
  if (input.status === "ok") {
    const streak = before.structural_streak + 1;
    if (streak >= confirmations) {
      await transitionState(input.sourceId, "quarantined", "zero_items", "system", detail, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
      });
    } else {
      await transitionState(input.sourceId, "degraded", "zero_items", "system", detail, {
        fail_streak: 0, structural_streak: streak, recovery_streak: 0, next_probe_at: null,
      });
    }
    return;
  }
  const network = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|fetch failed|network/i.test(error);
  const structural = /no items|selector|parse|unsupported config|\b404\b|\b410\b|invalid html|challenge/i.test(error);
  if (before.state === "quarantined") {
    await transitionState(input.sourceId, "quarantined", before.reason, "system", detail, {
      fail_streak: before.fail_streak + 1, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
    });
    return;
  }
  if (network && !structural) {
    await transitionState(input.sourceId, "degraded", "network_unreachable", "system", detail, {
      fail_streak: before.fail_streak + 1, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
    });
    return;
  }
  if (structural) {
    const streak = before.structural_streak + 1;
    if (streak >= confirmations) {
      await transitionState(input.sourceId, "quarantined", "structural_failure", "system", detail, {
        fail_streak: before.fail_streak + 1, structural_streak: streak, recovery_streak: 0, next_probe_at: new Date(Date.now() + WEEK_MS),
      });
    } else {
      await transitionState(input.sourceId, "degraded", "structural_failure", "system", detail, {
        fail_streak: before.fail_streak + 1, structural_streak: streak, recovery_streak: 0, next_probe_at: null,
      });
    }
    return;
  }
  await transitionState(input.sourceId, "degraded", "transient_failure", "system", detail, {
    fail_streak: before.fail_streak + 1, structural_streak: 0, recovery_streak: 0, next_probe_at: null,
  });
}

/** Reasons automatic collection must skip a source; manual force fetches bypass this hook. */
export async function blockReason(sourceId: string): Promise<string | null> {
  const [entry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  if (entry?.status === "deprecated") return "deprecated";
  const state = await getGuardState(sourceId);
  if (state.state === "quarantined") return `quarantined:${state.reason}`;
  if (state.state === "pending_review") return `pending_review:${state.reason}`;
  return null;
}

export async function manualOverride(sourceId: string, state: GuardState, reason: string, actor: string): Promise<GuardRow> {
  if (!GUARD_STATES.includes(state)) throw Object.assign(new Error("unknown guard state"), { statusCode: 400 });
  const isProbeBlocked = state === "quarantined" || state === "pending_review";
  return transitionState(sourceId, state, reason || "manual_override", actor, { manual: true }, {
    fail_streak: 0, structural_streak: 0, recovery_streak: 0,
    next_probe_at: isProbeBlocked ? new Date(Date.now() + WEEK_MS) : null,
    override_by: actor,
  });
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
  const before = await getGuardState(sourceId);
  const result = await probeWithTimeout(source, settings.phase_a_timeout_ms);
  const now = new Date();
  if (result.ok) {
    if (before.state === "quarantined") {
      const passes = before.recovery_streak + 1;
      if (passes >= 2) {
        const row = await transitionState(sourceId, "normal", "probe_recovered", actor, { probe: result.metrics }, {
          recovery_streak: passes, fail_streak: 0, structural_streak: 0, last_probe_at: now, next_probe_at: null,
        });
        return { sourceId, state: row.state, reason: row.reason, ok: true, metrics: result.metrics };
      }
      const row = await transitionState(sourceId, "quarantined", "probe_passed_once", actor, { probe: result.metrics }, {
        recovery_streak: passes, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
      });
      return { sourceId, state: row.state, reason: row.reason, ok: true, metrics: result.metrics };
    }
    const row = await transitionState(sourceId, "normal", "probe_recovered", actor, { probe: result.metrics }, {
      recovery_streak: 0, fail_streak: 0, structural_streak: 0, last_probe_at: now, next_probe_at: null,
    });
    return { sourceId, state: row.state, reason: row.reason, ok: true, metrics: result.metrics };
  }
  const error = result.error ?? "probe_failed";
  const reason = result.network ? "network_unreachable" : result.structural ? "structural_failure" : "transient_failure";
  const keepQuarantine = before.state === "quarantined";
  const nextState: GuardState = keepQuarantine ? "quarantined" : result.network ? "pending_review" : "degraded";
  const row = await transitionState(sourceId, nextState, reason, actor, { probe: result.metrics, probeError: error }, {
    recovery_streak: 0, last_probe_at: now, next_probe_at: new Date(now.getTime() + WEEK_MS),
  });
  return { sourceId, state: row.state, reason: row.reason, ok: false, metrics: result.metrics };
}

/** Quarantined or pending-review sources due for a low-frequency probe. */
export async function dueReprobes(): Promise<string[]> {
  const rows = await sql<{ source_id: string }[]>`
    SELECT st.source_id FROM source_eval_states st
    WHERE st.state IN ('quarantined', 'pending_review')
      AND st.next_probe_at IS NOT NULL AND st.next_probe_at <= now()
      AND NOT EXISTS (SELECT 1 FROM source_eval_pack_entries e WHERE e.source_id = st.source_id AND e.status = 'deprecated')
    ORDER BY st.next_probe_at LIMIT 50`;
  const out: string[] = [];
  for (const row of rows) {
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
