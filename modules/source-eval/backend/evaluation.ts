// Phase A diagnostics, Phase B limited first evaluation, exposures, sampling, admin feedback and stats.
import { randomUUID } from "node:crypto";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { queueProcessing } from "@aihot/backend/jobs/content";
import { modelFor } from "@aihot/backend/editorial/models";
import { MODELS } from "@aihot/backend/providers/llm";
import { getSettings, type ModuleSettings } from "./settings.ts";
import { applyAuditOutcome, applyProbeOutcome, type GuardState } from "./guard.ts";
import { loadSourceRow, probeWithTimeout, type ProbeMetrics } from "./probe.ts";
import { listedCondition, selectedCondition } from "@aihot/backend/publication/scope";

const PHASE_A_LOCK = "phase_a_lock";
const PHASE_B_LOCK = "phase_b_lock";

/** Acquire a lease row with an owner token under an advisory lock; malformed/stale rows can be reclaimed. */
async function acquireRunLease(key: string, staleMs: number): Promise<string | null> {
  const owner = randomUUID();
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`source-eval-lease:${key}`}))`;
    const row = await tx<{ value: unknown; updated_at: Date }[]>`SELECT value, updated_at FROM source_eval_settings WHERE key = ${key}`;
    if (row && row[0]) {
      const value = row[0].value && typeof row[0].value === "object" ? row[0].value as Record<string, unknown> : {};
      const expiresRaw = value.expiresAt;
      const atRaw = value.at;
      const expires = typeof expiresRaw === "string" ? Date.parse(expiresRaw) : NaN;
      const at = typeof atRaw === "string" ? Date.parse(atRaw) : NaN;
      const updated = new Date(row[0].updated_at).getTime();
      if (Number.isFinite(at) || Number.isFinite(expires)) {
        const candidates: number[] = [];
        if (Number.isFinite(at)) candidates.push(at + staleMs);
        if (Number.isFinite(expires)) candidates.push(expires);
        if (Number.isFinite(updated)) candidates.push(updated + staleMs);
        const until = Math.min(...candidates);
        if (Number.isFinite(until) && until > Date.now()) return null;
      }
    }
    const now = Date.now();
    await tx`INSERT INTO source_eval_settings (key, value, updated_at) VALUES (${key}, ${tx.json({ at: new Date(now).toISOString(), expiresAt: new Date(now + staleMs).toISOString(), owner } as never)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return owner;
  });
}

async function releaseRunLease(key: string, owner: string): Promise<void> {
  await sql`DELETE FROM source_eval_settings WHERE key = ${key} AND value->>'owner' = ${owner}`;
}

function blockedDomains(settings: ModuleSettings): string[] {
  return Object.entries(settings.domain_auto_run).filter(([, enabled]) => enabled === false).map(([domain]) => domain);
}

export interface SliceKey {
  domain: string;
  country: string;
  dimension: string;
  sourceId: string;
}

export async function sliceForSource(sourceId: string): Promise<SliceKey> {
  const [entry] = await sql<{ domain: string; country: string; dimension: string }[]>`
    SELECT domain, country, dimension FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  return {
    domain: entry?.domain ?? "",
    country: entry?.country ?? "",
    dimension: entry?.dimension ?? "",
    sourceId,
  };
}

function sliceKey(s: SliceKey) {
  return `${s.domain}\u0000${s.country}\u0000${s.dimension}\u0000${s.sourceId}`;
}

async function auditReviewFor(sourceId: string): Promise<{ review: boolean; note: string | null }> {
  const [entry] = await sql<{ source: { verification?: { notes?: string; reachable?: boolean } } }[]>`
    SELECT source FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  const notes = entry?.source?.verification?.notes ?? "";
  if (/建议下线/.test(notes)) return { review: true, note: notes };
  if (entry?.source?.verification?.reachable === false) return { review: true, note: notes || "上轮本机不可验证" };
  return { review: false, note: null };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let firstError: unknown;
  let failed = false;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    for (;;) {
      if (failed) return;
      const index = next++;
      if (index >= items.length) return;
      try {
        out[index] = await fn(items[index]!);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  });
  // Wait for already-started workers to settle before the caller releases the Phase A lease.
  await Promise.all(workers);
  if (failed) throw firstError;
  return out;
}

