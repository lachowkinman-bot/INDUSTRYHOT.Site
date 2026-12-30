import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { sha256 } from "@aihot/backend/lib/ids";
import { buildApp } from "../../../apps/api/src/app.ts";
import { sourceEvalServer } from "../server.ts";
import { syncBaselinePacks, syncPacks, applySourceOverride, resolveConflict, type SourcePack } from "../backend/packs.ts";
import { applyProbeOutcome, blockReason, getGuardState, manualOverride, recordFetchOutcome, reprobeSource, stateLog } from "../backend/guard.ts";
import { ensureDailySample, feedbackStats, listSampling, phaseBudgetExhausted, phaseStatus, recordPublicExposures, reviewInaccurateFeedback, runPhaseA, runPhaseB, setFeedback } from "../backend/evaluation.ts";
import { computeWeights, selectionAdjustment, setWeightPaused } from "../backend/weights.ts";
import { loadPool } from "@aihot/backend/publication/pool";
import { exportMarkdown, loadItemDetail } from "@aihot/backend/publication/detail";
import { itemAvailability } from "@aihot/backend/publication/availability";
import { getSettings } from "../backend/settings.ts";
import { importInsightData, buildInsightReport, exportInsightData } from "../backend/insights.ts";
import { enableCandidate, extractOutboundHosts, listCandidates, llmNominateCandidates, needsExtraKey, registerSearchProvider, reprobeCandidate, searchProviderCandidates, submitCandidateUrl } from "../backend/candidates.ts";
import { fetchNow } from "@aihot/backend/admin/sources";
import { setSetting } from "../backend/settings.ts";
import { pointModels, stub } from "../../../tests/setup.ts";

installModules([sourceEvalServer]);
const app = await buildApp();
config.allowPrivateNetworkFetch = true;
const T = `se${Date.now().toString(36)}`;
let headers: Record<string, string>;

before(async () => {
  const token = `admin-session-${T}`;
  const [user] = await sql<{ id: number }[]>`INSERT INTO admin_users (display_name) VALUES ('Source Eval Reviewer') RETURNING id`;
  const claims = { appId: "test-source-eval-app", unionId: "test-source-eval-user", email: null };
  process.env.FEISHU_LOGIN_APP_ID = claims.appId;
  process.env.FEISHU_LOGIN_APP_SECRET = "test-app-secret";
  config.adminUnionIds = [claims.unionId];
  const binding = createHmac("sha256", process.env.SESSION_SECRET!).update(JSON.stringify(["admin-session-v1", "feishu", claims])).digest("hex");
  await sql`INSERT INTO admin_sessions (id_hash, user_id, csrf_token, expires_at, auth_method, auth_binding, auth_claims)
    VALUES (${sha256(token)}, ${user!.id}, 'source-eval-csrf', now() + interval '1 hour', 'feishu', ${binding}, ${sql.json(claims)})`;
  headers = { cookie: `aihot_admin=${token}`, "x-csrf-token": "source-eval-csrf" };
});

after(async () => {
  await app.close();
  installModules([]);
  await stopBoss();
  await closeDb();
});

async function localRss(xml: string) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(xml);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/feed.xml`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function rssXml(count = 2) {
  const items = Array.from({ length: count }, (_, i) => `<item><title>Item ${i + 1} ${T}</title><link>https://example.com/${T}/${i + 1}</link><pubDate>${new Date().toUTCString()}</pubDate><description>Body ${i + 1}</description></item>`).join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Fake</title><link>https://example.com/</link><description>fake</description>${items}</channel></rss>`;
}

