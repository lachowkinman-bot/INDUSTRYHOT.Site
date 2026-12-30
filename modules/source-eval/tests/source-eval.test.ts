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
import { ensureDailySample, feedbackStats, listFeedback, listSampling, phaseBudgetExhausted, phaseStatus, recordPublicExposures, reviewInaccurateFeedback, runFirstRun, runPhaseA, runPhaseB, setFeedback } from "../backend/evaluation.ts";
import { computeWeights, selectionAdjustment, setWeightPaused } from "../backend/weights.ts";
import { loadPool } from "@aihot/backend/publication/pool";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { itemFeed } from "@aihot/backend/publication/feeds";
import { selectedSnapshot } from "@aihot/backend/publication/v1";
import { exportMarkdown, loadItemDetail } from "@aihot/backend/publication/detail";
import { itemAvailability } from "@aihot/backend/publication/availability";
import { getSettings } from "../backend/settings.ts";
import { importInsightData, buildInsightReport, exportInsightData } from "../backend/insights.ts";
import { enableCandidate, extractOutboundHosts, listCandidates, llmNominateCandidates, needsExtraKey, registerSearchProvider, rejectCandidate, reprobeCandidate, searchProviderCandidates, submitCandidateUrl } from "../backend/candidates.ts";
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
  await sql`INSERT INTO publications (article_id, visibility, eligible, selected, title, source_id, channel, url, discovered_at, timeline_at, published_at, category, sort_at, visible_after)
    VALUES (${id}, 'public', ${opts.eligible ?? true}, ${opts.selected ?? false}, ${`Article ${index} ${T}`}, ${sourceId}, 'news', ${`https://example.com/${id}`}, ${published}, ${published}, ${published}, 'hotel', ${published}, ${published})`;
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
  const singleArticle = extractOutboundHosts([
    { id: "one", body_text: "https://solo.example.net/a https://solo.example.net/b", body_html: "" },
  ]);
  assert.equal(singleArticle.has("solo.example.net"), false, "repeated links in one article count once");
  const substringSafe = extractOutboundHosts([
    { id: "w", body_text: "https://example.com.evil.net/x https://example.com/y", body_html: "" },
  ], 1);
  assert.ok(substringSafe.has("example.com.evil.net"), "placeholder skip is host-bounded");
  assert.equal(substringSafe.has("example.com"), false);
  const many = extractOutboundHosts(Array.from({ length: 7 }, (_, index) => ({ id: `m${index}`, body_text: "https://many.example.net/a", body_html: "" })));
  assert.deepEqual(many.get("many.example.net")!.articles, ["m0", "m1", "m2"]);
  assert.equal(many.get("many.example.net")!.allArticles.length, 7);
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

