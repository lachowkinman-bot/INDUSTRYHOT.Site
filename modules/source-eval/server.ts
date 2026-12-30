// The source-eval server module: admin API, schedules and the generic engine hooks it plugs into.
import type { ServerModule } from "@aihot/backend/modules";
import { config, credential } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { audit } from "@aihot/backend/audit";
import { CATEGORY_KEYS } from "@aihot/contracts/taxonomy";
import { adminRoute, body, param, q } from "./backend/http.ts";
import { DEFAULT_SETTINGS, getSettings, setSetting } from "./backend/settings.ts";
import { applySourceOverride, enablePackSource, listOverrides, listPackEntries, listPacks, resolveConflict, restoreOverride, syncBaselinePacks } from "./backend/packs.ts";
import { blockReason, dueReprobes, guardStatesFor, manualOverride, recordFetchOutcome, reprobeSource, stateLog, type GuardState } from "./backend/guard.ts";
import { deleteFeedback, ensureDailySample, feedbackStats, listFeedback, listSampling, phaseStatus, recordPublicExposures, reviewInaccurateFeedback, runFirstRun, runPhaseA, runPhaseB, setFeedback } from "./backend/evaluation.ts";
import { feedbackSummary, selectionAdjustment, setWeightPaused } from "./backend/weights.ts";
import { buildInsightReport, exportInsightData, importInsightData, importedSummary } from "./backend/insights.ts";
import { enableCandidate, extractOutboundCandidates, listCandidates, listSearchProviders, llmNominateCandidates, rejectCandidate, reprobeCandidate, searchProviderCandidates, submitCandidateUrl } from "./backend/candidates.ts";
import { loadSourceRow, probeSource } from "./backend/probe.ts";

const NON_USER_SETTINGS = new Set(["imported_summary", "sync_error"]);
const SETTING_KEYS = new Set(Object.keys(DEFAULT_SETTINGS).filter((key) => !NON_USER_SETTINGS.has(key)));
const BOOL_SETTINGS = new Set(["auto_run_enabled", "model_calls_paused", "weight_paused"]);
const INT_RANGES: Record<string, [number, number]> = {
  phase_a_concurrency: [1, 32],
  phase_a_timeout_ms: [500, 600_000],
  phase_b_per_source: [1, 50],
  phase_b_window_days: [1, 365],
  phase_b_max_items: [1, 5000],
  sample_quota_per_domain: [0, 100],
  structural_confirmations: [1, 20],
  weight_min_sample: [1, 1000],
  weight_half_life_days: [1, 3650],
};
const CATEGORY_SET = new Set<string>(CATEGORY_KEYS);

function badSetting(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function validateSettingsPayload(payload: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(payload)) {
    if (!SETTING_KEYS.has(key)) badSetting(`unknown setting ${key}`);
    if (BOOL_SETTINGS.has(key)) {
      if (typeof value !== "boolean") badSetting(`${key} must be boolean`);
      continue;
    }
    if (key in INT_RANGES) {
      const [min, max] = INT_RANGES[key]!;
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        badSetting(`${key} must be an integer between ${min} and ${max}`);
      }
      continue;
    }
    if (key === "hidden_categories") {
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && CATEGORY_SET.has(item))) {
        badSetting("hidden_categories must be an array of category keys");
      }
      continue;
    }
    if (key === "domain_auto_run") {
      if (!value || typeof value !== "object" || Array.isArray(value)
        || !Object.entries(value as Record<string, unknown>).every(([domain, item]) => CATEGORY_SET.has(domain) && typeof item === "boolean")) {
        badSetting("domain_auto_run must map category/domain keys to booleans");
      }
    }
  }
}

function requireCollecting(): void {
  if (!collecting()) throw Object.assign(new Error("COLLECT_ENABLED=false：采集总闸关闭，不能执行抓取或诊断"), { statusCode: 409 });
}