let articleSeq = 0;
async function addArticle(sourceId: string, index: number, opts: { published?: Date; selected?: boolean; eligible?: boolean } = {}) {
  const id = `${T}art${articleSeq++}`;
  const published = opts.published ?? new Date();
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, published_at, discovered_at, timeline_at, body_status)
    VALUES (${id}, ${sourceId}, ${`identity:${id}`}, ${`https://example.com/${id}`}, ${`Article ${index} ${T}`}, ${published}, ${published}, ${published}, 'ok')`;
  await sql`INSERT INTO publications (article_id, visibility, eligible, selected, title, source_id, channel, url, discovered_at, timeline_at, published_at, category, sort_at)
    VALUES (${id}, 'public', ${opts.eligible ?? true}, ${opts.selected ?? false}, ${`Article ${index} ${T}`}, ${sourceId}, 'news', ${`https://example.com/${id}`}, ${published}, ${published}, ${published}, 'hotel', ${published})`;
  return id;
}

test("module admin API requires a signed-in administrator", async () => {
  const unauthorized = await app.inject({ method: "GET", url: "/api/admin/source-eval/status" });
  assert.equal(unauthorized.statusCode, 401);
  const authorized = await app.inject({ method: "GET", url: "/api/admin/source-eval/status", headers });
  assert.equal(authorized.statusCode, 200);
  const body = authorized.json() as { llmKeyConfigured: boolean; settings: { auto_run_enabled: boolean } };
  assert.equal(typeof body.llmKeyConfigured, "boolean");
  assert.equal(body.settings.auto_run_enabled, true);
  const forbidden = await app.inject({ method: "POST", url: "/api/admin/source-eval/run/phase-a", headers: { cookie: headers.cookie } });
  assert.equal(forbidden.statusCode, 403);
});

test("baseline packs import all nine-domain sources and repeat sync is idempotent", async () => {
  const first = await syncBaselinePacks();
  assert.ok(first.packs > 0);
  const [counts] = await sql<{ sources: number; entries: number; active: number }[]>`
    SELECT (SELECT count(*)::int FROM sources) AS sources,
      (SELECT count(*)::int FROM source_eval_pack_entries) AS entries,
      (SELECT count(*)::int FROM source_eval_pack_entries WHERE status = 'active') AS active`;
  assert.equal(counts!.sources, 190);
  assert.equal(counts!.entries, 190);
  assert.equal(counts!.active, 190);
  const second = await syncBaselinePacks();
  assert.equal(second.pending, 0);
  assert.equal(second.updated, 0);
});

test("pack upgrades preserve local overrides, show conflicts, queue new sources and quarantine removed ones", async () => {
  await sql`DELETE FROM source_eval_pack_entries`;
  await sql`DELETE FROM source_eval_packs`;
  await sql`DELETE FROM source_eval_overrides`;
  await sql`DELETE FROM source_eval_settings WHERE key = 'packs_initialized'`;
  const source = (id: string, name: string, url: string): SourcePack["sources"][number] => ({
    id, name, kind: "rss", config: { feedUrl: url }, tier: "T1", tags: ["酒店"], participation_mode: "editorial", interval_minutes: 120,
  });
  const pack1: SourcePack = { domain: "testdomain", country: "TC", version: "v1", sources: [source("te-alpha", "Alpha", "https://a.example/feed.xml"), source("te-beta", "Beta", "https://b.example/feed.xml")] };
  await syncPacks([pack1]);
  await sql`UPDATE sources SET name = 'Local Alpha' WHERE id = 'te-alpha'`;
  await applySourceOverride({
    sourceId: "te-alpha",
    before: { name: "Alpha" },
    after: { name: "Local Alpha" },
    actor: "admin",
  }, sql);
  const pack2: SourcePack = {
    domain: "testdomain", country: "TC", version: "v2",
    sources: [{ ...source("te-alpha", "Alpha New", "https://a2.example/feed.xml") }],
  };
  await syncPacks([pack2]);
  const [alpha] = await sql<{ name: string; config: Record<string, unknown> }[]>`SELECT name, config FROM sources WHERE id = 'te-alpha'`;
  assert.equal(alpha!.name, "Local Alpha");
  assert.equal(alpha!.config.feedUrl, "https://a2.example/feed.xml");
  const [entry] = await sql<{ conflicts: Record<string, unknown> }[]>`SELECT conflicts FROM source_eval_pack_entries WHERE source_id = 'te-alpha'`;
  assert.ok(entry!.conflicts.name, "conflict shown when pack changed a locally overridden field");
  const [beta] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = 'te-beta'`;
  assert.equal(beta!.status, "deprecated");
  assert.equal((await getGuardState("te-beta")).state, "quarantined");
  const newPack: SourcePack = { domain: "testdomain", country: "TC", version: "v3", sources: [...pack2.sources, source("te-gamma", "Gamma", "https://g.example/feed.xml")] };
  await syncPacks([newPack]);
  const [gamma] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = 'te-gamma'`;
  const gammaSources = await sql`SELECT id FROM sources WHERE id = 'te-gamma'`;
  assert.equal(gamma!.status, "pending");
  assert.equal(gammaSources.length, 0);
  await resolveConflict("te-alpha", "name", "pack", "admin");
  const [resolved] = await sql<{ name: string }[]>`SELECT name FROM sources WHERE id = 'te-alpha'`;
  assert.equal(resolved!.name, "Alpha New");
});

test("health guard isolates only structural failures after confirmation and restores after two re-probe passes", async () => {
  const sourceId = `test-guard-${T}`;
  const feed = await localRss(rssXml(2));
  try {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Guard', 'rss', ${sql.json({ feedUrl: feed.url } as never)}, 'T2', 'editorial', '2100-01-01')`;
    await recordFetchOutcome({ sourceId, status: "failed", found: 0, error: "timeout" });
    assert.equal((await getGuardState(sourceId)).state, "degraded");
    await recordFetchOutcome({ sourceId, status: "failed", found: 0, error: "404 not found" });
    await recordFetchOutcome({ sourceId, status: "failed", found: 0, error: "404 not found" });
    await recordFetchOutcome({ sourceId, status: "failed", found: 0, error: "404 not found" });
    assert.equal((await getGuardState(sourceId)).state, "quarantined");
    assert.match((await blockReason(sourceId)) ?? "", /^quarantined:/);
    await reprobeSource(sourceId, "tester");
    assert.equal((await getGuardState(sourceId)).state, "quarantined", "one pass is not enough");
    await reprobeSource(sourceId, "tester");
    assert.equal((await getGuardState(sourceId)).state, "normal", "two passes restore");
    assert.equal(await blockReason(sourceId), null);
    await manualOverride(sourceId, "pending_review", "manual_check", "reviewer");
    assert.equal((await getGuardState(sourceId)).state, "pending_review");
    assert.ok((await stateLog(sourceId)).length >= 4);
  } finally {
    await feed.close();
  }
});