test("moved pack sources adopt pack changes, keep only real local overrides, and local entries survive sync", async () => {
  await sql`DELETE FROM source_eval_pack_entries`;
  await sql`DELETE FROM source_eval_packs`;
  await sql`DELETE FROM source_eval_overrides`;
  await sql`DELETE FROM source_eval_settings WHERE key = 'packs_initialized'`;
  const sourceId = `te-move-${T}`;
  const source = (name: string, url: string, tier: string) => ({
    id: sourceId, name, kind: "rss", config: { feedUrl: url }, tier, tags: ["hotel"], participation_mode: "editorial", interval_minutes: 60,
  });
  const pack1: SourcePack = { domain: "move-a", country: "MA", version: "m1", sources: [source("Mover Old", "https://old.example/feed.xml", "T2")] };
  await syncPacks([pack1]);
  await sql`UPDATE sources SET name = 'Local Mover' WHERE id = ${sourceId}`;
  await applySourceOverride({ sourceId, before: { name: "Mover Old" }, after: { name: "Local Mover" }, actor: "admin" }, sql);
  const pack2: SourcePack = {
    domain: "move-b", country: "MB", version: "m2",
    sources: [{ ...source("Mover New", "https://new.example/feed.xml", "T1"), tags: ["finance"], interval_minutes: 90 }],
  };
  const result = await syncPacks([pack2]);
  assert.equal(result.conflicts, 1);
  const [moved] = await sql<{ name: string; tier: string; first_party: boolean; config: Record<string, unknown>; tags: string[]; interval_minutes: number }[]>`
    SELECT name, tier, first_party, config, tags, interval_minutes FROM sources WHERE id = ${sourceId}`;
  assert.equal(moved!.name, "Local Mover");
  assert.equal(moved!.tier, "T1");
  assert.equal(moved!.first_party, true);
  assert.equal(moved!.config.feedUrl, "https://new.example/feed.xml");
  assert.deepEqual(moved!.tags, ["finance"]);
  assert.equal(moved!.interval_minutes, 90);
  const [entry] = await sql<{ pack_domain: string; pack_country: string; pack_version: string; conflicts: Record<string, { incoming: unknown }> }[]>`
    SELECT pack_domain, pack_country, pack_version, conflicts FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  assert.equal(entry!.pack_domain, "move-b");
  assert.equal(entry!.pack_country, "MB");
  assert.equal(entry!.pack_version, "m2");
  assert.equal(entry!.conflicts.name?.incoming, "Mover New");
  const overrides = await sql<{ field: string }[]>`SELECT field FROM source_eval_overrides WHERE source_id = ${sourceId} ORDER BY field`;
  assert.deepEqual(overrides.map((row) => row.field), ["name"], "unchanged maintainer edits become adoption, not fake overrides");
  const [queued] = await sql`SELECT key FROM settings WHERE key = ${`republish.source:${sourceId}`}`;
  assert.ok(queued, "publication-field change queues republish");
  const badRestore = await app.inject({ method: "POST", url: `/api/admin/source-eval/sources/${sourceId}/action`, headers, payload: { action: "restore_field", field: "enabled" } });
  assert.equal(badRestore.statusCode, 400);
  const badChoice = await app.inject({ method: "POST", url: "/api/admin/source-eval/packs/resolve", headers, payload: { sourceId, field: "name", choice: "bogus" } });
  assert.equal(badChoice.statusCode, 400);
  const [stillConflicted] = await sql<{ conflicts: Record<string, unknown> }[]>`SELECT conflicts FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  assert.ok(stillConflicted!.conflicts.name);
  const badPackEnable = await app.inject({ method: "POST", url: "/api/admin/source-eval/packs/enable", headers, payload: { sourceId: [sourceId] } });
  assert.equal(badPackEnable.statusCode, 400);
  const localId = `te-local-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${localId}, 'Local Candidate', 'rss', ${sql.json({ feedUrl: "https://local.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${localId}, 'local', '', '', '', '', 'active', 'local', ${sql.json({ id: localId, kind: "rss", name: "Local Candidate", config: {}, tier: "T2" } as never)}, now())`;
  await syncPacks([pack2]);
  const [localEntry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${localId}`;
  assert.equal(localEntry!.status, "active", "local entries are never deprecated by pack sync");
});

test("re-added pack sources become pending, local ids are not claimed, and merge convergence avoids conflicts", async () => {
  await sql`DELETE FROM source_eval_pack_entries`;
  await sql`DELETE FROM source_eval_packs`;
  await sql`DELETE FROM source_eval_overrides`;
  await sql`DELETE FROM source_eval_settings WHERE key = 'packs_initialized'`;
  const src = (id: string, name: string, url: string) => ({ id, name, kind: "rss", config: { feedUrl: url }, tier: "T2" });
  const base = `te-readd-${T}`;
  await syncPacks([{ domain: "re-a", country: "RA", version: "ra1", sources: [src(base, "Old", "https://old.example/f.xml")] }]);
  await syncPacks([{ domain: "re-a", country: "RA", version: "ra2", sources: [] }]);
  const [deprecated] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${base}`;
  assert.equal(deprecated!.status, "deprecated");
  await syncPacks([{ domain: "re-a", country: "RA", version: "ra3", sources: [src(base, "New", "https://new.example/f.xml")] }]);
  const [readded] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${base}`;
  assert.equal(readded!.status, "pending");
  const [kept] = await sql<{ name: string }[]>`SELECT name FROM sources WHERE id = ${base}`;
  assert.equal(kept!.name, "Old", "re-added source fields wait for explicit enable");
  assert.equal((await getGuardState(base)).state, "quarantined");
  const enableResponse = await app.inject({ method: "POST", url: `/api/admin/source-eval/sources/${base}/action`, headers, payload: { action: "enable" } });
  assert.equal(enableResponse.statusCode, 200);
  const [enabled] = await sql<{ name: string; status: string; state: string }[]>`
    SELECT s.name, e.status, coalesce(st.state, 'normal') AS state
    FROM sources s JOIN source_eval_pack_entries e ON e.source_id = s.id LEFT JOIN source_eval_states st ON st.source_id = s.id
    WHERE s.id = ${base}`;
  assert.equal(enabled!.status, "active");
  assert.equal(enabled!.name, "New");
  assert.equal(enabled!.state, "normal");
  const localId = `te-localclaim-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${localId}, 'Local Name', 'rss', ${sql.json({ feedUrl: "https://local.example/f.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${localId}, 'local', '', '', '', '', 'active', 'local', ${sql.json({ id: localId, kind: "rss", name: "Local Name", config: {}, tier: "T2" } as never)}, now())`;
  await syncPacks([{ domain: "claim", country: "CL", version: "cl1", sources: [src(localId, "Pack Claimed", "https://claimed.example/f.xml")] }]);
  const [localEntry] = await sql<{ pack_domain: string }[]>`SELECT pack_domain FROM source_eval_pack_entries WHERE source_id = ${localId}`;
  const [localSource] = await sql<{ name: string }[]>`SELECT name FROM sources WHERE id = ${localId}`;
  assert.equal(localEntry!.pack_domain, "local");
  assert.equal(localSource!.name, "Local Name");
  const conv = `te-conv-${T}`;
  await sql`DELETE FROM source_eval_settings WHERE key = 'packs_initialized'`;
  await syncPacks([{ domain: "conv", country: "CV", version: "cv1", sources: [src(conv, "Base", "https://conv.example/f.xml")] }]);
  await sql`UPDATE sources SET name = 'Local' WHERE id = ${conv}`;
  await applySourceOverride({ sourceId: conv, before: { name: "Base" }, after: { name: "Local" }, actor: "admin" }, sql);
  await syncPacks([{ domain: "conv", country: "CV", version: "cv2", sources: [src(conv, "Local", "https://conv.example/f.xml")] }]);
  const [convSource] = await sql<{ name: string }[]>`SELECT name FROM sources WHERE id = ${conv}`;
  const [convEntry] = await sql<{ conflicts: Record<string, unknown> }[]>`SELECT conflicts FROM source_eval_pack_entries WHERE source_id = ${conv}`;
  const convOverrides = await sql`SELECT field FROM source_eval_overrides WHERE source_id = ${conv}`;
  assert.equal(convSource!.name, "Local");
  assert.deepEqual(convEntry!.conflicts, {}, "convergence is not a conflict");
  assert.equal(convOverrides.length, 0);
  const revert = `te-revert-${T}`;
  await sql`DELETE FROM source_eval_settings WHERE key = 'packs_initialized'`;
  await syncPacks([{ domain: "rev", country: "RV", version: "rv1", sources: [src(revert, "Base", "https://rev.example/f.xml")] }]);
  await applySourceOverride({ sourceId: revert, before: { name: "Changed" }, after: { name: "Base" }, actor: "admin" }, sql);
  await syncPacks([{ domain: "rev", country: "RV", version: "rv2", sources: [src(revert, "NewPack", "https://rev.example/f.xml")] }]);
  const [revertSource] = await sql<{ name: string }[]>`SELECT name FROM sources WHERE id = ${revert}`;
  const [revertEntry] = await sql<{ conflicts: Record<string, unknown> }[]>`SELECT conflicts FROM source_eval_pack_entries WHERE source_id = ${revert}`;
  const revertOverrides = await sql`SELECT field FROM source_eval_overrides WHERE source_id = ${revert}`;
  assert.equal(revertSource!.name, "NewPack", "revert-to-base adopts incoming");
  assert.deepEqual(revertEntry!.conflicts, {});
  assert.equal(revertOverrides.length, 0);
});

test("settings transaction rolls back module and core writes on enforcement failure", async () => {
  const before = await getSettings();
  const [auditBefore] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.setting'`;
  await sql`CREATE OR REPLACE FUNCTION source_eval_test_fail_hidden() RETURNS trigger AS $$
    BEGIN
      IF NEW.key = 'public_hidden_categories' THEN RAISE EXCEPTION 'forced core write failure'; END IF;
      RETURN NEW;
    END;
  $$ LANGUAGE plpgsql`;
  await sql`DROP TRIGGER IF EXISTS source_eval_test_fail_hidden_trg ON settings`;
  await sql`CREATE TRIGGER source_eval_test_fail_hidden_trg BEFORE INSERT OR UPDATE ON settings
    FOR EACH ROW EXECUTE FUNCTION source_eval_test_fail_hidden()`;
  try {
    const response = await app.inject({
      method: "POST", url: "/api/admin/source-eval/settings", headers,
      payload: { hidden_categories: ["legal"], phase_a_concurrency: 11 },
    });
    assert.equal(response.statusCode, 500);
    const after = await getSettings();
    assert.deepEqual(after.hidden_categories, before.hidden_categories);
    assert.equal(after.phase_a_concurrency, before.phase_a_concurrency);
    const [auditAfter] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.setting'`;
    assert.equal(auditAfter!.n, auditBefore!.n);
  } finally {
    await sql`DROP TRIGGER IF EXISTS source_eval_test_fail_hidden_trg ON settings`;
    await sql`DROP FUNCTION IF EXISTS source_eval_test_fail_hidden()`;
  }
});

test("settings validate domain_auto_run keys and candidate config cannot be overridden by evidence", async () => {
  const badDomain = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { domain_auto_run: { bogus_domain: true } } });
  assert.equal(badDomain.statusCode, 400);
  const badProto = await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { domain_auto_run: { "": true } } });
  assert.equal(badProto.statusCode, 400);
  const feedA = await localRss(rssXml(2));
  const feedB = await localRss(rssXml(2));
  try {
    const submitted = await submitCandidateUrl({ url: feedA.url, kind: "rss", channel: "url", evidence: { config: { feedUrl: feedB.url } } }, "tester");
    assert.equal((submitted.evidence as { config: { feedUrl: string } }).config.feedUrl, feedA.url);
    const enabled = await enableCandidate(submitted.id, "tester");
    assert.equal(enabled.status, "enabled");
    const [src] = await sql<{ config: Record<string, unknown> }[]>`SELECT config FROM sources WHERE id = ${enabled.source_id}`;
    assert.equal(src!.config.feedUrl, feedA.url);
    await assert.rejects(() => reprobeCandidate(submitted.id, "tester"), /只有已拒绝/);
    await assert.rejects(() => rejectCandidate(submitted.id, "manual", "tester"), /已启用/);
    const [dup] = await sql<{ id: number }[]>`
      INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, requires_key, updated_at)
      VALUES (${feedA.url}, 'web_list', 'dup', 'url', 'rejected', '{}'::jsonb, '{}'::jsonb, false, now()) RETURNING id`;
    await assert.rejects(() => reprobeCandidate(dup!.id, "tester"), /候选与已有信源重复/);
    const [candDup] = await sql<{ id: number }[]>`
      INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, requires_key, updated_at)
      VALUES (${feedB.url}, 'rss', 'dup2', 'url', 'candidate', '{}'::jsonb, '{}'::jsonb, false, now()) RETURNING id`;
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
      VALUES (${`dup-src-${T}`}, 'Dup Src', 'rss', ${sql.json({ feedUrl: feedB.url } as never)}, 'T2', 'editorial', '2100-01-01')`;
    await assert.rejects(() => enableCandidate(candDup!.id, "tester"), /候选与已有信源重复/);
    const feedC = await localRss(rssXml(2));
    try {
      const [rejected] = await sql<{ id: number }[]>`
        INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, requires_key, updated_at)
        VALUES (${feedC.url}, 'web_list', 'reuse', 'url', 'rejected', '{}'::jsonb, '{}'::jsonb, false, now()) RETURNING id`;
      const resubmitted = await submitCandidateUrl({ url: feedC.url, kind: "web_list", channel: "url" }, "tester");
      assert.equal(resubmitted.id, rejected!.id, "rejected URL is reused even when detection changes kind");
      assert.equal(resubmitted.kind, "rss");
      const rows = await sql`SELECT id FROM source_eval_candidates WHERE url = ${feedC.url}`;
      assert.equal(rows.length, 1);
      await sql`UPDATE source_eval_candidates SET status = 'rejected' WHERE id = ${resubmitted.id}`;
      const [auditBefore] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.candidate.reprobe' AND subject = ${`candidate:${resubmitted.id}`}`;
      const previous = process.env.COLLECT_ENABLED;
      process.env.COLLECT_ENABLED = "true";
      try {
        const response = await app.inject({ method: "POST", url: `/api/admin/source-eval/candidates/${resubmitted.id}/reprobe`, headers });
        assert.equal(response.statusCode, 200);
        const [auditAfter] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.candidate.reprobe' AND subject = ${`candidate:${resubmitted.id}`}`;
        assert.equal(auditAfter!.n, auditBefore!.n + 1, "one reprobe mutation writes one audit row");
      } finally {
        if (previous === undefined) delete process.env.COLLECT_ENABLED;
        else process.env.COLLECT_ENABLED = previous;
      }
    } finally {
      await feedC.close();
    }
  } finally {
    await feedA.close();
    await feedB.close();
  }
});