export interface PhaseAResult {
  runId: number;
  counts: Record<GuardState, number>;
  total: number;
  notes: string;
}

export async function runPhaseA(opts: { actor?: string; resumeRunId?: number } = {}): Promise<PhaseAResult> {
  const settings = await getSettings();
  const emptyCounts = (): Record<GuardState, number> => ({ normal: 0, degraded: 0, quarantined: 0, pending_review: 0 });
  const lockOwner = await acquireRunLease(PHASE_A_LOCK, 30 * 60_000);
  if (!lockOwner) {
    const [latest] = await sql<{ id: number }[]>`SELECT id FROM source_eval_runs WHERE kind = 'phase_a' ORDER BY id DESC LIMIT 1`;
    return { runId: latest?.id ?? 0, counts: emptyCounts(), total: 0, notes: "Phase A 已在运行中" };
  }
  let runId = opts.resumeRunId ?? 0;
  try {
    const allSources = await sql<{ id: string; domain: string | null }[]>`
      SELECT s.id, e.domain FROM sources s LEFT JOIN source_eval_pack_entries e ON e.source_id = s.id
      WHERE s.enabled = true AND coalesce(e.status, 'local') NOT IN ('pending', 'deprecated') ORDER BY s.id`;
    const sources = allSources.filter((row) => !row.domain || settings.domain_auto_run[row.domain] !== false);
    const counts = emptyCounts();
    const skipIds = new Set<string>();
    const allowedIds = new Set(sources.map((row) => row.id));
    if (opts.resumeRunId) {
      runId = opts.resumeRunId;
      await sql`UPDATE source_eval_runs SET status = 'running', reason = '', finished_at = NULL WHERE id = ${runId}`;
      const prior = await sql<{ source_id: string; state: GuardState }[]>`SELECT source_id, state FROM source_eval_diagnoses WHERE run_id = ${runId}`;
      for (const row of prior) {
        if (!allowedIds.has(row.source_id)) continue;
        skipIds.add(row.source_id);
        if (row.state in counts) counts[row.state] += 1;
      }
    } else {
      const [run] = await sql<{ id: number }[]>`INSERT INTO source_eval_runs (kind, status, progress) VALUES ('phase_a', 'running', '{}'::jsonb) RETURNING id`;
      runId = run!.id;
    }
    const todo = sources.filter((row) => !skipIds.has(row.id));
    const progress: { total: number; done: number; counts: Record<GuardState, number> } = { total: sources.length, done: skipIds.size, counts };
    const updateProgress = async () => {
      await sql`UPDATE source_eval_runs SET progress = ${sql.json(progress as never)} WHERE id = ${runId}`;
    };
    const actor = opts.actor ?? "diagnosis";
    await mapLimit(todo, settings.phase_a_concurrency, async (source) => {
      const row = await loadSourceRow(source.id);
      if (!row) return;
      const audit = await auditReviewFor(source.id);
      let state: GuardState;
      let reason: string;
      let metrics: ProbeMetrics = { httpStatus: null, items: 0, undated: 0, duplicates: 0, selectorHits: 0, sampleTitles: [], ms: 0 };
      let probeError: string | null = null;
      if (audit.review) {
        const changed = await applyAuditOutcome(source.id, actor, { metrics });
        state = changed.state;
        reason = changed.reason;
      } else {
        const result = await probeWithTimeout(row, settings.phase_a_timeout_ms);
        metrics = result.metrics;
        probeError = result.error ?? null;
        const changed = await applyProbeOutcome(source.id, result, { actor, confirmations: settings.structural_confirmations });
        state = changed.state;
        reason = changed.reason;
      }
      const detail = {
        phaseA: runId,
        metrics,
        ...(probeError ? { error: probeError } : {}),
        ...(audit.note ? { auditNote: audit.note } : {}),
      };
      await sql`INSERT INTO source_eval_diagnoses (source_id, run_id, state, reason, metrics, checked_at)
        VALUES (${source.id}, ${runId}, ${state}, ${reason}, ${sql.json(detail as never)}, now())
        ON CONFLICT (source_id) DO UPDATE SET run_id = EXCLUDED.run_id, state = EXCLUDED.state,
          reason = EXCLUDED.reason, metrics = EXCLUDED.metrics, checked_at = now()`;
      counts[state] += 1;
      progress.done += 1;
      if (progress.done % 10 === 0) await updateProgress();
    });
    await updateProgress();
    await sql`UPDATE source_eval_runs SET status = 'completed', reason = '', progress = ${sql.json(progress as never)}, finished_at = now() WHERE id = ${runId}`;
    return { runId, counts, total: sources.length, notes: "诊断结果只代表执行诊断时的本机网络" };
  } catch (error) {
    if (runId) await sql`UPDATE source_eval_runs SET status = 'failed', reason = 'interrupted', finished_at = now() WHERE id = ${runId}`.catch(() => {});
    throw error;
  } finally {
    await releaseRunLease(PHASE_A_LOCK, lockOwner);
  }
}