test("blocked guard states stay blocked until the recovery rule is met", async () => {
  const sourceId = `test-blocked-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Blocked', 'rss', ${sql.json({ feedUrl: "https://blocked.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await manualOverride(sourceId, "quarantined", "structural_failure", "tester");
  await recordFetchOutcome({ sourceId, status: "ok", found: 0 });
  assert.equal((await getGuardState(sourceId)).state, "quarantined");
  await recordFetchOutcome({ sourceId, status: "ok", found: 2 });
  assert.equal((await getGuardState(sourceId)).state, "quarantined", "one fetch pass is not enough");
  await recordFetchOutcome({ sourceId, status: "ok", found: 0 });
  assert.equal((await getGuardState(sourceId)).state, "quarantined");
  const probe = { ok: true, metrics: { httpStatus: 200, items: 2, undated: 0, duplicates: 0, selectorHits: 2, sampleTitles: [], ms: 1 } };
  const once = await applyProbeOutcome(sourceId, probe, { actor: "test" });
  assert.equal(once.state, "quarantined");
  assert.equal(once.recovery_streak, 1);
  assert.equal((await applyProbeOutcome(sourceId, probe, { actor: "test" })).state, "normal");
  await manualOverride(sourceId, "pending_review", "network_unreachable", "tester");
  await recordFetchOutcome({ sourceId, status: "failed", found: 0, error: "ECONNREFUSED" });
  assert.equal((await getGuardState(sourceId)).state, "pending_review");
});

test("Phase B resume skips already processed articles", async () => {
  const sourceId = `test-resume-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Resume', 'rss', ${sql.json({ feedUrl: "https://resume.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'testdomain', 'RS', 'testdomain', 'RS', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: 'rss', name: 'Resume', config: {}, tier: 'T2' } as never)}, now())`;
  for (let i = 0; i < 3; i += 1) await addArticle(sourceId, i);
  await setSetting("phase_b_per_source", 2);
  await setSetting("phase_b_max_items", 1);
  const first = await runPhaseB({ actor: "test" });
  assert.equal(first.status, "paused");
  assert.equal(first.reason, "item_cap");
  assert.equal(first.queued, 1);
  const [queued] = await sql<{ id: string }[]>`SELECT id FROM articles WHERE source_id = ${sourceId} AND processing_queued_at IS NOT NULL`;
  assert.ok(queued);
  await sql`UPDATE articles SET processing_state = 'analyzed', processing_queued_at = NULL WHERE id = ${queued!.id}`;
  await setSetting("phase_b_max_items", 200);
  const resumed = await runPhaseB({ actor: "test" });
  assert.equal(resumed.queued, 2, "resume queues only the remaining unprocessed items");
});

