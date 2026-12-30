// Candidate discovery: shared pipeline, URL submission, outbound link extraction, LLM nomination and a
// search-provider slot. Candidates are probed and linted, never auto-enabled.
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";
import { modelFor } from "@aihot/backend/editorial/models";
import { audit } from "@aihot/backend/audit";
import { assertSupportedConfig } from "@aihot/backend/sources/config-keys";
import { normalizeUrl } from "@aihot/backend/lib/url";
import type { SourceRow } from "@aihot/backend/sources/types";
import { getSettings } from "./settings.ts";
import { probeWithTimeout, type ProbeResult } from "./probe.ts";

export interface CandidateRow {
  id: number;
  url: string;
  kind: string;
  title: string;
  channel: string;
  status: string;
  evidence: Record<string, unknown>;
  probe: Record<string, unknown>;
  domain: string;
  country: string;
  dimension: string;
  requires_key: boolean;
  source_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const CandidateInput = z.object({
  url: z.string().url(),
  kind: z.enum(["rss", "web_list", "json_list", "x_search", "mp_account", "external"]).default("web_list"),
  channel: z.enum(["url", "outbound", "llm", "search"]).default("url"),
  title: z.string().max(300).optional(),
  evidence: z.record(z.string(), z.unknown()).optional(),
});

export function needsExtraKey(kind: string, rawUrl: string): boolean {
  return kind === "x_search" || kind === "mp_account" || /r\.jina\.ai/i.test(rawUrl);
}

function candidateConfig(kind: string, url: string): Record<string, unknown> {
  if (kind === "rss") return { feedUrl: url };
  if (kind === "web_list") return { url, parseMode: "html", itemSelector: "article, .news-item, .post, li", linkSelector: "a", titleSelector: "a" };
  return { url };
}

function fakeRow(kind: string, url: string): SourceRow {
  return {
    id: "candidate", name: "candidate", kind: kind as SourceRow["kind"], config: candidateConfig(kind, url),
    tier: "T2", participation_mode: "editorial", first_party: false, interval_minutes: 60, enabled: true, cursor: null, fail_count: 0,
  };
}

function normalizedIdentity(value: string): string {
  return normalizeUrl(value) ?? value.trim().replace(/\/+$/, "");
}

function evidenceText(evidence: Record<string, unknown>, key: "domain" | "country" | "dimension"): string {
  const value = evidence[key];
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw Object.assign(new Error(`evidence.${key} must be a string`), { statusCode: 400 });
  return value.slice(0, 120);
}

function existingSourceUrls(rows: Array<{ config: Record<string, unknown> }>): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const candidate = row.config.feedUrl ?? row.config.url;
    if (typeof candidate === "string") out.add(normalizedIdentity(candidate));
  }
  return out;
}

export async function listCandidates(status?: string) {
  return status
    ? sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
        FROM source_eval_candidates WHERE status = ${status} ORDER BY id DESC`
    : sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
        FROM source_eval_candidates ORDER BY id DESC`;
}