test("hidden categories hide v1 snapshot payloads and pool freshness; RSS all feed filters country", async () => {
  const sourceId = `test-snap-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at)
    VALUES (${sourceId}, 'Snapshot Hide', 'rss', ${sql.json({ feedUrl: "https://snap.example/feed.xml" } as never)}, 'T2', 'editorial', ${["ZZ"]}, '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'hotel', 'ZZ', 'hotel', 'ZZ', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: "rss", name: "Snapshot Hide", config: {}, tier: "T2" } as never)}, now())`;
  const id = await addArticle(sourceId, 88, { selected: true });
  const now = new Date();
  const payload = {
    id, title: `Snapshot ${T}`, source: { name: "Snapshot Hide", firstParty: false },
    publishedAt: now.toISOString(), discoveredAt: now.toISOString(), category: "hotel", score: null, selected: true,
    links: { aihot: `/items/${id}`, original: `https://example.com/${id}` },
  };
  const [ledger] = await sql<{ seq: string }[]>`
    INSERT INTO selected_ledger (seq, article_id, op, payload)
    VALUES ((SELECT coalesce(max(seq), 0) + 1 FROM selected_ledger), ${id}, 'upsert', ${sql.json(payload as never)}) RETURNING seq`;
  await sql`INSERT INTO selected_state (article_id, in_set, payload_hash, last_seq) VALUES (${id}, true, NULL, ${ledger!.seq})
    ON CONFLICT (article_id) DO UPDATE SET in_set = true, last_seq = EXCLUDED.last_seq`;
  await sql`UPDATE publications SET updated_at = '2099-01-01', visible_after = now() - interval '1 minute' WHERE article_id = ${id}`;
  await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: ["hotel"] } });
  try {
    const snapshot = await selectedSnapshot({ fields: "minimal", limit: 200, page: null });
    assert.equal(snapshot.items.some((item) => item.id === id), false, "hidden categories stay out of the selected snapshot");
    const pool = await loadPool({ channel: "all", category: null, tag: null, country: "ZZ", now });
    assert.equal(pool.freshness.startsWith("2099-01-01"), false, "hidden rows do not move public freshness");
  } finally {
    await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: [] } });
  }
  const restored = await selectedSnapshot({ fields: "minimal", limit: 200, page: null });
  assert.ok(restored.items.some((item) => item.id === id));
  const feedSource = `test-feedc-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at)
    VALUES (${feedSource}, 'Feed Country', 'rss', ${sql.json({ feedUrl: "https://feedc.example/feed.xml" } as never)}, 'T2', 'editorial', ${["ZZ"]}, '2100-01-01')`;
  const feedId = await addArticle(feedSource, 89, { selected: false, eligible: true });
  const feedNow = new Date(Date.now() + 1000);
  assert.ok((await itemFeed("all", null, { now: feedNow, country: "ZZ" })).includes(feedId));
  assert.equal((await itemFeed("all", null, { now: feedNow, country: "NO" })).includes(feedId), false);
});