test("settings endpoint validates atomically before applying anything", async () => {
  const before = await getSettings();
  const bad = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { auto_run_enabled: !before.auto_run_enabled, bogus_key: 1 } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await getSettings()).auto_run_enabled, before.auto_run_enabled);
  const badType = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: "hotel" } });
  assert.equal(badType.statusCode, 400);
  const badMin = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { weight_min_sample: 0 } });
  assert.equal(badMin.statusCode, 400);
});

test("Phase A diagnoses all enabled sources without model calls and marks audit sources for review", async () => {
  const feed = await localRss(rssXml(2));
  try {
    const id = `test-phasea-${T}`;
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${id}, 'Phase A Feed', 'rss', ${sql.json({ feedUrl: feed.url } as never)}, 'T2', 'editorial', '2100-01-01')`;
    await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
      VALUES (${id}, 'testdomain', 'TC', 'testdomain', 'TC', '', 'active', 'v1', ${sql.json({ id, name: 'Phase A Feed', kind: 'rss', config: { feedUrl: feed.url }, tier: 'T2', verification: { notes: "建议下线：测试" } } as never)}, now())`;
    await sql`UPDATE sources SET enabled = false WHERE id <> ${id}`;
    await setSetting("phase_a_timeout_ms", 5000);
    const result = await runPhaseA({ actor: "test" });
    assert.ok(result.total >= 1);
    const [diag] = await sql<{ state: string; reason: string; metrics: Record<string, unknown> }[]>`SELECT state, reason, metrics FROM source_eval_diagnoses WHERE source_id = ${id}`;
    assert.equal(diag!.state, "pending_review");
    assert.equal(diag!.reason, "audit_review");
    const status = await phaseStatus();
    assert.equal(status.phaseA?.status, "completed");
    assert.match(result.notes, /本机网络/);
  } finally {
    await feed.close();
  }
});

test("Phase B evaluates only normal/degraded sources, respects per-source and global caps, and pauses on cap", async () => {
  const sourceId = `test-phaseb-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Phase B', 'rss', ${sql.json({ feedUrl: "https://b.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'testdomain', 'TC', 'testdomain', 'TC', 'dim', 'active', 'v1', ${sql.json({ id: sourceId, name: 'Phase B', kind: 'rss', config: {}, tier: 'T2' } as never)}, now())`;
  for (let i = 0; i < 3; i += 1) await addArticle(sourceId, i);
  await setSetting("phase_b_per_source", 2);
  await setSetting("phase_b_max_items", 1);
  await setSetting("model_calls_paused", false);
  const result = await runPhaseB({ actor: "test" });
  assert.equal(result.status, "paused");
  assert.equal(result.reason, "item_cap");
  assert.equal(result.selected, 1);
  assert.equal(result.queued, 1);
});