export async function submitCandidateUrl(input: unknown, actor = "admin"): Promise<CandidateRow> {
  const parsed = CandidateInput.parse(input);
  const url = parsed.url.replace(/#.*$/, "");
  const identity = normalizedIdentity(url);
  const existingUrls = existingSourceUrls(await sql<{ config: Record<string, unknown> }[]>`SELECT config FROM sources`);
  if (existingUrls.has(identity)) {
    throw Object.assign(new Error("候选与已有信源重复"), { statusCode: 400 });
  }
  const domain = evidenceText(parsed.evidence ?? {}, "domain");
  const country = evidenceText(parsed.evidence ?? {}, "country");
  const dimension = evidenceText(parsed.evidence ?? {}, "dimension");
  const existingCandidates = await sql<{ id: number; url: string; status: string }[]>`SELECT id, url, status FROM source_eval_candidates`;
  const sameUrl = existingCandidates.filter((row) => normalizedIdentity(row.url) === identity);
  if (sameUrl.some((row) => row.status !== "rejected")) {
    throw Object.assign(new Error("候选已存在"), { statusCode: 400 });
  }
  let kind = parsed.kind;
  let probe: ProbeResult;
  let evidence: Record<string, unknown> = { ...(parsed.evidence ?? {}), config: candidateConfig(kind, url) };
  try { assertSupportedConfig(kind as never, candidateConfig(kind, url)); }
  catch (error) { throw Object.assign(new Error(`候选配置不合法：${(error as Error).message}`), { statusCode: 400 }); }
  if (parsed.channel === "url" && parsed.kind === "web_list") {
    const rss = await probeWithTimeout(fakeRow("rss", url), (await getSettings()).phase_a_timeout_ms);
    if (rss.ok) {
      kind = "rss";
      probe = rss;
      evidence = { ...evidence, config: candidateConfig("rss", url), autoDetected: "rss" };
    } else {
      const web = await probeWithTimeout(fakeRow("web_list", url), (await getSettings()).phase_a_timeout_ms);
      probe = web;
      evidence = { ...evidence, config: candidateConfig("web_list", url), webProbe: web.error ?? "ok" };
    }
  } else {
    probe = await probeWithTimeout(fakeRow(kind, url), (await getSettings()).phase_a_timeout_ms);
  }
  const requiresKey = needsExtraKey(kind, url);
  const status = probe.ok && !requiresKey ? "candidate" : "rejected";
  const host = new URL(url).hostname.replace(/^www\./, "");
  const probeJson = { ok: probe.ok, error: probe.error ?? null, metrics: probe.metrics } as Record<string, unknown>;
  const row = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('source-eval-candidate-url'))`;
    const rows = await tx<{ id: number; url: string; status: string }[]>`SELECT id, url, status FROM source_eval_candidates`;
    const matches = rows.filter((item) => normalizedIdentity(item.url) === identity);
    if (matches.some((item) => item.status !== "rejected")) {
      throw Object.assign(new Error("候选已存在"), { statusCode: 400 });
    }
    const target = matches[0];
    if (matches.length > 1) {
      await tx`DELETE FROM source_eval_candidates WHERE id = ANY(${matches.slice(1).map((item) => item.id)}::bigint[]) AND status = 'rejected'`;
    }
    if (target) {
      const [updated] = await tx<CandidateRow[]>`
        UPDATE source_eval_candidates SET url = ${url}, kind = ${kind}, title = ${parsed.title ?? host}, channel = ${parsed.channel},
          status = ${status}, evidence = ${tx.json(evidence as never)}, probe = ${tx.json(probeJson as never)},
          domain = ${domain}, country = ${country}, dimension = ${dimension}, requires_key = ${requiresKey}, updated_at = now()
        WHERE id = ${target.id} AND status = 'rejected'
        RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
      return updated!;
    }
    const [inserted] = await tx<CandidateRow[]>`
      INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, updated_at)
      VALUES (${url}, ${kind}, ${parsed.title ?? host}, ${parsed.channel}, ${status}, ${tx.json(evidence as never)}, ${tx.json(probeJson as never)},
        ${domain}, ${country}, ${dimension}, ${requiresKey}, now())
      RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
    return inserted!;
  });
  await audit(actor, "source-eval.candidate", `candidate:${row.id}`, null, null, { url, kind, status, requiresKey });
  if (!probe.ok) throw Object.assign(new Error(`候选探针失败：${probe.error ?? "unknown"}`), { statusCode: 400 });
  if (requiresKey) throw Object.assign(new Error("该候选需要额外 Key，不进入默认候选"), { statusCode: 400 });
  return row;
}

export async function enableCandidate(id: number, actor: string): Promise<CandidateRow> {
  const [row] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  if (!row) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  if (row.status !== "candidate") throw Object.assign(new Error("只有候选状态的条目可以启用"), { statusCode: 400 });
  const host = new URL(row.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase();
  const sourceId = `${host || "candidate"}-${id}`;
  const cfg = candidateConfig(row.kind, row.url);
  try { assertSupportedConfig(row.kind as never, cfg); }
  catch (error) { throw Object.assign(new Error(`候选配置不合法：${(error as Error).message}`), { statusCode: 400 }); }
  const identity = normalizedIdentity(row.url);
  const tags = [row.country, row.dimension, row.domain].filter(Boolean);
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('source-eval-candidate-url'))`;
    const [fresh] = await tx<{ status: string }[]>`SELECT status FROM source_eval_candidates WHERE id = ${id}`;
    if (!fresh) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
    if (fresh.status !== "candidate") throw Object.assign(new Error("只有候选状态的条目可以启用"), { statusCode: 400 });
    const existingUrls = existingSourceUrls(await tx<{ config: Record<string, unknown> }[]>`SELECT config FROM sources`);
    if (existingUrls.has(identity)) throw Object.assign(new Error("候选与已有信源重复"), { statusCode: 400 });
    const [idConflict] = await tx<{ id: string }[]>`SELECT id FROM sources WHERE id = ${sourceId}`;
    if (idConflict) throw Object.assign(new Error(`来源 ID ${sourceId} 已存在，无法启用候选`), { statusCode: 409 });
    await tx`INSERT INTO sources (id, name, kind, config, tier, first_party, participation_mode, interval_minutes, tags, enabled, next_fetch_at)
      VALUES (${sourceId}, ${row.title}, ${row.kind}, ${tx.json(cfg as never)}, 'T2', false, 'editorial', 60, ${tags}, true, now())`;
    await tx`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
      VALUES (${sourceId}, 'local', ${row.country}, ${row.domain}, ${row.country}, ${row.dimension}, 'active', 'local', ${tx.json({ id: sourceId, name: row.title, kind: row.kind, config: cfg, tier: 'T2', tags } as never)}, now())`;
    await tx`UPDATE source_eval_candidates SET status = 'enabled', source_id = ${sourceId}, updated_at = now() WHERE id = ${id} AND status = 'candidate'`;
  });
  const [updated] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  await audit(actor, "source-eval.candidate.enable", `candidate:${id}`, null, null, { sourceId });
  return updated!;
}