function intParam(req: Parameters<typeof param>[0], name = "id"): number {
  const raw = param(req, name);
  if (!/^\d+$/.test(raw)) throw Object.assign(new Error("invalid integer id"), { statusCode: 400 });
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw Object.assign(new Error("invalid integer id"), { statusCode: 400 });
  return parsed;
}

async function sourceRows(filters: Record<string, string | undefined>) {
  const [sources, entries, states, diagnoses, stats, recentItems] = await Promise.all([
    sql<{ id: string; name: string; kind: string; config: Record<string, unknown>; tier: string; participation_mode: string; interval_minutes: number; enabled: boolean; health: string; fail_count: number; last_ok_at: Date | null; last_error: string | null }[]>`
      SELECT id, name, kind, config, tier, participation_mode, interval_minutes, enabled, health, fail_count, last_ok_at, last_error FROM sources ORDER BY id`,
    listPackEntries(),
    guardStatesFor(),
    sql<{ source_id: string; run_id: number | null; state: string; reason: string; metrics: Record<string, unknown>; checked_at: Date }[]>`
      SELECT source_id, run_id, state, reason, metrics, checked_at FROM source_eval_diagnoses`,
    feedbackStats(),
    sql<{ source_id: string; title: string; timeline_at: Date }[]>`
      SELECT source_id, title, timeline_at FROM (
        SELECT source_id, title, timeline_at, row_number() OVER (PARTITION BY source_id ORDER BY timeline_at DESC, article_id DESC) AS rn
        FROM publications
      ) recent WHERE rn <= 3`,
  ]);
  const recentBySource = new Map<string, Array<{ title: string; timelineAt: Date }>>();
  for (const item of recentItems) {
    const list = recentBySource.get(item.source_id) ?? [];
    list.push({ title: item.title, timelineAt: item.timeline_at });
    recentBySource.set(item.source_id, list);
  }
  const entryMap = new Map(entries.map((entry) => [entry.source_id, entry]));
  const stateMap = new Map(states.map((state) => [state.source_id, state]));
  const diagMap = new Map(diagnoses.map((diag) => [diag.source_id, diag]));
  const statMap = new Map<string, typeof stats[number]>();
  for (const stat of stats) statMap.set(stat.sourceId, stat);
  const ids = new Set([...sources.map((source) => source.id), ...entries.map((entry) => entry.source_id)]);
  const rows: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const source = sources.find((s) => s.id === id) ?? null;
    const entry = entryMap.get(id);
    const state = stateMap.get(id);
    const diag = diagMap.get(id);
    const stat = statMap.get(id);
    const row = {
      id,
      inSources: !!source,
      name: source?.name ?? entry?.source.name ?? id,
      kind: source?.kind ?? entry?.source.kind ?? "",
      enabled: source?.enabled ?? false,
      health: source?.health ?? null,
      failCount: source?.fail_count ?? 0,
      lastOkAt: source?.last_ok_at ?? null,
      lastError: source?.last_error ?? null,
      intervalMinutes: source?.interval_minutes ?? null,
      tier: source?.tier ?? entry?.source.tier ?? null,
      participationMode: source?.participation_mode ?? entry?.source.participation_mode ?? null,
      packStatus: entry?.status ?? "local",
      packVersion: entry?.pack_version ?? null,
      packDomain: entry?.pack_domain ?? null,
      packCountry: entry?.pack_country ?? null,
      domain: entry?.domain ?? "",
      country: entry?.country ?? "",
      dimension: entry?.dimension ?? "",
      conflicts: entry?.conflicts ?? {},
      state: state?.state ?? diag?.state ?? "normal",
      stateReason: state?.reason ?? diag?.reason ?? "ok",
      nextProbeAt: state?.next_probe_at ?? null,
      lastProbeAt: state?.last_probe_at ?? null,
      diagnosis: diag ?? null,
      stats: stat ?? null,
      recentItems: recentBySource.get(id) ?? [],
    };
    if (filters.q && !`${row.id} ${row.name}`.toLowerCase().includes(filters.q.toLowerCase())) continue;
    if (filters.domain && row.domain !== filters.domain) continue;
    if (filters.country && row.country !== filters.country) continue;
    if (filters.dimension && row.dimension !== filters.dimension) continue;
    if (filters.kind && row.kind !== filters.kind) continue;
    if (filters.tier && row.tier !== filters.tier) continue;
    if (filters.state && row.state !== filters.state) continue;
    if (filters.packStatus && row.packStatus !== filters.packStatus) continue;
    rows.push(row);
  }
  return rows;
}