export interface PhaseBResult {
  runId: number;
  status: "completed" | "paused" | "waiting";
  reason: string;
  eligible: number;
  selected: number;
  queued: number;
  cap: number;
}

/** Conservative number of additional articles the scoring model budget can cover (5 paid calls each).
 *  Returns null when the deployment has no known scoring budget row. */
export async function phaseBudgetAllowance(): Promise<number | null> {
  try {
    const model = await modelFor("score");
    const service = MODELS[model]?.service;
    if (!service) return null;
    const [budget] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`
      SELECT per_minute, per_hour, per_day FROM budgets WHERE service = ${service}`;
    if (!budget) return null;
    const [used] = await sql<{ minute: number; hour: number; day: number }[]>`
      SELECT count(*) FILTER (WHERE started_at > now() - interval '1 minute')::int AS minute,
             count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour,
             count(*)::int AS day
      FROM receipt_attempts WHERE service = ${service} AND origin = 'live' AND started_at > now() - interval '1 day'`;
    const [backlog] = await sql<{ queued: number }[]>`
      SELECT count(*)::int AS queued FROM articles
      WHERE processing_state = 'new' AND processing_queued_at IS NOT NULL`;
    const reservedCalls = (backlog?.queued ?? 0) * 5;
    const remaining = Math.min(
      budget.per_minute === 0 ? 0 : budget.per_minute - used!.minute,
      budget.per_hour === 0 ? 0 : budget.per_hour - used!.hour,
      budget.per_day === 0 ? 0 : budget.per_day - used!.day,
    );
    return Math.max(0, Math.floor((remaining - reservedCalls) / 5));
  } catch {
    // Fail closed: when the budget cannot be verified, allow no new paid work.
    return 0;
  }
}

/** Whether the scoring model's live paid-call budget is already exhausted (safe to call before queueing). */
export async function phaseBudgetExhausted(): Promise<boolean> {
  const allowance = await phaseBudgetAllowance();
  return allowance !== null && allowance <= 0;
}

async function eligiblePhaseBSources(settings: ModuleSettings): Promise<Array<{ id: string; domain: string | null }>> {
  const blocked = blockedDomains(settings);
  return sql<{ id: string; domain: string | null }[]>`
    SELECT s.id, e.domain FROM sources s
    LEFT JOIN source_eval_states st ON st.source_id = s.id
    LEFT JOIN source_eval_pack_entries e ON e.source_id = s.id
    WHERE s.enabled = true
      AND coalesce(st.state, 'normal') IN ('normal', 'degraded')
      AND coalesce(e.status, 'local') NOT IN ('pending', 'deprecated')
      AND s.kind NOT IN ('mp_account', 'external')
      AND NOT (coalesce(e.domain, '') = ANY(${blocked}::text[]))`;
}