/** Re-probe a rejected candidate after fixing the remote site; still requires manual enable. */
export async function reprobeCandidate(id: number, actor: string): Promise<CandidateRow> {
  const [row] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  if (!row) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  if (row.status !== "rejected") throw Object.assign(new Error("只有已拒绝的候选可以重新探测"), { statusCode: 400 });
  const identity = normalizedIdentity(row.url);
  const existingUrls = existingSourceUrls(await sql<{ config: Record<string, unknown> }[]>`SELECT config FROM sources`);
  if (existingUrls.has(identity)) throw Object.assign(new Error("候选与已有信源重复"), { statusCode: 400 });
  const others = await sql<{ id: number; url: string; status: string }[]>`SELECT id, url, status FROM source_eval_candidates WHERE id <> ${id}`;
  if (others.some((item) => normalizedIdentity(item.url) === identity && item.status !== "rejected")) {
    throw Object.assign(new Error("候选已存在"), { statusCode: 400 });
  }
  const cfg = candidateConfig(row.kind, row.url);
  try { assertSupportedConfig(row.kind as never, cfg); }
  catch (error) { throw Object.assign(new Error(`候选配置不合法：${(error as Error).message}`), { statusCode: 400 }); }
  const probe = await probeWithTimeout(fakeRow(row.kind, row.url), (await getSettings()).phase_a_timeout_ms);
  const ok = probe.ok && !needsExtraKey(row.kind, row.url);
  const probeJson = { ok: probe.ok, error: probe.error ?? null, metrics: probe.metrics } as Record<string, unknown>;
  const [updated] = await sql<CandidateRow[]>`
    UPDATE source_eval_candidates SET status = ${ok ? "candidate" : "rejected"}, probe = ${sql.json(probeJson as never)}, updated_at = now()
    WHERE id = ${id} AND status = 'rejected'
    RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
  if (!updated) throw Object.assign(new Error("候选状态已变化，无法重新探测"), { statusCode: 409 });
  await audit(actor, "source-eval.candidate.reprobe", `candidate:${id}`, null, null, { status: updated.status });
  return updated;
}

export async function rejectCandidate(id: number, reason: string, actor: string) {
  const [current] = await sql<{ id: number; status: string }[]>`SELECT id, status FROM source_eval_candidates WHERE id = ${id}`;
  if (!current) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  if (current.status === "enabled") throw Object.assign(new Error("已启用的候选不能直接拒绝，请先停用对应来源"), { statusCode: 400 });
  const [updated] = await sql<CandidateRow[]>`UPDATE source_eval_candidates SET status = 'rejected', evidence = evidence || ${sql.json({ rejectedReason: reason } as never)}, updated_at = now()
    WHERE id = ${id} AND status <> 'enabled' RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
  if (!updated) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  await audit(actor, "source-eval.candidate.reject", `candidate:${id}`, reason, null, null);
  return updated;
}

