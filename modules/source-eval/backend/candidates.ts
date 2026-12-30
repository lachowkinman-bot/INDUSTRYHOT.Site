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

function candidateConfig(kind: string, url: string, evidence?: Record<string, unknown>): Record<string, unknown> {
  if (evidence?.config && typeof evidence.config === "object") return evidence.config as Record<string, unknown>;
  if (kind === "rss") return { feedUrl: url };
  if (kind === "web_list") return { url, parseMode: "html", itemSelector: "article, .news-item, .post, li", linkSelector: "a", titleSelector: "a" };
  return { url };
}

function fakeRow(kind: string, url: string, evidence?: Record<string, unknown>): SourceRow {
  return {
    id: "candidate", name: "candidate", kind: kind as SourceRow["kind"], config: candidateConfig(kind, url, evidence),
    tier: "T2", participation_mode: "editorial", first_party: false, interval_minutes: 60, enabled: true, cursor: null, fail_count: 0,
  };
}

function normalizedIdentity(value: string): string {
  return normalizeUrl(value) ?? value.trim().replace(/\/+$/, "");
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
  const existingCandidates = await sql<{ id: number; url: string; status: string }[]>`SELECT id, url, status FROM source_eval_candidates`;
  if (existingCandidates.some((row) => normalizedIdentity(row.url) === identity && row.status !== "rejected")) {
    throw Object.assign(new Error("候选已存在"), { statusCode: 400 });
  }
  let kind = parsed.kind;
  let probe: ProbeResult;
  let evidence: Record<string, unknown> = { ...(parsed.evidence ?? {}), config: candidateConfig(kind, url, parsed.evidence) };
  try { assertSupportedConfig(kind as never, candidateConfig(kind, url, parsed.evidence)); }
  catch (error) { throw Object.assign(new Error(`候选配置不合法：${(error as Error).message}`), { statusCode: 400 }); }
  if (parsed.channel === "url" && parsed.kind === "web_list") {
    const rss = await probeWithTimeout(fakeRow("rss", url), (await getSettings()).phase_a_timeout_ms);
    if (rss.ok) {
      kind = "rss";
      probe = rss;
      evidence = { ...evidence, config: { feedUrl: url }, autoDetected: "rss" };
    } else {
      const web = await probeWithTimeout(fakeRow("web_list", url), (await getSettings()).phase_a_timeout_ms);
      probe = web;
      evidence = { ...evidence, config: candidateConfig("web_list", url, parsed.evidence), webProbe: web.error ?? "ok" };
    }
  } else {
    probe = await probeWithTimeout(fakeRow(kind, url, parsed.evidence), (await getSettings()).phase_a_timeout_ms);
  }
  const requiresKey = needsExtraKey(kind, url);
  const status = probe.ok && !requiresKey ? "candidate" : "rejected";
  const host = new URL(url).hostname.replace(/^www\./, "");
  const probeJson = { ok: probe.ok, error: probe.error ?? null, metrics: probe.metrics } as Record<string, unknown>;
  const [row] = await sql<CandidateRow[]>`
    INSERT INTO source_eval_candidates (url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, updated_at)
    VALUES (${url}, ${kind}, ${parsed.title ?? host}, ${parsed.channel}, ${status}, ${sql.json(evidence as never)}, ${sql.json(probeJson as never)},
      ${String(evidence.domain ?? "")}, ${String(evidence.country ?? "")}, ${String(evidence.dimension ?? "")}, ${requiresKey}, now())
    ON CONFLICT (url, kind) DO UPDATE SET channel = EXCLUDED.channel, status = EXCLUDED.status, evidence = EXCLUDED.evidence,
      probe = EXCLUDED.probe, requires_key = EXCLUDED.requires_key, updated_at = now()
    RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
  await audit(actor, "source-eval.candidate", `candidate:${row!.id}`, null, null, { url, kind, status, requiresKey });
  if (!probe.ok) throw Object.assign(new Error(`候选探针失败：${probe.error ?? "unknown"}`), { statusCode: 400 });
  if (requiresKey) throw Object.assign(new Error("该候选需要额外 Key，不进入默认候选"), { statusCode: 400 });
  return row!;
}

export async function enableCandidate(id: number, actor: string): Promise<CandidateRow> {
  const [row] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  if (!row) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  if (row.status !== "candidate") throw Object.assign(new Error("只有候选状态的条目可以启用"), { statusCode: 400 });
  const host = new URL(row.url).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase();
  const sourceId = `${host || "candidate"}-${id}`;
  const cfg = candidateConfig(row.kind, row.url, row.evidence);
  try { assertSupportedConfig(row.kind as never, cfg); }
  catch (error) { throw Object.assign(new Error(`候选配置不合法：${(error as Error).message}`), { statusCode: 400 }); }
  const tags = [row.country, row.dimension, row.domain].filter(Boolean);
  await sql.begin(async (tx) => {
    await tx`INSERT INTO sources (id, name, kind, config, tier, first_party, participation_mode, interval_minutes, tags, enabled, next_fetch_at)
      VALUES (${sourceId}, ${row.title}, ${row.kind}, ${tx.json(cfg as never)}, 'T2', false, 'editorial', 60, ${tags}, true, now())
      ON CONFLICT (id) DO UPDATE SET enabled = true, updated_at = now()`;
    await tx`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, updated_at)
      VALUES (${sourceId}, 'local', ${row.country}, ${row.domain}, ${row.country}, ${row.dimension}, 'active', 'local', ${tx.json({ id: sourceId, name: row.title, kind: row.kind, config: cfg, tier: 'T2', tags } as never)}, now())
      ON CONFLICT (source_id) DO UPDATE SET domain = EXCLUDED.domain, country = EXCLUDED.country, dimension = EXCLUDED.dimension, updated_at = now()`;
    await tx`UPDATE source_eval_candidates SET status = 'enabled', source_id = ${sourceId}, updated_at = now() WHERE id = ${id}`;
  });
  const [updated] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  await audit(actor, "source-eval.candidate.enable", `candidate:${id}`, null, null, { sourceId });
  return updated!;
}

/** Re-probe a rejected candidate after fixing the remote site or URL; still requires manual enable. */
export async function reprobeCandidate(id: number, actor: string): Promise<CandidateRow> {
  const [row] = await sql<CandidateRow[]>`SELECT id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at
    FROM source_eval_candidates WHERE id = ${id}`;
  if (!row) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  const probe = await probeWithTimeout(fakeRow(row.kind, row.url, row.evidence), (await getSettings()).phase_a_timeout_ms);
  const ok = probe.ok && !needsExtraKey(row.kind, row.url);
  const probeJson = { ok: probe.ok, error: probe.error ?? null, metrics: probe.metrics } as Record<string, unknown>;
  const [updated] = await sql<CandidateRow[]>`
    UPDATE source_eval_candidates SET status = ${ok ? "candidate" : "rejected"}, probe = ${sql.json(probeJson as never)}, updated_at = now()
    WHERE id = ${id}
    RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
  await audit(actor, "source-eval.candidate.reprobe", `candidate:${id}`, null, null, { status: updated!.status });
  return updated!;
}