async function hasPendingEligiblePhaseBArticles(settings: ModuleSettings): Promise<boolean> {
  const blocked = blockedDomains(settings);
  const [pending] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n
    FROM articles a
    JOIN sources s ON s.id = a.source_id
    LEFT JOIN source_eval_states st ON st.source_id = s.id
    LEFT JOIN source_eval_pack_entries e ON e.source_id = s.id
    WHERE coalesce(a.published_at, a.discovered_at) >= now() - make_interval(days => ${settings.phase_b_window_days})
      AND a.processing_state = 'new' AND a.processing_queued_at IS NULL
      AND s.enabled = true
      AND coalesce(st.state, 'normal') IN ('normal', 'degraded')
      AND coalesce(e.status, 'local') NOT IN ('pending', 'deprecated')
      AND s.kind NOT IN ('mp_account', 'external')
      AND NOT (coalesce(e.domain, '') = ANY(${blocked}::text[]))`;
  return (pending?.n ?? 0) > 0;
}

export async function runPhaseB(opts: { actor?: string } = {}): Promise<PhaseBResult> {
  const settings = await getSettings();
  const lockOwner = await acquireRunLease(PHASE_B_LOCK, 15 * 60_000);
  if (!lockOwner) {
    const [latest] = await sql<{ id: number }[]>`SELECT id FROM source_eval_runs WHERE kind = 'phase_b' ORDER BY id DESC LIMIT 1`;
    return { runId: latest?.id ?? 0, status: "paused", reason: "phase_b_running", eligible: 0, selected: 0, queued: 0, cap: settings.phase_b_max_items };
  }
  try {
    return await runPhaseBUnlocked(opts, settings);
  } finally {
    await releaseRunLease(PHASE_B_LOCK, lockOwner);
  }
}

async function runPhaseBUnlocked(opts: { actor?: string }, settings: ModuleSettings): Promise<PhaseBResult> {
  const [run] = await sql<{ id: number }[]>`INSERT INTO source_eval_runs (kind, status, progress) VALUES ('phase_b', 'running', '{}'::jsonb) RETURNING id`;
  const runId = run!.id;
  try {
    if (settings.model_calls_paused || !config.modelCallsEnabled) {
      const reason = settings.model_calls_paused ? "model_calls_paused" : "model_calls_disabled";
      await sql`UPDATE source_eval_runs SET status = 'paused', reason = ${reason}, finished_at = now() WHERE id = ${runId}`;
      return { runId, status: "paused", reason, eligible: 0, selected: 0, queued: 0, cap: settings.phase_b_max_items };
    }
    const eligible = await eligiblePhaseBSources(settings);
    const ids = eligible.map((row) => row.id);
    let queued = 0;
    let selectedCount = 0;
    let pausedReason = "";
    let totalCandidates = 0;
    if (ids.length) {
      const all = await sql<{ id: string }[]>`
        WITH ranked AS (
          SELECT a.id, row_number() OVER (PARTITION BY a.source_id ORDER BY coalesce(a.published_at, a.discovered_at) DESC, a.id DESC) AS rn
          FROM articles a
          WHERE a.source_id = ANY(${ids}::text[])
            AND a.processing_state = 'new' AND a.processing_queued_at IS NULL
            AND coalesce(a.published_at, a.discovered_at) >= now() - make_interval(days => ${settings.phase_b_window_days})
        )
        SELECT id FROM ranked WHERE rn <= ${settings.phase_b_per_source} ORDER BY id`;
      totalCandidates = all.length;
      const selected = all.slice(0, settings.phase_b_max_items);
      selectedCount = selected.length;
      const allowance = await phaseBudgetAllowance();
      const byBudget = allowance === null ? selected : selected.slice(0, allowance);
      if (allowance !== null && byBudget.length < selected.length) pausedReason = "budget_exhausted";
      for (const row of byBudget) {
        await queueProcessing(row.id);
        queued += 1;
      }
      if (!pausedReason && totalCandidates > settings.phase_b_max_items) pausedReason = "item_cap";
    }
    const status: PhaseBResult["status"] = totalCandidates === 0 ? "waiting" : pausedReason ? "paused" : "completed";
    const finalReason = totalCandidates === 0 ? "no_articles_yet" : pausedReason;
    const progress = {
      eligible: ids.length, candidates: totalCandidates, selected: selectedCount, queued,
      cap: settings.phase_b_max_items, perSource: settings.phase_b_per_source,
      windowDays: settings.phase_b_window_days, actor: opts.actor ?? "first-run",
    };
    await sql`UPDATE source_eval_runs SET status = ${status}, reason = ${finalReason}, progress = ${sql.json(progress as never)}, finished_at = now() WHERE id = ${runId}`;
    return { runId, status, reason: finalReason, eligible: ids.length, selected: selectedCount, queued, cap: settings.phase_b_max_items };
  } catch (error) {
    await sql`UPDATE source_eval_runs SET status = 'failed', reason = 'interrupted', finished_at = now() WHERE id = ${runId}`.catch(() => {});
    throw error;
  }
}

/** Automatic first run: Phase A once, then Phase B once after Phase A completes. Both remain manual-rerunnable. */
export async function runFirstRun(): Promise<{ action: "none" | "phase_a" | "phase_b"; result?: unknown }> {
  const settings = await getSettings();
  if (!settings.auto_run_enabled) return { action: "none" };
  const [phaseA] = await sql<{ id: number; status: string; reason: string; started_at: Date }[]>`
    SELECT id, status, reason, started_at FROM source_eval_runs WHERE kind = 'phase_a' ORDER BY id DESC LIMIT 1`;
  if (!phaseA) {
    const result = await runPhaseA({ actor: "first-run" });
    return { action: "phase_a", result };
  }
  if (phaseA.status === "running") {
    // A crashed process leaves its run 'running'; resume the same run after 30 minutes, skipping persisted diagnoses.
    if (Date.now() - new Date(phaseA.started_at).getTime() < 30 * 60_000) return { action: "none" };
    const result = await runPhaseA({ actor: "first-run", resumeRunId: phaseA.id });
    return { action: "phase_a", result };
  }
  if (phaseA.status === "failed" && phaseA.reason === "interrupted") {
    const result = await runPhaseA({ actor: "first-run", resumeRunId: phaseA.id });
    return { action: "phase_a", result };
  }
  if (phaseA.status !== "completed") return { action: "none" };
  const [phaseB] = await sql<{ id: number; status: string; reason: string; progress: Record<string, unknown>; started_at: Date }[]>`
    SELECT id, status, reason, progress, started_at FROM source_eval_runs WHERE kind = 'phase_b' ORDER BY id DESC LIMIT 1`;
  if (!phaseB) {
    const result = await runPhaseB({ actor: "first-run" });
    return { action: "phase_b", result };
  }
  if (phaseB.status === "running" && Date.now() - new Date(phaseB.started_at).getTime() > 15 * 60_000) {
    const result = await runPhaseB({ actor: "first-run" });
    if (result.reason === "phase_b_running") return { action: "none" };
    await sql`UPDATE source_eval_runs SET status = 'failed', reason = 'interrupted', finished_at = now() WHERE id = ${phaseB.id}`;
    return { action: "phase_b", result };
  }
  const waitingOrUnblocked =
    phaseB.status === "waiting"
    || (phaseB.status === "failed" && phaseB.reason === "interrupted")
    || (phaseB.status === "paused" && (
      (phaseB.reason === "item_cap" && settings.phase_b_max_items > Number(phaseB.progress.cap ?? settings.phase_b_max_items))
      || (phaseB.reason === "budget_exhausted" && ((await phaseBudgetAllowance()) ?? 0) > 0)
      || ((phaseB.reason === "model_calls_paused" || phaseB.reason === "model_calls_disabled") && !settings.model_calls_paused && config.modelCallsEnabled)
    ));
  if (waitingOrUnblocked) {
    if (!(await hasPendingEligiblePhaseBArticles(settings))) return { action: "none" };
    const result = await runPhaseB({ actor: "first-run" });
    if (result.reason === "phase_b_running") return { action: "none" };
    if (phaseB.status !== "failed") {
      await sql`UPDATE source_eval_runs SET status = 'superseded', finished_at = now() WHERE id = ${phaseB.id}`;
    }
    return { action: "phase_b", result };
  }
  return { action: "none" };
}

export async function phaseStatus() {
  const [phaseA] = await sql<{ id: number; status: string; reason: string; progress: Record<string, unknown>; started_at: Date; finished_at: Date | null }[]>`
    SELECT id, status, reason, progress, started_at, finished_at FROM source_eval_runs WHERE kind = 'phase_a' ORDER BY id DESC LIMIT 1`;
  const [phaseB] = await sql<{ id: number; status: string; reason: string; progress: Record<string, unknown>; started_at: Date; finished_at: Date | null }[]>`
    SELECT id, status, reason, progress, started_at, finished_at FROM source_eval_runs WHERE kind = 'phase_b' ORDER BY id DESC LIMIT 1`;
  const runs = await sql<{ id: number; kind: string; status: string; reason: string; progress: Record<string, unknown>; started_at: Date; finished_at: Date | null }[]>`
    SELECT id, kind, status, reason, progress, started_at, finished_at FROM source_eval_runs ORDER BY id DESC LIMIT 20`;
  return { phaseA: phaseA ?? null, phaseB: phaseB ?? null, runs };
}

/** Record one deduplicated public-surface exposure per listed report (no reader identity, hidden categories excluded). */
export async function recordPublicExposures(now = new Date()): Promise<number> {
  const inserted = await sql<{ article_id: string }[]>`
    INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension)
    SELECT p.article_id, 'public', 'lifetime', p.source_id,
      coalesce(e.domain, ''), coalesce(e.country, ''), coalesce(e.dimension, '')
    FROM publications p
    LEFT JOIN source_eval_pack_entries e ON e.source_id = p.source_id
    WHERE (${listedCondition(now)} OR ${selectedCondition(now)})
    ON CONFLICT (article_id, surface, bucket) DO NOTHING
    RETURNING article_id`;
  return inserted.length;
}

/** Ensure today's per-domain unselected/pending sample queue exists and record sample exposures. */
export async function ensureDailySample(now = new Date()): Promise<number> {
  const settings = await getSettings();
  const day = now.toISOString().slice(0, 10);
  const domains = await sql<{ domain: string }[]>`SELECT DISTINCT domain FROM source_eval_pack_entries WHERE domain <> '' ORDER BY domain`;
  let created = 0;
  for (const { domain } of domains) {
    const picks = await sql<{ article_id: string; source_id: string; country: string; dimension: string }[]>`
      SELECT p.article_id, p.source_id, e.country, e.dimension
      FROM publications p JOIN source_eval_pack_entries e ON e.source_id = p.source_id
      WHERE ${listedCondition(now)} AND NOT p.selected AND e.domain = ${domain}
        AND NOT EXISTS (SELECT 1 FROM source_eval_samples s WHERE s.day = ${day}::date AND s.domain = ${domain} AND s.article_id = p.article_id)
      ORDER BY p.timeline_at DESC LIMIT ${settings.sample_quota_per_domain}`;
    for (const pick of picks) {
      const inserted = await sql<{ article_id: string }[]>`
        INSERT INTO source_eval_samples (day, domain, article_id) VALUES (${day}::date, ${domain}, ${pick.article_id})
        ON CONFLICT (day, domain, article_id) DO NOTHING RETURNING article_id`;
      if (!inserted.length) continue;
      created += 1;
      await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension)
        VALUES (${pick.article_id}, 'sample', ${`sample:${day}:${domain}`}, ${pick.source_id}, ${domain}, ${pick.country}, ${pick.dimension})
        ON CONFLICT (article_id, surface, bucket) DO NOTHING`;
    }
  }
  return created;
}