function sourceSettingsGuard(settings: Awaited<ReturnType<typeof getSettings>>): string | null {
  return settings.auto_run_enabled ? null : "auto_run_disabled";
}

const collecting = () => process.env.COLLECT_ENABLED === "true";
const modeling = () => process.env.MODEL_CALLS_ENABLED === "true";

export const sourceEvalServer: ServerModule = {
  name: "source-eval",
  async sourcePackSync() {
    try {
      const result = await syncBaselinePacks();
      await setSetting("sync_error", null);
      return result;
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error).slice(0, 300);
      await setSetting("sync_error", message);
      return { error: message };
    }
  },
  async sourceGuard(sourceId) {
    if (!collecting()) return "collect_disabled";
    const settings = await getSettings();
    const auto = sourceSettingsGuard(settings);
    if (auto) return auto;
    const [entry] = await sql<{ domain: string }[]>`SELECT domain FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
    if (entry && settings.domain_auto_run[entry.domain] === false) return "domain_auto_run_disabled";
    return blockReason(sourceId);
  },
  async onSourceFetchOutcome(outcome) {
    await recordFetchOutcome(outcome);
  },
  async selectionModifier(input) {
    const adjustment = await selectionAdjustment({ sourceId: input.sourceId });
    return adjustment;
  },
  async onSourceEdited(change, db) {
    await applySourceOverride(change, db);
  },
  async modelCallsBlocked() {
    const settings = await getSettings();
    return settings.model_calls_paused ? "Model calls are paused in source-eval settings." : null;
  },
  async analysisPrecheck(input) {
    const [entry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${input.sourceId}`;
    if (entry?.status === "deprecated") return { skip: true, reason: "deprecated_source" };
    if (entry?.status === "pending") return { skip: true, reason: "pending_source" };
    const [state] = await sql<{ state: string; reason: string }[]>`SELECT state, reason FROM source_eval_states WHERE source_id = ${input.sourceId}`;
    if (state?.state === "quarantined") return { skip: true, reason: `quarantined:${state.reason}` };
    return null;
  },
  schedules: [
    { name: "source-eval.first-run", cron: "*/5 * * * *", when: collecting, run: () => runFirstRun() },
    { name: "source-eval.reprobe", cron: "15 * * * *", when: collecting, run: async () => (await getSettings()).auto_run_enabled ? dueReprobes() : [] },
    { name: "source-eval.exposures", cron: "*/30 * * * *", run: async () => ({ exposures: await recordPublicExposures(), samples: await ensureDailySample() }) },
    {
      name: "source-eval.outbound", cron: "25 * * * *", when: collecting, run: async () => {
        const settings = await getSettings();
        return settings.auto_run_enabled ? extractOutboundCandidates() : { found: 0, created: 0 };
      },
    },
    {
      name: "source-eval.llm-nominate", cron: "35 5 * * *", missed: "once", when: () => collecting() && modeling(), run: async () => {
        const settings = await getSettings();
        return settings.auto_run_enabled ? llmNominateCandidates() : { created: 0, paused: true };
      },
    },
  ],
  http(app) {
    app.get("/api/admin/source-eval/status", adminRoute(async () => {
      const settings = await getSettings();
      const phases = await phaseStatus();
      const states = await guardStatesFor();
      const counts: Record<GuardState, number> = { normal: 0, degraded: 0, quarantined: 0, pending_review: 0 };
      for (const state of states) counts[state.state] += 1;
      const [pending, deprecated] = await Promise.all([
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM source_eval_pack_entries WHERE status = 'pending'`,
        sql<{ n: number }[]>`SELECT count(*)::int AS n FROM source_eval_pack_entries WHERE status = 'deprecated'`,
      ]);
      const budgets = await sql<{ service: string; per_minute: number; per_hour: number; per_day: number; used_day: number }[]>`
        SELECT b.service, b.per_minute, b.per_hour, b.per_day,
          (SELECT count(*)::int FROM receipt_attempts a WHERE a.service = b.service AND a.origin = 'live' AND a.started_at > now() - interval '1 day') AS used_day
        FROM budgets b ORDER BY b.service`;
      const [lastModelError] = await sql<{ service: string; model: string | null; error: string; started_at: Date }[]>`
        SELECT service, model, left(error, 200) AS error, started_at FROM receipt_attempts
        WHERE origin = 'live' AND model IS NOT NULL AND btrim(model) <> '' AND error IS NOT NULL AND btrim(error) <> ''
        ORDER BY started_at DESC LIMIT 1`;
      return {
        llmKeyConfigured: !!credential("models", "LLM_API_KEY"),
        modelCallsEnabled: config.modelCallsEnabled,
        settings,
        phases,
        guards: counts,
        pack: { pending: pending[0]?.n ?? 0, deprecated: deprecated[0]?.n ?? 0 },
        budgets,
        lastModelError: lastModelError ?? null,
      };
    }));

    app.get("/api/admin/source-eval/coverage", adminRoute(async () => {
      const allEntries = await listPackEntries();
      const entries = allEntries.filter((entry) => entry.status === "active");
      const byDomain = new Map<string, { domain: string; sources: number; countries: Set<string>; dimensions: Set<string> }>();
      const byCountry = new Map<string, { domain: string; country: string; sources: number }>();
      for (const entry of entries) {
        const domain = entry.domain || "(local)";
        const bucket = byDomain.get(domain) ?? { domain, sources: 0, countries: new Set<string>(), dimensions: new Set<string>() };
        bucket.sources += 1;
        if (entry.country) bucket.countries.add(entry.country);
        if (entry.dimension) bucket.dimensions.add(entry.dimension);
        byDomain.set(domain, bucket);
      }
      for (const entry of allEntries) {
        if (!entry.domain) continue;
        const country = entry.country ?? "";
        const key = `${entry.domain}\u0000${country}`;
        const row = byCountry.get(key) ?? { domain: entry.domain, country, sources: 0 };
        if (entry.status === "active") row.sources += 1;
        byCountry.set(key, row);
      }
      const gaps = [...byCountry.values()].filter((row) => row.sources <= 1).sort((a, b) => a.domain.localeCompare(b.domain) || a.country.localeCompare(b.country));
      const candidateCount = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM source_eval_candidates WHERE status = 'candidate' AND NOT requires_key`;
      return {
        domains: [...byDomain.values()].map((bucket) => ({ domain: bucket.domain, sources: bucket.sources, countries: bucket.countries.size, dimensions: bucket.dimensions.size })),
        gaps,
        candidates: candidateCount[0]?.n ?? 0,
      };
    }));

    app.get("/api/admin/source-eval/sources", adminRoute(async (req) => {
      const f = q(req);
      const rows = await sourceRows(f);
      return { rows, total: rows.length };
    }));

    app.get("/api/admin/source-eval/sources/:id", adminRoute(async (req, reply) => {
      const rows = await sourceRows({ q: param(req, "id") });
      const row = rows.find((item) => item.id === param(req, "id")) ?? null;
      if (!row) return reply.code(404).send({ detail: "source not found" });
      const log = await stateLog(param(req, "id"));
      const overrides = (await listOverrides()).filter((item) => item.source_id === param(req, "id"));
      return { source: row, log, overrides };
    }));

    app.post("/api/admin/source-eval/sources/:id/action", adminRoute(async (req, _reply, admin) => {
      const id = param(req, "id");
      const b = body<{ action?: string; state?: GuardState; reason?: string; field?: string }>(req);
      const [existing] = await sql<{ id: string }[]>`SELECT id FROM sources WHERE id = ${id}`;
      const [packEntry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${id}`;
      if (!existing && !packEntry) throw Object.assign(new Error("source not found"), { statusCode: 404 });
      if (!existing && b.action !== "enable") {
        throw Object.assign(new Error("该来源尚未安装（待启用或已弃用），请先启用"), { statusCode: 409 });
      }
      if (b.action === "reprobe") {
        requireCollecting();
        const result = await reprobeSource(id, admin.name);
        if (!result) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        await audit(admin.name, "source-eval.source.reprobe", `source:${id}`, null, null, result);
        return result;
      }
      if (b.action === "override") {
        if (!existing) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        const result = await manualOverride(id, b.state ?? "normal", b.reason ?? "manual", admin.name);
        await audit(admin.name, "source-eval.source.override", `source:${id}`, b.reason ?? null, null, { state: result.state, reason: result.reason });
        return result;
      }
      if (b.action === "enable") {
        if (packEntry && (packEntry.status !== "active" || !existing)) {
          const result = await enablePackSource(id, admin.name);
          await audit(admin.name, "source-eval.pack.enable", `source:${id}`, null, null, { sourceId: id });
          return result;
        }
        const rows = await sql<{ id: string }[]>`UPDATE sources SET enabled = true, updated_at = now() WHERE id = ${id} RETURNING id`;
        if (!rows.length) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        await audit(admin.name, "source-eval.source.enable", `source:${id}`, null, null, { enabled: true });
        return { enabled: true };
      }
      if (b.action === "disable") {
        const rows = await sql<{ id: string }[]>`UPDATE sources SET enabled = false, updated_at = now() WHERE id = ${id} RETURNING id`;
        if (!rows.length) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        await audit(admin.name, "source-eval.source.disable", `source:${id}`, null, null, { enabled: false });
        return { enabled: false };
      }
      if (b.action === "trial_fetch") {
        requireCollecting();
        const source = await loadSourceRow(id);
        if (!source) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        return probeSource(source);
      }
      if (b.action === "restore_field" && b.field) {
        if (!existing) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        const result = await restoreOverride(id, b.field as never, admin.name);
        await audit(admin.name, "source-eval.source.restore_field", `source:${id}`, null, null, { field: b.field, value: result });
        return result;
      }
      throw Object.assign(new Error("unknown action"), { statusCode: 400 });
    }));

    app.post("/api/admin/source-eval/run/phase-a", adminRoute(async (_req, _reply, admin) => {
      requireCollecting();
      const result = await runPhaseA({ actor: admin.name });
      await audit(admin.name, "source-eval.run.phase_a", "source-eval:phase-a", null, null, { runId: result.runId, total: result.total });
      return result;
    }));
    app.post("/api/admin/source-eval/run/phase-b", adminRoute(async (_req, _reply, admin) => {
      requireCollecting();
      const result = await runPhaseB({ actor: admin.name });
      await audit(admin.name, "source-eval.run.phase_b", "source-eval:phase-b", null, null, { runId: result.runId, queued: result.queued });
      return result;
    }));
    app.post("/api/admin/source-eval/run/first-run", adminRoute(async () => {
      requireCollecting();
      return runFirstRun();
    }));

    app.get("/api/admin/source-eval/packs", adminRoute(async () => ({
      packs: await listPacks(), entries: await listPackEntries(), overrides: await listOverrides(),
    })));
    app.post("/api/admin/source-eval/packs/sync", adminRoute(async (_req, _reply, admin) => {
      const result = await syncBaselinePacks();
      await audit(admin.name, "source-eval.pack.sync", "source-eval:packs", null, null, result);
      return result;
    }));
    app.post("/api/admin/source-eval/packs/resolve", adminRoute(async (req, _reply, admin) => {
      const b = body<{ sourceId?: unknown; field?: unknown; choice?: unknown }>(req);
      if (typeof b.sourceId !== "string" || !b.sourceId || typeof b.field !== "string" || !b.field
        || (b.choice !== "local" && b.choice !== "pack")) {
        throw Object.assign(new Error("sourceId, field and choice (local|pack) are required"), { statusCode: 400 });
      }
      const result = await resolveConflict(b.sourceId, b.field, b.choice, admin.name);
      await audit(admin.name, "source-eval.pack.resolve", `source:${b.sourceId}`, null, null, { field: b.field, choice: b.choice });
      return result;
    }));
    app.post("/api/admin/source-eval/packs/enable", adminRoute(async (req, _reply, admin) => {
      const b = body<{ sourceId?: unknown }>(req);
      if (typeof b.sourceId !== "string" || !b.sourceId) throw Object.assign(new Error("sourceId is required"), { statusCode: 400 });
      const result = await enablePackSource(b.sourceId, admin.name);
      await audit(admin.name, "source-eval.pack.enable", `source:${b.sourceId}`, null, null, { sourceId: b.sourceId });
      return result;
    }));

    app.get("/api/admin/source-eval/feedback", adminRoute(async () => {
      const trend = await sql<{ day: string; domain: string; country: string; n: number; useful: number }[]>`
        SELECT to_char(updated_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day, domain, country,
               count(*)::int AS n, count(*) FILTER (WHERE verdict = 'useful')::int AS useful
        FROM source_eval_feedback WHERE updated_at > now() - interval '14 days'
        GROUP BY 1, domain, country ORDER BY 1, domain, country`;
      return { rows: await listFeedback(), stats: await feedbackStats(), trend };
    }));
    app.post("/api/admin/source-eval/feedback", adminRoute(async (req, _reply, admin) => {
      const b = body<{ articleId?: string; verdict?: "useful" | "useless" | "inaccurate"; note?: unknown }>(req);
      if (!b.articleId || !b.verdict) throw Object.assign(new Error("articleId and verdict are required"), { statusCode: 400 });
      if (b.note !== undefined && typeof b.note !== "string") throw Object.assign(new Error("note must be a string"), { statusCode: 400 });
      const result = await setFeedback({ articleId: b.articleId, verdict: b.verdict, note: b.note, actor: admin.name });
      await audit(admin.name, "source-eval.feedback.set", `content:${b.articleId}`, b.note ?? null, null, result);
      return result;
    }));
    app.delete("/api/admin/source-eval/feedback/:articleId", adminRoute(async (req, _reply, admin) => {
      const deleted = await deleteFeedback(param(req, "articleId"));
      if (deleted) await audit(admin.name, "source-eval.feedback.delete", `content:${param(req, "articleId")}`, null, null, { deleted: true });
      return { deleted };
    }));
    app.post("/api/admin/source-eval/feedback/:articleId/review", adminRoute(async (req, _reply, admin) => {
      const b = body<{ note?: unknown }>(req);
      if (b.note !== undefined && typeof b.note !== "string") throw Object.assign(new Error("note must be a string"), { statusCode: 400 });
      const result = await reviewInaccurateFeedback(param(req, "articleId"), b.note ?? "已复核", admin.name);
      await audit(admin.name, "source-eval.feedback.review", `content:${param(req, "articleId")}`, b.note ?? null, null, result);
      return result;
    }));
    app.get("/api/admin/source-eval/sampling", adminRoute(async () => ({ rows: await listSampling() })));
    app.post("/api/admin/source-eval/sampling/ensure", adminRoute(async () => ({ created: await ensureDailySample() })));
    app.post("/api/admin/source-eval/exposures/collect", adminRoute(async () => ({ recorded: await recordPublicExposures() })));

    app.get("/api/admin/source-eval/weights", adminRoute(async () => feedbackSummary()));
    app.post("/api/admin/source-eval/weights/pause", adminRoute(async (req, _reply, admin) => {
      const b = body<{ paused?: unknown }>(req);
      if (typeof b.paused !== "boolean") throw Object.assign(new Error("paused must be boolean"), { statusCode: 400 });
      const result = await setWeightPaused(b.paused, admin.name);
      await audit(admin.name, "source-eval.weights.pause", "source-eval:weights", null, null, result);
      return result;
    }));

    app.get("/api/admin/source-eval/insights", adminRoute(async () => buildInsightReport()));
    app.get("/api/admin/source-eval/insights/export", adminRoute(async () => exportInsightData()));
    app.post("/api/admin/source-eval/insights/import", adminRoute(async (req, _reply, admin) => {
      const b = body<{ data?: unknown }>(req);
      return sql.begin(async (tx) => {
        const result = await importInsightData(b.data ?? b, admin.name, tx);
        await audit(admin.name, "source-eval.insights.import", "source-eval:insights", null, null, { imported: result.imported }, { db: tx });
        return result;
      });
    }));
    app.get("/api/admin/source-eval/insights/imported", adminRoute(async () => ({ summary: await importedSummary() })));

    app.get("/api/admin/source-eval/candidates", adminRoute(async (req) => ({ rows: await listCandidates(q(req).status), providers: listSearchProviders() })));
    app.post("/api/admin/source-eval/candidates/url", adminRoute(async (req, _reply, admin) => {
      requireCollecting();
      return submitCandidateUrl(body(req), admin.name);
    }));
    app.post("/api/admin/source-eval/candidates/:id/enable", adminRoute(async (req, _reply, admin) => enableCandidate(intParam(req), admin.name)));
    app.post("/api/admin/source-eval/candidates/:id/reject", adminRoute(async (req, _reply, admin) => {
      const b = body<{ reason?: string }>(req);
      return rejectCandidate(intParam(req), b.reason ?? "rejected", admin.name);
    }));
    app.post("/api/admin/source-eval/candidates/:id/reprobe", adminRoute(async (req, _reply, admin) => {
      requireCollecting();
      return reprobeCandidate(intParam(req), admin.name);
    }));
    app.post("/api/admin/source-eval/candidates/extract", adminRoute(async () => {
      requireCollecting();
      return extractOutboundCandidates();
    }));
    app.post("/api/admin/source-eval/candidates/search", adminRoute(async (req, _reply, admin) => {
      requireCollecting();
      const b = body<{ query?: string; provider?: string; domain?: string; country?: string }>(req);
      if (!b.query) throw Object.assign(new Error("query is required"), { statusCode: 400 });
      return searchProviderCandidates({ query: b.query, provider: b.provider, domain: b.domain, country: b.country }, admin.name);
    }));

    app.post("/api/admin/source-eval/settings", adminRoute(async (req, _reply, admin) => {
      const b = body<Record<string, unknown>>(req);
      if (!b || typeof b !== "object" || Array.isArray(b)) throw Object.assign(new Error("settings payload must be an object"), { statusCode: 400 });
      validateSettingsPayload(b);
      const updated: string[] = [];
      await sql.begin(async (tx) => {
        for (const [key, value] of Object.entries(b)) {
          await setSetting(key as keyof typeof DEFAULT_SETTINGS, value as never, tx);
          if (key === "hidden_categories") {
            const categories = Array.isArray(value) ? value.map(String) : [];
            await tx`INSERT INTO settings (key, value, updated_by) VALUES ('public_hidden_categories', ${tx.json(categories as never)}, 'source-eval')
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
          }
          await audit(admin.name, "source-eval.setting", `setting:${key}`, null, null, { key, value }, { db: tx });
          updated.push(key);
        }
      });
      return { updated, settings: await getSettings() };
    }));
  },
};