test("reading group reports filter by country", async () => {
  const jpSource = `test-groupjp-${T}`;
  const deSource = `test-groupde-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at)
    VALUES (${jpSource}, 'Group JP', 'rss', ${sql.json({ feedUrl: "https://gjp.example/f.xml" } as never)}, 'T2', 'editorial', ${["JP"]}, '2100-01-01')`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at)
    VALUES (${deSource}, 'Group DE', 'rss', ${sql.json({ feedUrl: "https://gde.example/f.xml" } as never)}, 'T2', 'editorial', ${["DE"]}, '2100-01-01')`;
  const jpArticle = await addArticle(jpSource, 700, { selected: false, eligible: true });
  const deArticle = await addArticle(deSource, 701, { selected: false, eligible: true });
  const publicId = `groupfact-${T}`;
  const [fact] = await sql<{ id: string }[]>`INSERT INTO facts (public_id, title) VALUES (${publicId}, 'Group Fact') RETURNING id`;
  await sql`UPDATE publications SET fact_id = ${fact!.id} WHERE article_id = ANY(${[jpArticle, deArticle]}::text[])`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${jpArticle}, 'report'), (${fact!.id}, ${deArticle}, 'report')`;
  const jp = await loadGroupReports({ factPublicId: publicId, channel: "all", category: null, tag: null, country: "JP" }, new Date());
  assert.deepEqual(jp?.reports.map((report) => report.id), [jpArticle]);
  const de = await loadGroupReports({ factPublicId: publicId, channel: "all", category: null, tag: null, country: "DE" }, new Date());
  assert.deepEqual(de?.reports.map((report) => report.id), [deArticle]);
});