export async function listSampling(day = new Date().toISOString().slice(0, 10)) {
  return sql<{
    day: string; domain: string; article_id: string; title: string; source_id: string; source_name: string;
    verdict: string | null; note: string | null; exposure_bucket: string | null;
  }[]>`
    SELECT s.day::text AS day, s.domain, s.article_id, p.title, p.source_id, src.name AS source_name,
           f.verdict, f.note, x.bucket AS exposure_bucket
    FROM source_eval_samples s
    JOIN publications p ON p.article_id = s.article_id
    JOIN sources src ON src.id = p.source_id
    LEFT JOIN source_eval_feedback f ON f.article_id = s.article_id
    LEFT JOIN source_eval_exposures x ON x.article_id = s.article_id AND x.surface = 'sample'
    WHERE s.day = ${day}::date
    ORDER BY s.domain, s.article_id`;
}

export async function setFeedback(input: { articleId: string; verdict: "useful" | "useless" | "inaccurate"; note?: string; actor: string }) {
  if (!["useful", "useless", "inaccurate"].includes(input.verdict)) throw Object.assign(new Error("unknown feedback verdict"), { statusCode: 400 });
  const [article] = await sql<{ source_id: string }[]>`SELECT source_id FROM articles WHERE id = ${input.articleId}`;
  if (!article) throw Object.assign(new Error("article not found"), { statusCode: 404 });
  const [exposed] = await sql<{ domain: string; country: string; dimension: string }[]>`
    SELECT domain, country, dimension FROM source_eval_exposures
    WHERE article_id = ${input.articleId} ORDER BY recorded_at DESC, id DESC LIMIT 1`;
  const slice = exposed ?? await sliceForSource(article.source_id);
  const [row] = await sql<{ article_id: string; verdict: string; note: string; domain: string; country: string; dimension: string; source_id: string; actor: string }[]>`
    INSERT INTO source_eval_feedback (article_id, verdict, note, source_id, domain, country, dimension, actor, updated_at)
    VALUES (${input.articleId}, ${input.verdict}, ${input.note ?? ""}, ${article.source_id}, ${slice.domain}, ${slice.country}, ${slice.dimension}, ${input.actor}, now())
    ON CONFLICT (article_id) DO UPDATE SET verdict = EXCLUDED.verdict, note = EXCLUDED.note, actor = EXCLUDED.actor, updated_at = now(),
      reviewed_at = NULL, review_note = ''
    RETURNING article_id, verdict, note, domain, country, dimension, source_id, actor`;
  return row!;
}