test("Phase B pauses with budget_exhausted when the scoring model budget is spent", async () => {
  const sourceId = `test-budget-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Budget', 'rss', ${sql.json({ feedUrl: "https://budget.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'testdomain', 'BC', 'testdomain', 'BC', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: 'rss', name: 'Budget', config: {}, tier: 'T2' } as never)}, now())`;
  await addArticle(sourceId, 0);
  const [saved] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'zhipu'`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day, note) VALUES ('zhipu', 1000, 1000, 1, 'test')
    ON CONFLICT (service) DO UPDATE SET per_minute = 1000, per_hour = 1000, per_day = 1`;
  const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key, service, purpose, subject, status)
    VALUES (${`budget-${T}`}, 'zhipu', 'score_article', ${`test:${T}`}, 'completed') RETURNING id`;
  await sql`INSERT INTO receipt_attempts (receipt_id, attempt, service, origin, status, started_at)
    VALUES (${receipt!.id}, 1, 'zhipu', 'live', 'received', now())`;
  try {
    assert.equal(await phaseBudgetExhausted(), true);
    await setSetting("model_calls_paused", false);
    await setSetting("phase_b_max_items", 200);
    const result = await runPhaseB({ actor: "test" });
    assert.equal(result.status, "paused");
    assert.equal(result.reason, "budget_exhausted");
    assert.equal(result.queued, 0);
  } finally {
    if (saved) await sql`UPDATE budgets SET per_minute = ${saved.per_minute}, per_hour = ${saved.per_hour}, per_day = ${saved.per_day} WHERE service = 'zhipu'`;
    else await sql`DELETE FROM budgets WHERE service = 'zhipu'`;
    await sql`DELETE FROM receipts WHERE logical_key = ${`budget-${T}`}`;
  }
});

test("admin feedback, exposures, sampling queue and slice statistics follow the agreed formulas", async () => {
  const sourceId = `test-feedback-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Feedback', 'rss', ${sql.json({ feedUrl: "https://f.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'hotel', 'JP', 'hotel', 'JP', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: 'rss', name: 'Feedback', config: {}, tier: 'T2' } as never)}, now())`;
  const a1 = await addArticle(sourceId, 1, { selected: true });
  const a2 = await addArticle(sourceId, 2, { selected: false });
  await recordPublicExposures(new Date());
  const exposed = await sql`SELECT article_id FROM source_eval_exposures WHERE article_id = ANY(${[a1, a2]}::text[]) AND surface = 'public'`;
  assert.equal(exposed.length, 2);
  const fb = await setFeedback({ articleId: a1, verdict: "useful", actor: "admin" });
  assert.equal(fb.verdict, "useful");
  const stats = await feedbackStats();
  const slice = stats.find((row) => row.sourceId === sourceId);
  assert.ok(slice);
  assert.equal(slice!.useful, 1);
  assert.ok(slice!.hitRate > 0 && slice!.hitRate <= 1);
  await ensureDailySample(new Date());
  const sampling = await listSampling(new Date().toISOString().slice(0, 10));
  assert.ok(sampling.some((row) => row.article_id === a2));
  const weights = await computeWeights();
  const below = weights.rows.find((row) => row.sourceId === sourceId);
  assert.equal(below?.active, false);
  assert.equal(below?.factor, 1);
  assert.match(below?.status ?? "", /样本不足/);
  await setFeedback({ articleId: a2, verdict: "inaccurate", note: "测试失实", actor: "admin" });
  const reviewed = await reviewInaccurateFeedback(a2, "已核对原文", "admin");
  assert.ok(reviewed.reviewed_at);
  assert.equal(reviewed.review_note, "已核对原文");
});