test("decayed rates stay bounded, review preserves flagger, and feedback follows exposure slice after move", async () => {
  const sourceId = `test-decay-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${sourceId}, 'Decay', 'rss', ${sql.json({ feedUrl: "https://decay.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'hotel', 'JP', 'hotel', 'JP', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: "rss", name: "Decay", config: {}, tier: "T2" } as never)}, now())`;
  const a1 = await addArticle(sourceId, 90);
  await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension, recorded_at)
    VALUES (${a1}, 'public', 'b1', ${sourceId}, 'hotel', 'JP', '', now() - interval '180 days')`;
  await sql`INSERT INTO source_eval_feedback (article_id, verdict, source_id, domain, country, dimension, actor, updated_at)
    VALUES (${a1}, 'useful', ${sourceId}, 'hotel', 'JP', '', 'admin', now())`;
  const weights = await computeWeights();
  const row = weights.rows.find((item) => item.sourceId === sourceId && item.domain === "hotel" && item.country === "JP");
  assert.ok(row);
  assert.ok(row!.hitRate >= 0 && row!.hitRate <= 1, `hitRate bounded: ${row!.hitRate}`);
  assert.ok(row!.falseRate >= 0 && row!.falseRate <= 1);
  assert.ok(row!.priorHit >= 0 && row!.priorHit <= 1);
  const a2 = await addArticle(sourceId, 91);
  await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension)
    VALUES (${a2}, 'public', 'b2', ${sourceId}, 'hotel', 'JP', '')`;
  await sql`INSERT INTO source_eval_feedback (article_id, verdict, source_id, domain, country, dimension, actor, updated_at)
    VALUES (${a2}, 'inaccurate', ${sourceId}, 'hotel', 'JP', '', 'flagger', now() - interval '180 days')`;
  const [beforeReview] = await sql<{ actor: string; updated_at: Date }[]>`SELECT actor, updated_at FROM source_eval_feedback WHERE article_id = ${a2}`;
  const reviewed = await reviewInaccurateFeedback(a2, "checked", "reviewer");
  assert.equal(reviewed.actor, "flagger");
  const [afterReview] = await sql<{ actor: string; updated_at: Date }[]>`SELECT actor, updated_at FROM source_eval_feedback WHERE article_id = ${a2}`;
  assert.equal(afterReview!.actor, "flagger");
  assert.equal(new Date(afterReview!.updated_at).toISOString(), new Date(beforeReview!.updated_at).toISOString());
  const a3 = await addArticle(sourceId, 92);
  await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension)
    VALUES (${a3}, 'public', 'b3', ${sourceId}, 'hotel', 'JP', '')`;
  await sql`UPDATE source_eval_pack_entries SET domain = 'legal', country = 'SG' WHERE source_id = ${sourceId}`;
  const saved = await setFeedback({ articleId: a3, verdict: "useful", actor: "admin" });
  assert.equal(saved.domain, "hotel");
  assert.equal(saved.country, "JP");
  const stats = (await feedbackStats()).find((item) => item.sourceId === sourceId && item.domain === "hotel" && item.country === "JP");
  assert.ok(stats && stats.useful >= 1 && stats.exposures >= 1);
  const afterMoveWeights = await computeWeights();
  const movedRow = afterMoveWeights.rows.find((item) => item.sourceId === sourceId && item.domain === "hotel" && item.country === "JP");
  assert.ok(movedRow && movedRow.useful >= 1);
  await sql`INSERT INTO source_eval_exposures (article_id, surface, bucket, source_id, domain, country, dimension)
    VALUES (${a3}, 'sample', 'newer', ${sourceId}, 'legal', 'SG', '')`;
  const listedFeedback = (await listFeedback()).find((item) => item.article_id === a3);
  assert.equal(listedFeedback?.domain, "hotel");
  const statsAfterNewer = await feedbackStats();
  assert.ok(statsAfterNewer.find((item) => item.sourceId === sourceId && item.domain === "hotel" && item.country === "JP")!.useful >= 1);
  const legalSlice = statsAfterNewer.find((item) => item.sourceId === sourceId && item.domain === "legal" && item.country === "SG");
  assert.ok(!legalSlice || legalSlice.useful === 0, "later exposure does not re-attribute stored feedback");
  const weightsAfterNewer = await computeWeights();
  const hotelRow = weightsAfterNewer.rows.find((item) => item.sourceId === sourceId && item.domain === "hotel" && item.country === "JP");
  const legalRow = weightsAfterNewer.rows.find((item) => item.sourceId === sourceId && item.domain === "legal" && item.country === "SG");
  assert.ok(hotelRow && hotelRow.useful >= 1);
  assert.ok(!legalRow || legalRow.useful === 0);
});

test("Phase B waiting resume ignores ineligible articles and lock contention does not supersede", async () => {
  await sql`UPDATE articles SET processing_state = 'analyzed', processing_queued_at = NULL WHERE processing_state = 'new'`;
  const quarantinedSource = `test-waitq-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${quarantinedSource}, 'Wait Q', 'rss', ${sql.json({ feedUrl: "https://waitq.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${quarantinedSource}, 'testdomain', 'WQ', 'testdomain', 'WQ', '', 'active', 'v1', ${sql.json({ id: quarantinedSource, kind: "rss", name: "Wait Q", config: {}, tier: "T2" } as never)}, now())`;
  await addArticle(quarantinedSource, 93);
  await manualOverride(quarantinedSource, "quarantined", "structural_failure", "tester");
  await setSetting("auto_run_enabled", true);
  await setSetting("phase_b_window_days", 7);
  await sql`INSERT INTO source_eval_runs (kind, status, reason, progress, started_at, finished_at)
    VALUES ('phase_a', 'completed', '', '{}'::jsonb, now(), now())`;
  const [waiting] = await sql<{ id: number }[]>`
    INSERT INTO source_eval_runs (kind, status, reason, progress, started_at)
    VALUES ('phase_b', 'waiting', 'no_articles_yet', '{}'::jsonb, now()) RETURNING id`;
  const [runsBefore] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM source_eval_runs WHERE kind = 'phase_b'`;
  const first = await runFirstRun();
  assert.equal(first.action, "none");
  const [runsAfter] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM source_eval_runs WHERE kind = 'phase_b'`;
  assert.equal(runsAfter!.n, runsBefore!.n, "ineligible-only backlog does not churn Phase B runs");
  const eligibleSource = `test-waite-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${eligibleSource}, 'Wait E', 'rss', ${sql.json({ feedUrl: "https://waite.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${eligibleSource}, 'testdomain', 'WE', 'testdomain', 'WE', '', 'active', 'v1', ${sql.json({ id: eligibleSource, kind: "rss", name: "Wait E", config: {}, tier: "T2" } as never)}, now())`;
  await addArticle(eligibleSource, 94);
  await sql`INSERT INTO source_eval_settings (key, value, updated_at)
    VALUES ('phase_b_lock', ${sql.json({ at: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), owner: "other" } as never)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  try {
    const contended = await runFirstRun();
    assert.equal(contended.action, "none");
    const [stillWaiting] = await sql<{ status: string }[]>`SELECT status FROM source_eval_runs WHERE id = ${waiting!.id}`;
    assert.equal(stillWaiting!.status, "waiting", "lock contention must not supersede the waiting run");
  } finally {
    await sql`DELETE FROM source_eval_settings WHERE key = 'phase_b_lock'`;
  }
  const resumed = await runFirstRun();
  assert.equal(resumed.action, "phase_b");
  const [oldRun] = await sql<{ status: string }[]>`SELECT status FROM source_eval_runs WHERE id = ${waiting!.id}`;
  assert.equal(oldRun!.status, "superseded");
});

test("Phase B retries failed runs and stale-running retries respect a live lease", async () => {
  await sql`UPDATE articles SET processing_state = 'analyzed', processing_queued_at = NULL WHERE processing_state = 'new'`;
  const sourceId = `test-retry-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, next_fetch_at)
    VALUES (${sourceId}, 'Retry', 'rss', ${sql.json({ feedUrl: "https://retry.example/feed.xml" } as never)}, 'T2', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'testdomain', 'RT', 'testdomain', 'RT', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: "rss", name: "Retry", config: {}, tier: "T2" } as never)}, now())`;
  const articleId = await addArticle(sourceId, 95);
  await setSetting("auto_run_enabled", true);
  await sql`INSERT INTO source_eval_runs (kind, status, reason, progress, started_at, finished_at)
    VALUES ('phase_a', 'completed', '', '{}'::jsonb, now(), now())`;
  const [failed] = await sql<{ id: number }[]>`
    INSERT INTO source_eval_runs (kind, status, reason, progress, started_at, finished_at)
    VALUES ('phase_b', 'failed', 'interrupted', '{}'::jsonb, now(), now()) RETURNING id`;
  const retried = await runFirstRun();
  assert.equal(retried.action, "phase_b");
  const [queued] = await sql<{ processing_queued_at: Date | null }[]>`SELECT processing_queued_at FROM articles WHERE id = ${articleId}`;
  assert.ok(queued?.processing_queued_at, "failed/interrupted Phase B is retried by auto first-run");
  const [oldFailed] = await sql<{ status: string }[]>`SELECT status FROM source_eval_runs WHERE id = ${failed!.id}`;
  assert.equal(oldFailed!.status, "failed");
  // A stale running row whose lease is still live must not be marked failed.
  await sql`UPDATE articles SET processing_state = 'new', processing_queued_at = NULL WHERE id = ${articleId}`;
  const [running] = await sql<{ id: number }[]>`
    INSERT INTO source_eval_runs (kind, status, reason, progress, started_at)
    VALUES ('phase_b', 'running', '', '{}'::jsonb, now() - interval '20 minutes') RETURNING id`;
  await sql`INSERT INTO source_eval_settings (key, value, updated_at)
    VALUES ('phase_b_lock', ${sql.json({ at: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(), owner: "live-other" } as never)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  try {
    const contended = await runFirstRun();
    assert.equal(contended.action, "none");
    const [stillRunning] = await sql<{ status: string; reason: string }[]>`SELECT status, reason FROM source_eval_runs WHERE id = ${running!.id}`;
    assert.equal(stillRunning!.status, "running");
    assert.equal(stillRunning!.reason, "");
  } finally {
    await sql`DELETE FROM source_eval_settings WHERE key = 'phase_b_lock'`;
  }
});

