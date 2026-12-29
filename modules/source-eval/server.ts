// The source-eval server module: admin API, schedules and the generic engine hooks it plugs into.
import type { ServerModule } from "@aihot/backend/modules";
import { config, credential } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { audit } from "@aihot/backend/audit";
import { adminRoute, body, param, q } from "./backend/http.ts";
import { DEFAULT_SETTINGS, getSettings, setSetting } from "./backend/settings.ts";
import { applySourceOverride, enablePackSource, listOverrides, listPackEntries, listPacks, resolveConflict, restoreOverride, syncBaselinePacks } from "./backend/packs.ts";
import { blockReason, dueReprobes, guardStatesFor, manualOverride, recordFetchOutcome, reprobeSource, stateLog, type GuardState } from "./backend/guard.ts";
import { deleteFeedback, ensureDailySample, feedbackStats, listFeedback, listSampling, phaseStatus, recordPublicExposures, reviewInaccurateFeedback, runFirstRun, runPhaseA, runPhaseB, setFeedback } from "./backend/evaluation.ts";
import { feedbackSummary, selectionAdjustment, setWeightPaused } from "./backend/weights.ts";
import { buildInsightReport, exportInsightData, importInsightData, importedSummary } from "./backend/insights.ts";
import { enableCandidate, extractOutboundCandidates, listCandidates, listSearchProviders, llmNominateCandidates, rejectCandidate, searchProviderCandidates, submitCandidateUrl } from "./backend/candidates.ts";
import { loadSourceRow, probeSource } from "./backend/probe.ts";

const SETTING_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