function isPlaceholderHost(host: string): boolean {
  return host === "example.com" || host.endsWith(".example.com")
    || host === "example.org" || host.endsWith(".example.org")
    || host === "localhost" || host.endsWith(".localhost")
    || host === "127.0.0.1";
}

/** Extract repeated external domains cited in article text; pure, no model calls. */
export function extractOutboundHosts(
  rows: Array<{ id: string; url?: string; body_text: string | null; body_html: string | null }>,
  minCitations = 2,
): Map<string, { count: number; articles: string[]; allArticles: string[] }> {
  const counts = new Map<string, { count: number; articles: string[]; allArticles: string[] }>();
  for (const row of rows) {
    const text = `${row.body_text ?? ""} ${row.body_html ?? ""}`;
    const hosts = new Set<string>();
    for (const match of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s"'<>)]*)?/gi)) {
      const host = match[1]!.toLowerCase().replace(/^www\./, "");
      if (!isPlaceholderHost(host)) hosts.add(host);
    }
    for (const host of hosts) {
      const entry = counts.get(host) ?? { count: 0, articles: [], allArticles: [] };
      entry.count += 1;
      if (!entry.allArticles.includes(row.id)) entry.allArticles.push(row.id);
      if (entry.articles.length < 3 && !entry.articles.includes(row.id)) entry.articles.push(row.id);
      counts.set(host, entry);
    }
  }
  for (const [host, entry] of [...counts]) if (entry.count < minCitations) counts.delete(host);
  return counts;
}

/** Extract external domains cited in recently stored article bodies as outbound candidates (no model calls). */
export async function extractOutboundCandidates(limit = 10): Promise<{ found: number; created: number }> {
  const rows = await sql<{ id: string; url: string; body_text: string | null; body_html: string | null }[]>`
    SELECT id, url, body_text, body_html FROM articles
    WHERE coalesce(body_text, body_html, '') ~* 'https?://' ORDER BY id DESC LIMIT 100`;
  const counts = extractOutboundHosts(rows, 2);
  const existingHosts = new Set((await sql<{ config: Record<string, unknown> }[]>`SELECT config FROM sources`).flatMap((row) => {
    const raw = row.config.feedUrl ?? row.config.url;
    if (typeof raw !== "string") return [];
    try { return [new URL(raw).hostname.replace(/^www\./, "").toLowerCase()]; } catch { return []; }
  }));
  let created = 0;
  for (const [host, info] of [...counts.entries()].filter(([, info]) => info.count >= 2).slice(0, limit)) {
    if (existingHosts.has(host)) continue;
    try {
      const citingArticles = info.allArticles.length ? info.allArticles : info.articles;
      const [slice] = await sql<{ domain: string; country: string; dimension: string }[]>`
        SELECT e.domain, e.country, e.dimension, count(*)::int AS n
        FROM articles a JOIN source_eval_pack_entries e ON e.source_id = a.source_id
        WHERE a.id = ANY(${citingArticles}::text[]) AND e.domain <> ''
        GROUP BY e.domain, e.country, e.dimension
        ORDER BY n DESC, e.domain, e.country, e.dimension LIMIT 1`;
      const candidate = await submitCandidateUrl({
        url: `https://${host}/`, kind: "web_list", channel: "outbound", title: host,
        evidence: {
          domain: slice?.domain ?? "", country: slice?.country ?? "", dimension: slice?.dimension ?? "",
          articles: info.articles, citations: info.count,
        },
      }, "outbound-scan");
      if (candidate.status === "candidate") created += 1;
    } catch { /* duplicates or failed probes are not candidate cards */ }
  }
  return { found: counts.size, created };
}

const NominationSchema = z.object({
  candidates: z.array(z.object({
    url: z.string(),
    kind: z.enum(["rss", "web_list"]).default("web_list"),
    domain: z.string().optional(),
    country: z.string().optional(),
    dimension: z.string().optional(),
    reason: z.string().optional(),
  })).max(10),
});