export async function rejectCandidate(id: number, reason: string, actor: string) {
  const [updated] = await sql<CandidateRow[]>`UPDATE source_eval_candidates SET status = 'rejected', evidence = evidence || ${sql.json({ rejectedReason: reason } as never)}, updated_at = now()
    WHERE id = ${id} RETURNING id, url, kind, title, channel, status, evidence, probe, domain, country, dimension, requires_key, source_id, created_at, updated_at`;
  if (!updated) throw Object.assign(new Error("candidate not found"), { statusCode: 404 });
  await audit(actor, "source-eval.candidate.reject", `candidate:${id}`, reason, null, null);
  return updated;
}

/** Extract repeated external domains cited in article text; pure, no model calls. */
export function extractOutboundHosts(
  rows: Array<{ id: string; url?: string; body_text: string | null; body_html: string | null }>,
  minCitations = 2,
): Map<string, { count: number; articles: string[] }> {
  const counts = new Map<string, { count: number; articles: string[] }>();
  for (const row of rows) {
    const text = `${row.body_text ?? ""} ${row.body_html ?? ""}`;
    for (const match of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s"'<>)]*)?/gi)) {
      const host = match[1]!.toLowerCase().replace(/^www\./, "");
      if (/example\.(com|org)|localhost|127\.0\.0\.1/.test(host)) continue;
      const entry = counts.get(host) ?? { count: 0, articles: [] };
      entry.count += 1;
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
      const [slice] = await sql<{ domain: string; country: string; dimension: string }[]>`
        SELECT e.domain, e.country, e.dimension FROM articles a JOIN source_eval_pack_entries e ON e.source_id = a.source_id
        WHERE a.id = ANY(${info.articles}::text[]) AND e.domain <> '' ORDER BY a.id LIMIT 1`;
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