test("exposures and samples respect release time and hidden categories", async () => {
  const sourceId = `test-expose-${T}`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, tags, next_fetch_at)
    VALUES (${sourceId}, 'Expose', 'rss', ${sql.json({ feedUrl: "https://expose.example/feed.xml" } as never)}, 'T2', 'editorial', ${["ZZ"]}, '2100-01-01')`;
  await sql`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
    VALUES (${sourceId}, 'hotel', 'ZZ', 'hotel', 'ZZ', '', 'active', 'v1', ${sql.json({ id: sourceId, kind: "rss", name: "Expose", config: {}, tier: "T2" } as never)}, now())`;
  const now = new Date();
  const futureId = await addArticle(sourceId, 96, { selected: true });
  await sql`UPDATE publications SET visible_after = ${new Date(now.getTime() + 3_600_000)} WHERE article_id = ${futureId}`;
  await recordPublicExposures(now);
  const futureRows = await sql`SELECT id FROM source_eval_exposures WHERE article_id = ${futureId}`;
  assert.equal(futureRows.length, 0, "not-yet-released selected reports are not exposed");
  const sampleId = await addArticle(sourceId, 97, { selected: false, eligible: true });
  await sql`UPDATE publications SET timeline_at = ${new Date(now.getTime() + 60_000)}, visible_after = ${new Date(now.getTime() - 60_000)} WHERE article_id = ${sampleId}`;
  const previousQuota = (await getSettings()).sample_quota_per_domain;
  await setSetting("sample_quota_per_domain", 100);
  await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: ["hotel"] } });
  try {
    await ensureDailySample(now);
    const hiddenSamples = await sql`SELECT day FROM source_eval_samples WHERE article_id = ${sampleId}`;
    assert.equal(hiddenSamples.length, 0, "hidden categories are not sampled");
  } finally {
    await app.inject({ method: "POST", url: "/api/admin/source-eval/settings", headers, payload: { hidden_categories: [] } });
  }
  try {
    await ensureDailySample(now);
    const visibleSamples = await sql`SELECT day FROM source_eval_samples WHERE article_id = ${sampleId}`;
    assert.ok(visibleSamples.length >= 1, "visible unselected reports enter the sample queue");
  } finally {
    await setSetting("sample_quota_per_domain", previousQuota);
  }
  const badNote = await app.inject({ method: "POST", url: "/api/admin/source-eval/feedback", headers, payload: { articleId: futureId, verdict: "useful", note: 123 } });
  assert.equal(badNote.statusCode, 400);
  await setFeedback({ articleId: futureId, verdict: "inaccurate", actor: "admin" });
  const badReview = await app.inject({ method: "POST", url: `/api/admin/source-eval/feedback/${futureId}/review`, headers, payload: { note: { text: "x" } } });
  assert.equal(badReview.statusCode, 400);
});

test("insights import validates ranges and audits once", async () => {
  const bad = await app.inject({
    method: "POST", url: "/api/admin/source-eval/insights/import", headers,
    payload: { data: { version: 1, slices: [{ domain: "hotel", country: "JP", sourceId: "s", exposures: -1, sampleCount: 0, hitRate: 0, falseRate: 0, factor: 1, status: "x" }] } },
  });
  assert.equal(bad.statusCode, 400);
  const badSample = await app.inject({
    method: "POST", url: "/api/admin/source-eval/insights/import", headers,
    payload: { data: { version: 1, slices: [{ domain: "hotel", country: "JP", sourceId: "s", exposures: 1, sampleCount: 10, hitRate: 1, falseRate: 0, factor: 1, status: "x" }] } },
  });
  assert.equal(badSample.statusCode, 400);
  const [before] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.insights.import'`;
  const good = await app.inject({
    method: "POST", url: "/api/admin/source-eval/insights/import", headers,
    payload: { data: { version: 1, slices: [{ domain: "hotel", country: "JP", sourceId: "s", exposures: 1, sampleCount: 1, hitRate: 1, falseRate: 0, factor: 0.95, status: "x" }] } },
  });
  assert.equal(good.statusCode, 200);
  const [after] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_log WHERE action = 'source-eval.insights.import'`;
  assert.equal(after!.n, before!.n + 1);
  await setSetting("imported_summary", { marker: "BEFORE" });
  await sql`CREATE OR REPLACE FUNCTION source_eval_test_fail_insight() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = 'source-eval.insights.import' THEN RAISE EXCEPTION 'forced insight audit failure'; END IF;
      RETURN NEW;
    END;
  $$ LANGUAGE plpgsql`;
  await sql`DROP TRIGGER IF EXISTS source_eval_test_fail_insight_trg ON audit_log`;
  await sql`CREATE TRIGGER source_eval_test_fail_insight_trg BEFORE INSERT ON audit_log
    FOR EACH ROW EXECUTE FUNCTION source_eval_test_fail_insight()`;
  try {
    const failed = await app.inject({
      method: "POST", url: "/api/admin/source-eval/insights/import", headers,
      payload: { data: { version: 1, slices: [] } },
    });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual((await getSettings()).imported_summary, { marker: "BEFORE" }, "import rolls back when audit fails");
  } finally {
    await sql`DROP TRIGGER IF EXISTS source_eval_test_fail_insight_trg ON audit_log`;
    await sql`DROP FUNCTION IF EXISTS source_eval_test_fail_insight()`;
  }
});

test("Phase A lease keeps another owner lock and reclaims a malformed lock", async () => {
  await sql`DELETE FROM source_eval_settings WHERE key = 'phase_a_lock'`;
  await sql`UPDATE sources SET enabled = false`;
  try {
    await sql`INSERT INTO source_eval_settings (key, value, updated_at)
      VALUES ('phase_a_lock', ${sql.json({ at: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), owner: "other" } as never)}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    const skipped = await runPhaseA({ actor: "test-lease" });
    assert.match(skipped.notes, /运行中/);
    const [kept] = await sql<{ value: { owner: string } }[]>`SELECT value FROM source_eval_settings WHERE key = 'phase_a_lock'`;
    assert.equal(kept!.value.owner, "other");
    await sql`UPDATE source_eval_settings SET value = ${sql.json({ at: "not-a-date" } as never)} WHERE key = 'phase_a_lock'`;
    const ran = await runPhaseA({ actor: "test-lease" });
    assert.equal(ran.total, 0);
    const remaining = await sql`SELECT key FROM source_eval_settings WHERE key = 'phase_a_lock'`;
    assert.equal(remaining.length, 0);
    await sql`INSERT INTO source_eval_settings (key, value, updated_at)
      VALUES ('phase_a_lock', ${sql.json({ at: new Date(Date.now() - 2 * 86_400_000).toISOString(), expiresAt: "9999-01-01T00:00:00.000Z", owner: "corrupt" } as never)}, now() - interval '2 days')`;
    const reclaimed = await runPhaseA({ actor: "test-lease" });
    assert.equal(reclaimed.total, 0, "far-future expiresAt with stale timestamps is reclaimed");
    const afterFar = await sql`SELECT key FROM source_eval_settings WHERE key = 'phase_a_lock'`;
    assert.equal(afterFar.length, 0);
  } finally {
    await sql`DELETE FROM source_eval_settings WHERE key = 'phase_a_lock'`;
  }
});