export async function deleteFeedback(articleId: string): Promise<boolean> {
  const rows = await sql`DELETE FROM source_eval_feedback WHERE article_id = ${articleId} RETURNING article_id`;
  return rows.length > 0;
}

export async function listFeedback(limit = 100) {
  return sql<{
    article_id: string; verdict: string; note: string; source_id: string; domain: string; country: string; dimension: string;
    actor: string; updated_at: Date; reviewed_at: Date | null; review_note: string; title: string | null; source_name: string;
  }[]>`
    SELECT f.article_id, f.verdict, f.note, f.source_id, f.domain, f.country, f.dimension, f.actor, f.updated_at,
           f.reviewed_at, f.review_note, p.title, src.name AS source_name
    FROM source_eval_feedback f
    LEFT JOIN publications p ON p.article_id = f.article_id
    LEFT JOIN sources src ON src.id = f.source_id
    ORDER BY f.updated_at DESC LIMIT ${limit}`;
}

export async function reviewInaccurateFeedback(articleId: string, note: string, _actor: string) {
  const [row] = await sql<{ article_id: string; verdict: string; reviewed_at: Date; review_note: string; actor: string }[]>`
    UPDATE source_eval_feedback SET reviewed_at = now(), review_note = ${note}
    WHERE article_id = ${articleId} AND verdict = 'inaccurate'
    RETURNING article_id, verdict, reviewed_at, review_note, actor`;
  if (!row) throw Object.assign(new Error("inaccurate feedback not found"), { statusCode: 404 });
  return row;
}