test("public pool filters by country through pack metadata and hidden domain switches hide across the read layer", async () => {
  const sourceId = `test-display-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at) VALUES (${sourceId}, 'Display', 'rss', ${sql.json({ feedUrl: "https://d.example/feed.xml" } as never)}, 'T2', 'editorial', ${["ZZ"]}, '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'hotel', 'ZZ', 'hotel', 'ZZ', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: 'rss', name: 'Display', config: {}, tier: 'T2' } as never)}, now())`;
  const displayArticle = await addArticle(sourceId, 9, { selected: false });
  const now = new Date();
  const visible = await loadPool({ channel: "all", category: null, tag: null, country: "ZZ", now });
  assert.ok(visible.items.some((item) => item.source.name === "Display"));
  const other = await loadPool({ channel: "all", category: null, tag: null, country: "NO", now });
  assert.equal(other.items.some((item) => item.source.name === "Display"), false);
  const response = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: ["hotel"] } });
  assert.equal(response.statusCode, 200);
  const hidden = await loadPool({ channel: "all", category: null, tag: null, country: "ZZ", now });
  assert.equal(hidden.items.some((item) => item.source.name === "Display"), false);
  assert.equal((await loadItemDetail(displayArticle, "zh", now)).kind, "not_found");
  assert.equal(await exportMarkdown(displayArticle), null);
  assert.equal((await itemAvailability([displayArticle]))[displayArticle]?.status, "unavailable");
  await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: [] } });
  const restored = await loadPool({ channel: "all", category: null, tag: null, country: "ZZ", now });
  assert.ok(restored.items.some((item) => item.source.name === "Display"));
  assert.equal((await loadItemDetail(displayArticle, "zh", now)).kind, "found");
});

test("weights activate only at 30 labeled samples and pause restores factor 1", async () => {
  const sourceId = `test-weight-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Weight', 'rss', ${sql.json({ feedUrl: "https://w.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  for (let i = 0; i < 30; i += 1) {
    const id = `${T}w${i}`;
    await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension) VALUES (${id}, 'public', 'b', ${sourceId}, 'legal', 'SG', '')`;
    await sql`INSERT INTO source_eval_feedback (article_id, verdict, source_id, domain, country, dimension, actor) VALUES (${id}, 'useful', ${sourceId}, 'legal', 'SG', '', 'admin')`;
  }
  let rows = (await computeWeights()).rows.filter((row) => row.sourceId === sourceId);
  assert.equal(rows[0]?.sampleCount, 30);
  assert.equal(rows[0]?.active, true);
  assert.match(rows[0]?.status ?? "", /生效/);
  await setWeightPaused(true, "admin");
  rows = (await computeWeights()).rows.filter((row) => row.sourceId === sourceId);
  assert.equal(rows[0]?.factor, 1);
  assert.equal(rows[0]?.active, false);
  await setWeightPaused(false, "admin");
});

test("candidate URL pipeline probes, dedupes, enables manually, and the search provider slot stays empty by default", async () => {
  const feed = await localRss(rssXml(2));
  try {
    const candidate = await submitCandidateUrl({ url: feed.url, kind: "web_list", channel: "url" }, "admin");
    assert.equal(candidate.status, "candidate");
    assert.equal(candidate.kind, "rss");
    assert.equal(needsExtraKey("x_search", "https://x.com/a"), true);
    assert.equal(needsExtraKey("rss", feed.url), false);
    const enabled = await enableCandidate(candidate.id, "admin");
    assert.equal(enabled.status, "enabled");
    assert.ok(enabled.source_id);
    await assert.rejects(() => submitCandidateUrl({ url: feed.url, kind: "web_list", channel: "url" }, "admin"), /重复/);
    const empty = await searchProviderCandidates({ query: "test" });
    assert.equal(empty.configured, false);
    const unregister = registerSearchProvider({
      name: "fake-search",
      search: async () => [{ url: feed.url.replace("feed.xml", "feed2.xml"), kind: "rss", reason: "test" }],
    });
    try {
      const configured = await searchProviderCandidates({ query: "test" });
      assert.equal(configured.configured, true);
      assert.ok(configured.created >= 0);
    } finally {
      unregister();
    }
    const rows = await listCandidates();
    assert.ok(rows.some((row) => row.id === candidate.id));
  } finally {
    await feed.close();
  }
});