async function sourceRows(filters: Record<string, string | undefined>) {
  const [sources, entries, states, diagnoses, stats] = await Promise.all([
    sql<{ id: string; name: string; kind: string; config: Record<string, unknown>; tier: string; participation_mode: string; interval_minutes: number; enabled: boolean; health: string; fail_count: number; last_ok_at: Date | null; last_error: string | null }[]>`
      SELECT id, name, kind, config, tier, participation_mode, interval_minutes, enabled, health, fail_count, last_ok_at, last_error FROM sources ORDER BY id`,
    listPackEntries(),
    guardStatesFor(),
    sql<{ source_id: string; run_id: number | null; state: string; reason: string; metrics: Record<string, unknown>; checked_at: Date }[]>`
      SELECT source_id, run_id, state, reason, metrics, checked_at FROM source_eval_diagnoses`,
    feedbackStats(),
  ]);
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
      return {
        llmKeyConfigured: !!credential("models", "LLM_API_KEY"),
        modelCallsEnabled: config.modelCallsEnabled,
        settings,
        phases,
        guards: counts,
        pack: { pending: pending[0]?.n ?? 0, deprecated: deprecated[0]?.n ?? 0 },
        budgets,
      };
    }));

    app.get("/api/admin/source-eval/coverage", adminRoute(async () => {
      const entries = (await listPackEntries()).filter((entry) => entry.status === "active");
      const byDomain = new Map<string, { domain: string; sources: number; countries: Set<string>; dimensions: Set<string> }>();
      const byCountry = new Map<string, { domain: string; country: string; sources: number }>();
      for (const entry of entries) {
        const domain = entry.domain || "(local)";
        const bucket = byDomain.get(domain) ?? { domain, sources: 0, countries: new Set<string>(), dimensions: new Set<string>() };
        bucket.sources += 1;
        if (entry.country) bucket.countries.add(entry.country);
        if (entry.dimension) bucket.dimensions.add(entry.dimension);
        byDomain.set(domain, bucket);
        if (entry.country) {
          const key = `${domain}\u0000${entry.country}`;
          const row = byCountry.get(key) ?? { domain, country: entry.country, sources: 0 };
          row.sources += 1;
          byCountry.set(key, row);
        }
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
      if (b.action === "reprobe") {
        const result = await reprobeSource(id, admin.name);
        await audit(admin.name, "source-eval.source.reprobe", `source:${id}`, null, null, result);
        return result;
      }
      if (b.action === "override") {
        const result = await manualOverride(id, b.state ?? "normal", b.reason ?? "manual", admin.name);
        await audit(admin.name, "source-eval.source.override", `source:${id}`, b.reason ?? null, null, { state: result.state, reason: result.reason });
        return result;
      }
      if (b.action === "enable") {
        await sql`UPDATE sources SET enabled = true, updated_at = now() WHERE id = ${id}`;
        await audit(admin.name, "source-eval.source.enable", `source:${id}`, null, null, { enabled: true });
        return { enabled: true };
      }
      if (b.action === "disable") {
        await sql`UPDATE sources SET enabled = false, updated_at = now() WHERE id = ${id}`;
        await audit(admin.name, "source-eval.source.disable", `source:${id}`, null, null, { enabled: false });
        return { enabled: false };
      }
      if (b.action === "trial_fetch") {
        const source = await loadSourceRow(id);
        if (!source) throw Object.assign(new Error("source not found"), { statusCode: 404 });
        return probeSource(source);
      }
      if (b.action === "restore_field" && b.field) {
        const result = await restoreOverride(id, b.field as never, admin.name);
        await audit(admin.name, "source-eval.source.restore_field", `source:${id}`, null, null, { field: b.field, value: result });
        return result;
      }
      throw Object.assign(new Error("unknown action"), { statusCode: 400 });
    }));

    app.post("/api/admin/source-eval/run/phase-a", adminRoute(async (_req, _reply, admin) => runPhaseA({ actor: admin.name })));
    app.post("/api/admin/source-eval/run/phase-b", adminRoute(async (_req, _reply, admin) => runPhaseB({ actor: admin.name })));
    app.post("/api/admin/source-eval/run/first-run", adminRoute(async () => runFirstRun()));

    app.get("/api/admin/source-eval/packs", adminRoute(async () => ({
      packs: await listPacks(), entries: await listPackEntries(), overrides: await listOverrides(),
    })));
    app.post("/api/admin/source-eval/packs/sync", adminRoute(async (_req, _reply, admin) => {
      const result = await syncBaselinePacks();
      await audit(admin.name, "source-eval.pack.sync", "source-eval:packs", null, null, result);
      return result;
    }));
    app.post("/api/admin/source-eval/packs/resolve", adminRoute(async (req, _reply, admin) => {
      const b = body<{ sourceId?: string; field?: string; choice?: "local" | "pack" }>(req);
      if (!b.sourceId || !b.field || !b.choice) throw Object.assign(new Error("sourceId, field and choice are required"), { statusCode: 400 });
      const result = await resolveConflict(b.sourceId, b.field, b.choice, admin.name);
      await audit(admin.name, "source-eval.pack.resolve", `source:${b.sourceId}`, null, null, { field: b.field, choice: b.choice });
      return result;
    }));
    app.post("/api/admin/source-eval/packs/enable", adminRoute(async (req, _reply, admin) => {
      const b = body<{ sourceId?: string }>(req);
      if (!b.sourceId) throw Object.assign(new Error("sourceId is required"), { statusCode: 400 });
      const result = await enablePackSource(b.sourceId, admin.name);
      await audit(admin.name, "source-eval.pack.enable", `source:${b.sourceId}`, null, null, { sourceId: b.sourceId });
      return result;
    }));

    app.get("/api/admin/source-eval/feedback", adminRoute(async () => ({ rows: await listFeedback(), stats: await feedbackStats() })));
    app.post("/api/admin/source-eval/feedback", adminRoute(async (req, _reply, admin) => {
      const b = body<{ articleId?: string; verdict?: "useful" | "useless" | "inaccurate"; note?: string }>(req);
      if (!b.articleId || !b.verdict) throw Object.assign(new Error("articleId and verdict are required"), { statusCode: 400 });
      return setFeedback({ articleId: b.articleId, verdict: b.verdict, note: b.note, actor: admin.name });
    }));
    app.delete("/api/admin/source-eval/feedback/:articleId", adminRoute(async (req) => ({ deleted: await deleteFeedback(param(req, "articleId")) })));
    app.post("/api/admin/source-eval/feedback/:articleId/review", adminRoute(async (req, _reply, admin) => {
      const b = body<{ note?: string }>(req);
      const result = await reviewInaccurateFeedback(param(req, "articleId"), b.note ?? "已复核", admin.name);
      await audit(admin.name, "source-eval.feedback.review", `content:${param(req, "articleId")}`, b.note ?? null, null, result);
      return result;
    }));
    app.get("/api/admin/source-eval/sampling", adminRoute(async () => ({ rows: await listSampling() })));
    app.post("/api/admin/source-eval/sampling/ensure", adminRoute(async () => ({ created: await ensureDailySample() })));
    app.post("/api/admin/source-eval/exposures/collect", adminRoute(async () => ({ recorded: await recordPublicExposures() })));

    app.get("/api/admin/source-eval/weights", adminRoute(async () => feedbackSummary()));
    app.post("/api/admin/source-eval/weights/pause", adminRoute(async (req, _reply, admin) => {
      const b = body<{ paused?: boolean }>(req);
      const result = await setWeightPaused(!!b.paused, admin.name);
      await audit(admin.name, "source-eval.weights.pause", "source-eval:weights", null, null, result);
      return result;
    }));

    app.get("/api/admin/source-eval/insights", adminRoute(async () => buildInsightReport()));
    app.get("/api/admin/source-eval/insights/export", adminRoute(async () => exportInsightData()));
    app.post("/api/admin/source-eval/insights/import", adminRoute(async (req, _reply, admin) => {
      const b = body<{ data?: unknown }>(req);
      return importInsightData(b.data ?? b, admin.name);
    }));
    app.get("/api/admin/source-eval/insights/imported", adminRoute(async () => ({ summary: await importedSummary() })));

    app.get("/api/admin/source-eval/candidates", adminRoute(async (req) => ({ rows: await listCandidates(q(req).status), providers: listSearchProviders() })));
    app.post("/api/admin/source-eval/candidates/url", adminRoute(async (req, _reply, admin) => submitCandidateUrl(body(req), admin.name)));
    app.post("/api/admin/source-eval/candidates/:id/enable", adminRoute(async (req, _reply, admin) => enableCandidate(Number(param(req, "id")), admin.name)));
    app.post("/api/admin/source-eval/candidates/:id/reject", adminRoute(async (req, _reply, admin) => {
      const b = body<{ reason?: string }>(req);
      return rejectCandidate(Number(param(req, "id")), b.reason ?? "rejected", admin.name);
    }));
    app.post("/api/admin/source-eval/candidates/extract", adminRoute(async () => extractOutboundCandidates()));
    app.post("/api/admin/source-eval/candidates/search", adminRoute(async (req, _reply, admin) => {
      const b = body<{ query?: string; provider?: string; domain?: string; country?: string }>(req);
      if (!b.query) throw Object.assign(new Error("query is required"), { statusCode: 400 });
      return searchProviderCandidates({ query: b.query, provider: b.provider, domain: b.domain, country: b.country }, admin.name);
    }));

    app.post("/api/admin/source-eval/settings", adminRoute(async (req, _reply, admin) => {
      const b = body<Record<string, unknown>>(req);
      const updated: string[] = [];
      for (const [key, value] of Object.entries(b)) {
        if (!SETTING_KEYS.has(key)) throw Object.assign(new Error(`unknown setting ${key}`), { statusCode: 400 });
        if (key === "weight_paused") await setWeightPaused(!!value, admin.name);
        else await setSetting(key as keyof typeof DEFAULT_SETTINGS, value as never);
        if (key === "hidden_categories") {
          const categories = Array.isArray(value) ? value.map(String) : [];
          await sql`INSERT INTO settings (key, value, updated_by) VALUES ('public_hidden_categories', ${sql.json(categories as never)}, 'source-eval')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
        }
        await audit(admin.name, "source-eval.setting", `setting:${key}`, null, null, { key, value });
        updated.push(key);
      }
      return { updated, settings: await getSettings() };
    }));
  },
};