/** Ask the configured model for candidate sources, then run every nomination through the probe pipeline. */
export async function llmNominateCandidates(): Promise<{ created: number; paused?: boolean; error?: string }> {
  const settings = await getSettings();
  if (!config.modelCallsEnabled || settings.model_calls_paused) return { created: 0, paused: true };
  try {
    const model = await modelFor("digest");
    const existing = await sql<{ source_id: string; domain: string; country: string; dimension: string }[]>`
      SELECT source_id, domain, country, dimension FROM source_eval_pack_entries WHERE status = 'active' ORDER BY domain, country LIMIT 400`;
    const coverage = await sql<{ domain: string; countries: number; sources: number }[]>`
      SELECT domain, count(DISTINCT country)::int AS countries, count(*)::int AS sources
      FROM source_eval_pack_entries WHERE status = 'active' GROUP BY domain ORDER BY domain`;
    const prompt = [
      "你是信源策展助手。根据九大领域（ai-tech、hotel、restaurant、ecommerce、hr、marketing、finance、legal、consulting）与全球用工/薪税/社保/工作许可来源，提名最多 5 个当前公开可抓取的官方一手或高质量信源。",
      "只返回 JSON：{\"candidates\":[{\"url\":\"https://...\",\"kind\":\"rss|web_list\",\"domain\":\"领域key\",\"country\":\"国家或空字符串\",\"dimension\":\"维度或空字符串\",\"reason\":\"理由\"}]}。",
      "不要提名需要额外付费 key 的源；不要重复已有信源。优先补齐覆盖缺口（现有信源按领域/国家的数量如下）。",
      JSON.stringify({ coverage, existingSample: existing.slice(0, 80).map((row) => `${row.domain}/${row.country}/${row.source_id}`) }),
    ].join("\n");
    const result = await chatJson({
      model, purpose: "source_candidate_nomination", subject: "source-eval:nomination", promptVersion: "source-eval-nominate-v1",
      system: "只输出严格 JSON，不输出解释文字。", user: prompt, schema: NominationSchema, temperature: 0.3, maxTokens: 1200,
    });
    let created = 0;
    for (const candidate of result.data.candidates) {
      try {
        await submitCandidateUrl({
          url: candidate.url, kind: candidate.kind, channel: "llm", title: candidate.reason?.slice(0, 80),
          evidence: { domain: candidate.domain, country: candidate.country, dimension: candidate.dimension, reason: candidate.reason, model },
        }, "llm-nominate");
        created += 1;
      } catch { /* invalid or duplicate */ }
    }
    return { created };
  } catch (error) {
    return { created: 0, error: String(error instanceof Error ? error.message : error).slice(0, 300) };
  }
}

export interface SearchProviderHit { url: string; kind?: "rss" | "web_list"; reason?: string; domain?: string; country?: string; dimension?: string }
export interface SearchProvider {
  name: string;
  search(input: { query: string; domain?: string; country?: string }): Promise<SearchProviderHit[]>;
}

const searchProviders = new Map<string, SearchProvider>();

/** Search-provider extension slot: user-supplied providers register here; none ships built in. */
export function registerSearchProvider(provider: SearchProvider): () => void {
  searchProviders.set(provider.name, provider);
  return () => { searchProviders.delete(provider.name); };
}

export function listSearchProviders(): string[] {
  return [...searchProviders.keys()];
}

export async function searchProviderCandidates(input: { query: string; provider?: string; domain?: string; country?: string }, actor = "search-slot") {
  const providers = input.provider ? [searchProviders.get(input.provider)].filter((p): p is SearchProvider => !!p) : [...searchProviders.values()];
  if (!providers.length) return { configured: false, created: 0, providers: [] };
  let created = 0;
  const errors: string[] = [];
  for (const provider of providers) {
    try {
      const hits = await provider.search({ query: input.query, domain: input.domain, country: input.country });
      for (const hit of hits.slice(0, 10)) {
        try {
          await submitCandidateUrl({
            url: hit.url, kind: hit.kind ?? "web_list", channel: "search",
            evidence: { provider: provider.name, reason: hit.reason, domain: hit.domain, country: hit.country, dimension: hit.dimension },
          }, actor);
          created += 1;
        } catch { /* skip duplicate/failed candidate */ }
      }
    } catch (error) {
      errors.push(`${provider.name}: ${String(error instanceof Error ? error.message : error).slice(0, 200)}`);
    }
  }
  return { configured: true, created, providers: providers.map((p) => p.name), errors };
}