test("selection excludes quarantined sources, and the model pause switch blocks paid model calls", async () => {
  const sourceId = `test-sel-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Select', 'rss', ${sql.json({ feedUrl: "https://s.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await manualOverride(sourceId, "quarantined", "structural_failure", "tester");
  const blocked = await selectionAdjustment({ sourceId });
  assert.equal(blocked?.exclude, true);
  const response = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { model_calls_paused: true } });
  assert.equal(response.statusCode, 200);
  const auditRows = await sql`SELECT action FROM audit_log WHERE action = 'source-eval.setting' ORDER BY id DESC LIMIT 1`;
  assert.equal(auditRows.length, 1);
  assert.ok(await sourceEvalServer.modelCallsBlocked?.());
  await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { model_calls_paused: false } });
  assert.equal(await sourceEvalServer.modelCallsBlocked?.(), null);
});

test("outbound host extraction clusters repeated citations and skips local/example hosts", () => {
  const hosts = extractOutboundHosts([
    { id: "a", body_text: "see https://www.official.example.jp/news/1 and https://other.example.org/x", body_html: "" },
    { id: "b", body_text: "again https://official.example.jp/news/2", body_html: "" },
    { id: "c", body_text: "http://127.0.0.1:1234/secret and https://example.com/x https://example.org/y", body_html: "" },
  ]);
  assert.deepEqual([...hosts.keys()], ["official.example.jp"]);
  assert.equal(hosts.get("official.example.jp")!.count, 2);
  assert.deepEqual(hosts.get("official.example.jp")!.articles, ["a", "b"]);
});

test("LLM nomination uses the configured model, respects pause, and runs nominations through the candidate probe", async () => {
  const feed = await localRss(rssXml(2));
  const provider = await stub((_hit, request) => {
    const body = JSON.parse(request.body);
    if (String(body.messages?.[0]?.content ?? "").includes("信源质量分析助手")) {
      return { id: "stub-insight", choices: [{ message: { content: JSON.stringify({ narrative: "观察：样本不足，暂无自动降权。" }) } }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } };
    }
    return {
      id: "stub-nom",
      choices: [{ message: { content: JSON.stringify({ candidates: [{ url: feed.url, kind: "rss", domain: "hotel", reason: "fake nomination" }] }) } }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    };
  });
  try {
    pointModels(provider.url, ["deepseek-flash"]);
    await setSetting("model_calls_paused", false);
    const result = await llmNominateCandidates();
    assert.ok(result.created >= 1, JSON.stringify(result));
    const rows = await listCandidates();
    assert.ok(rows.some((row) => row.url === feed.url && row.channel === "llm" && row.status === "candidate"));
    const report = await buildInsightReport();
    assert.match(report.advisory, /只读洞察仅供参考/);
    assert.equal("narrative" in report, false);
    await setSetting("model_calls_paused", true);
    const paused = await llmNominateCandidates();
    assert.equal(paused.paused, true);
  } finally {
    await setSetting("model_calls_paused", false);
    await provider.close();
    await feed.close();
  }
});

test("Phase A audit keeps a quarantined source quarantined and does not shorten two-pass recovery", async () => {
  const feed = await localRss(rssXml(2));
  try {
    const id = `test-audit-q-${T}`;
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${id}, 'Audit Q', 'rss', ${sql.json({ feedUrl: feed.url } as never)}, 'T2', 'editorial', '2100-01-01')`;
    await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
      VALUES (${id}, 'testdomain', 'AQ', 'testdomain', 'AQ', '', 'active', 'v1', ${sql.json({ id, name: 'Audit Q', kind: 'rss', config: { feedUrl: feed.url }, tier: 'T2', verification: { reachable: false, notes: "上轮不可验证" } } as never)}, now())`;
    await sql`UPDATE sources SET enabled = false WHERE id <> ${id}`;
    await manualOverride(id, "quarantined", "structural_failure", "tester");
    await setSetting("phase_a_timeout_ms", 5000);
    await runPhaseA({ actor: "test-audit" });
    const after = await getGuardState(id);
    assert.equal(after.state, "quarantined");
    const probe = { ok: true, metrics: { httpStatus: 200, items: 2, undated: 0, duplicates: 0, selectorHits: 2, sampleTitles: [], ms: 1 } };
    assert.equal((await applyProbeOutcome(id, probe, { actor: "test" })).state, "quarantined");
    assert.equal((await applyProbeOutcome(id, probe, { actor: "test" })).state, "normal");
  } finally {
    await feed.close();
  }
});

test("Phase B budget allowance reserves queued backlog across runs", async () => {
  const sourceId = `test-backlog-${T}`;
  await sql`UPDATE articles SET processing_state = 'analyzed', processing_queued_at = NULL WHERE processing_queued_at IS NOT NULL`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at) VALUES (${sourceId}, 'Backlog', 'rss', ${sql.json({ feedUrl: "https://backlog.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'testdomain', 'BK', 'testdomain', 'BK', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: 'rss', name: 'Backlog', config: {}, tier: 'T2' } as never)}, now())`;
  for (let i = 0; i < 3; i += 1) await addArticle(sourceId, i);
  const [saved] = await sql<{ per_minute: number; per_hour: number; per_day: number }[]>`SELECT per_minute, per_hour, per_day FROM budgets WHERE service = 'zhipu'`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day, note) VALUES ('zhipu', 1000, 1000, 10, 'test')
    ON CONFLICT (service) DO UPDATE SET per_minute = 1000, per_hour = 1000, per_day = 10`;
  await setSetting("phase_b_per_source", 3);
  await setSetting("phase_b_max_items", 200);
  await setSetting("model_calls_paused", false);
  try {
    const first = await runPhaseB({ actor: "test" });
    assert.equal(first.queued, 2);
    assert.equal(first.reason, "budget_exhausted");
    const second = await runPhaseB({ actor: "test" });
    assert.equal(second.queued, 0, "queued backlog must reserve the remaining budget allowance");
    assert.equal(second.reason, "budget_exhausted");
  } finally {
    if (saved) await sql`UPDATE budgets SET per_minute = ${saved.per_minute}, per_hour = ${saved.per_hour}, per_day = ${saved.per_day} WHERE service = 'zhipu'`;
    else await sql`DELETE FROM budgets WHERE service = 'zhipu'`;
  }
});

test("manual fetch endpoints and weights pause reject valve/type violations", async () => {
  const previous = process.env.COLLECT_ENABLED;
  process.env.COLLECT_ENABLED = "false";
  try {
    const phaseB = await app.inject({ method: "POST", url: "/api/admin/source-eval/run/phase-b", headers });
    assert.equal(phaseB.statusCode, 409);
    await assert.rejects(() => fetchNow("any-source", "tester"), /COLLECT_ENABLED/);
    const badPause = await app.inject({ method: "POST", url: "/api/admin/source-eval/weights/pause", headers, payload: { paused: "false" } });
    assert.equal(badPause.statusCode, 400);
  } finally {
    if (previous === undefined) delete process.env.COLLECT_ENABLED;
    else process.env.COLLECT_ENABLED = previous;
  }
});

test("rejected candidates can be re-probed back to candidate cards", async () => {
  const feed = await localRss(rssXml(2));
  try {
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, requires_key, updated_at)
      VALUES (${feed.url}, 'rss', 'reprobe', 'url', 'rejected', ${sql.json({ config: { feedUrl: feed.url } } as never)}, '{}'::jsonb, false, now()) RETURNING id`;
    const updated = await reprobeCandidate(row!.id, "tester");
    assert.equal(updated.status, "candidate");
  } finally {
    await feed.close();
  }
});

test("insight report is advisory, export/import is confirmed and never modifies rules", async () => {
  const report = await buildInsightReport();
  assert.match(report.advisory, /不会自动写入/);
  const exported = await exportInsightData();
  assert.equal(exported.version, 1);
  const imported = await importInsightData({ version: 1, slices: [] }, "admin");
  assert.equal(imported.imported, 0);
  const settings = await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM source_eval_settings WHERE key = 'imported_summary'`;
  assert.equal(settings.length, 1);
});
