// Mechanical source probe: fetch and parse only, never calls a model. Shared by Phase A, quarantine
// re-probes and candidate validation.
import { sql } from "@aihot/backend/db";
import { admitListing } from "@aihot/backend/sources/filters";
import { fetchJsonList } from "@aihot/backend/sources/json-list";
import { fetchRss } from "@aihot/backend/sources/rss";
import { fetchWebList } from "@aihot/backend/sources/web-list";
import type { SourceRow } from "@aihot/backend/sources/types";

export interface ProbeMetrics {
  httpStatus: number | null;
  items: number;
  undated: number;
  duplicates: number;
  selectorHits: number;
  sampleTitles: string[];
  ms: number;
}

export interface ProbeResult {
  ok: boolean;
  error?: string;
  structural?: boolean;
  network?: boolean;
  metrics: ProbeMetrics;
}

export async function loadSourceRow(sourceId: string): Promise<SourceRow | null> {
  const [row] = await sql<SourceRow[]>`SELECT id, name, kind, config, tier, participation_mode, first_party, interval_minutes, enabled, cursor, fail_count
    FROM sources WHERE id = ${sourceId}`;
  return row ?? null;
}

/** Fetch and parse one configured source without storing material or calling a model. */
export async function probeSource(source: SourceRow): Promise<ProbeResult> {
  const started = Date.now();
  try {
    if (source.kind === "mp_account" || source.kind === "external") {
      return {
        ok: false,
        error: `${source.kind} requires an external key or push; it cannot pass a mechanical probe`,
        metrics: { httpStatus: null, items: 0, undated: 0, duplicates: 0, selectorHits: 0, sampleTitles: [], ms: 0 },
      };
    }
    let raw;
    if (source.kind === "rss") raw = (await fetchRss(source, { force: true })).candidates;
    else if (source.kind === "web_list") raw = await fetchWebList(source);
    else if (source.kind === "json_list") raw = await fetchJsonList(source);
    else throw new Error(`probe is not available for source kind ${source.kind}`);
    const admitted = admitListing(raw, source);
    const urls = new Set<string>();
    let duplicates = 0;
    for (const item of admitted) {
      if (urls.has(item.url)) duplicates += 1;
      urls.add(item.url);
    }
    const metrics: ProbeMetrics = {
      httpStatus: 200,
      items: admitted.length,
      undated: admitted.filter((item) => !item.publishedAt).length,
      duplicates,
      selectorHits: raw.length,
      sampleTitles: admitted.slice(0, 3).map((item) => item.title.slice(0, 160)),
      ms: Date.now() - started,
    };
    if (admitted.length === 0) return { ok: false, structural: true, error: "no items matched", metrics };
    return { ok: true, metrics };
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 500);
    const status = /\b(404|410)\b/.test(message) ? Number(/\b(404|410)\b/.exec(message)![1]) : null;
    const network = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|network|aborted|timeout/i.test(message);
    const structural = status !== null || /no items|selector|parse|unsupported config|404|410|invalid html|waf|challenge/i.test(message);
    return {
      ok: false,
      error: message,
      structural,
      network: network && !structural,
      metrics: { httpStatus: status, items: 0, undated: 0, duplicates: 0, selectorHits: 0, sampleTitles: [], ms: Date.now() - started },
    };
  }
}

/** Probe with a timeout; never throws. */
export function probeWithTimeout(source: SourceRow, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        error: "diagnostic timeout",
        network: true,
        metrics: { httpStatus: null, items: 0, undated: 0, duplicates: 0, selectorHits: 0, sampleTitles: [], ms: timeoutMs },
      });
    }, timeoutMs);
    probeSource(source).then(
      (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: String(error), metrics: { httpStatus: null, items: 0, undated: 0, duplicates: 0, selectorHits: 0, sampleTitles: [], ms: 0 } });
      },
    );
  });
}