export interface SliceStats {
  domain: string;
  country: string;
  dimension: string;
  sourceId: string;
  exposures: number;
  useful: number;
  useless: number;
  inaccurate: number;
  sampleCount: number;
  hitRate: number;
  falseRate: number;
  coverage: number;
}

export async function feedbackStats(): Promise<SliceStats[]> {
  const exposures = await sql<{ source_id: string; domain: string; country: string; dimension: string; exposures: number }[]>`
    SELECT source_id, domain, country, dimension, count(*)::int AS exposures
    FROM source_eval_exposures GROUP BY source_id, domain, country, dimension`;
  const feedback = await sql<{
    source_id: string; domain: string; country: string; dimension: string;
    useful: number; useless: number; inaccurate: number; sample_count: number;
  }[]>`
    SELECT f.source_id, f.domain, f.country, f.dimension,
      count(*) FILTER (WHERE f.verdict = 'useful')::int AS useful,
      count(*) FILTER (WHERE f.verdict = 'useless')::int AS useless,
      count(*) FILTER (WHERE f.verdict = 'inaccurate')::int AS inaccurate,
      count(*)::int AS sample_count
    FROM source_eval_feedback f
    WHERE EXISTS (SELECT 1 FROM source_eval_exposures x WHERE x.article_id = f.article_id)
    GROUP BY f.source_id, f.domain, f.country, f.dimension`;
  const map = new Map<string, SliceStats>();
  for (const row of exposures) {
    const key = `${row.domain}\u0000${row.country}\u0000${row.dimension}\u0000${row.source_id}`;
    map.set(key, {
      domain: row.domain, country: row.country, dimension: row.dimension, sourceId: row.source_id,
      exposures: row.exposures, useful: 0, useless: 0, inaccurate: 0, sampleCount: 0,
      hitRate: 0, falseRate: 0, coverage: 0,
    });
  }
  for (const row of feedback) {
    const key = `${row.domain}\u0000${row.country}\u0000${row.dimension}\u0000${row.source_id}`;
    const stat = map.get(key) ?? {
      domain: row.domain, country: row.country, dimension: row.dimension, sourceId: row.source_id,
      exposures: 0, useful: 0, useless: 0, inaccurate: 0, sampleCount: 0, hitRate: 0, falseRate: 0, coverage: 0,
    };
    stat.useful = row.useful;
    stat.useless = row.useless;
    stat.inaccurate = row.inaccurate;
    stat.sampleCount = row.sample_count;
    map.set(key, stat);
  }
  return [...map.values()].map((stat) => ({
    ...stat,
    hitRate: stat.exposures > 0 ? stat.useful / stat.exposures : 0,
    falseRate: stat.exposures > 0 ? (stat.useless + stat.inaccurate) / stat.exposures : 0,
    coverage: stat.exposures > 0 ? stat.sampleCount / stat.exposures : 0,
  })).sort((a, b) => `${a.domain}\0${a.country}\0${a.sourceId}`.localeCompare(`${b.domain}\0${b.country}\0${b.sourceId}`));
}

export { sliceKey };
