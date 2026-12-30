// Deterministic, replayable feedback weights: decayed feedback over exposures by domain/country/source.
import { sql } from "@aihot/backend/db";
import { boundDownweight, passesAdmissionGate } from "@aihot/backend/editorial/gate";
import { getSettings, setSetting } from "./settings.ts";

export interface WeightRow {
  domain: string;
  country: string;
  dimension: string;
  sourceId: string;
  exposures: number;
  sampleCount: number;
  useful: number;
  useless: number;
  inaccurate: number;
  hitRate: number;
  falseRate: number;
  confidenceLow: number;
  confidenceHigh: number;
  priorHit: number;
  priorSample: number;
  factor: number;
  active: boolean;
  status: string;
}

interface ExposureRow {
  id: number;
  article_id: string;
  source_id: string;
  domain: string;
  country: string;
  dimension: string;
  recorded_at: Date;
}

interface FeedbackRow {
  article_id: string;
  verdict: string;
  source_id: string;
  domain: string;
  country: string;
  dimension: string;
  updated_at: Date;
}

function decay(at: Date, now: number, halfLifeDays: number): number {
  const ageDays = Math.max(0, (now - new Date(at).getTime()) / 86400_000);
  return 0.5 ** (ageDays / halfLifeDays);
}

function clamp(value: number, low: number, high: number) {
  return Math.max(low, Math.min(high, value));
}

/** bounded downweight factor (0.85–1.00); never boosts a source. Delegates to the engine gate. */
export function boundWeightFactor(value: number): number {
  return boundDownweight(value, 0.85, 1);
}

/** Weighted admission rule: delegates to the same gate the engine uses for live selection. */
export function passesWeightedGate(sum: number, threshold: number, factor: number): boolean {
  return passesAdmissionGate(sum, threshold, factor);
}

function ci(p: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const delta = 1.96 * Math.sqrt(Math.max(0, p * (1 - p)) / n);
  return [clamp(p - delta, 0, 1), clamp(p + delta, 0, 1)];
}

export async function computeWeights(now = Date.now()): Promise<{
  paused: boolean;
  minSample: number;
  halfLifeDays: number;
  rows: WeightRow[];
}> {
  const settings = await getSettings();
  const minSample = Math.max(1, Number(settings.weight_min_sample) || 1);
  const halfLifeDays = Math.max(1, Number(settings.weight_half_life_days) || 90);
  const [exposures, feedback] = await Promise.all([
    sql<ExposureRow[]>`SELECT id, article_id, source_id, domain, country, dimension, recorded_at FROM source_eval_exposures`,
    sql<FeedbackRow[]>`SELECT article_id, verdict, source_id, domain, country, dimension, updated_at FROM source_eval_feedback`,
  ]);
  const latestExposureByArticle = new Map<string, ExposureRow>();
  for (const exposure of exposures) {
    const current = latestExposureByArticle.get(exposure.article_id);
    const at = new Date(exposure.recorded_at).getTime();
    const prevAt = current ? new Date(current.recorded_at).getTime() : -Infinity;
    if (!current || at > prevAt || (at === prevAt && exposure.id > current.id)) latestExposureByArticle.set(exposure.article_id, exposure);
  }
  interface Agg { domain: string; country: string; dimension: string; sourceId: string; exposures: number; expWeighted: number; pos: number; neg: number; useful: number; useless: number; inaccurate: number; sampleCount: number }
  const slices = new Map<string, Agg>();
  const keyOf = (domain: string, country: string, dimension: string, sourceId: string) => `${domain}\u0000${country}\u0000${dimension}\u0000${sourceId}`;
  for (const exposure of exposures) {
    const key = keyOf(exposure.domain, exposure.country, exposure.dimension, exposure.source_id);
    const agg = slices.get(key) ?? {
      domain: exposure.domain, country: exposure.country, dimension: exposure.dimension, sourceId: exposure.source_id,
      exposures: 0, expWeighted: 0, pos: 0, neg: 0, useful: 0, useless: 0, inaccurate: 0, sampleCount: 0,
    };
    agg.exposures += 1;
    agg.expWeighted += decay(exposure.recorded_at, now, halfLifeDays);
    slices.set(key, agg);
  }
  for (const row of feedback) {
    if (!latestExposureByArticle.has(row.article_id)) continue;
    const key = keyOf(row.domain, row.country, row.dimension, row.source_id);
    const agg = slices.get(key) ?? {
      domain: row.domain, country: row.country, dimension: row.dimension, sourceId: row.source_id,
      exposures: 0, expWeighted: 0, pos: 0, neg: 0, useful: 0, useless: 0, inaccurate: 0, sampleCount: 0,
    };
    const weight = decay(row.updated_at, now, halfLifeDays);
    if (row.verdict === "useful") { agg.pos += weight; agg.useful += 1; }
    else { agg.neg += weight; if (row.verdict === "useless") agg.useless += 1; else agg.inaccurate += 1; }
    agg.sampleCount += 1;
    slices.set(key, agg);
  }
  // Priors: domain×country, then domain, then global, then neutral 0.5.
  const region = new Map<string, { pos: number; exp: number; sample: number }>();
  const domainAgg = new Map<string, { pos: number; exp: number; sample: number }>();
  const global = { pos: 0, exp: 0, sample: 0 };
  for (const agg of slices.values()) {
    const regionKey = `${agg.domain}\u0000${agg.country}`;
    const r = region.get(regionKey) ?? { pos: 0, exp: 0, sample: 0 };
    r.pos += agg.pos; r.exp += agg.expWeighted; r.sample += agg.sampleCount; region.set(regionKey, r);
    const d = domainAgg.get(agg.domain) ?? { pos: 0, exp: 0, sample: 0 };
    d.pos += agg.pos; d.exp += agg.expWeighted; d.sample += agg.sampleCount; domainAgg.set(agg.domain, d);
    global.pos += agg.pos; global.exp += agg.expWeighted; global.sample += agg.sampleCount;
  }
  const existingSourceIds = new Set((await sql<{ id: string }[]>`SELECT id FROM sources`).map((row) => row.id));
  for (const sourceId of existingSourceIds) {
    if ([...slices.values()].some((agg) => agg.sourceId === sourceId)) continue;
    slices.set(keyOf("", "", "", sourceId), { domain: "", country: "", dimension: "", sourceId, exposures: 0, expWeighted: 0, pos: 0, neg: 0, useful: 0, useless: 0, inaccurate: 0, sampleCount: 0 });
  }
  const rows: WeightRow[] = [];
  const priorStrength = 10;
  for (const agg of slices.values()) {
    const regional = region.get(`${agg.domain}\u0000${agg.country}`);
    const domainPrior = domainAgg.get(agg.domain);
    const other = (pool: { pos: number; exp: number; sample: number } | undefined) => pool
      ? { pos: pool.pos - agg.pos, exp: pool.exp - agg.expWeighted, sample: pool.sample - agg.sampleCount }
      : undefined;
    const regionalOther = other(regional);
    const domainOther = other(domainPrior);
    const globalOther = { pos: global.pos - agg.pos, exp: global.exp - agg.expWeighted, sample: global.sample - agg.sampleCount };
    const priorSource = regionalOther && regionalOther.sample >= minSample ? regionalOther
      : domainOther && domainOther.sample >= minSample ? domainOther
        : globalOther.sample >= minSample ? globalOther : null;
    const priorHit = priorSource && priorSource.exp > 0 ? clamp(priorSource.pos / priorSource.exp, 0, 1) : 0.5;
    const priorSample = priorSource?.sample ?? 0;
    const rawHit = agg.expWeighted > 0 ? agg.pos / agg.expWeighted : 0;
    const rawFalse = agg.expWeighted > 0 ? agg.neg / agg.expWeighted : 0;
    const rateTotal = rawHit + rawFalse;
    const rateScale = rateTotal > 1 ? 1 / rateTotal : 1;
    const hitRate = clamp(rawHit * rateScale, 0, 1);
    const falseRate = clamp(rawFalse * rateScale, 0, 1);
    const [confidenceLow, confidenceHigh] = ci(hitRate, agg.exposures);
    const active = !settings.weight_paused && agg.sampleCount >= minSample && agg.sampleCount > 0;
    let factor = 1;
    if (active) {
      // Prior-shrunk hit rate, bounded downweight only; a source beating its slice prior is never boosted.
      const smoothedHit = (hitRate * agg.expWeighted + priorHit * priorStrength) / (agg.expWeighted + priorStrength);
      factor = boundWeightFactor(1 + 0.5 * Math.min(0, smoothedHit - priorHit));
    }
    rows.push({
      domain: agg.domain, country: agg.country, dimension: agg.dimension, sourceId: agg.sourceId,
      exposures: agg.exposures, sampleCount: agg.sampleCount, useful: agg.useful, useless: agg.useless, inaccurate: agg.inaccurate,
      hitRate, falseRate, confidenceLow, confidenceHigh, priorHit, priorSample, factor, active,
      status: settings.weight_paused ? "已暂停权重生效" : agg.sampleCount < minSample ? "样本不足，未生效" : "生效",
    });
  }
  return { paused: settings.weight_paused, minSample, halfLifeDays, rows };
}

export async function setWeightPaused(paused: boolean, actor: string) {
  await setSetting("weight_paused", paused);
  void actor;
  return { paused };
}

/** Selection modifier: quarantine/pending/deprecated veto first, then the bounded feedback factor. */
export async function selectionAdjustment(input: { sourceId: string }) {
  const [entry] = await sql<{ status: string }[]>`SELECT status FROM source_eval_pack_entries WHERE source_id = ${input.sourceId}`;
  if (entry?.status === "deprecated") return { exclude: true, reason: "deprecated" };
  if (entry?.status === "pending") return { exclude: true, reason: "pending" };
  const [state] = await sql<{ state: string; reason: string }[]>`SELECT state, reason FROM source_eval_states WHERE source_id = ${input.sourceId}`;
  if (state?.state === "quarantined") return { exclude: true, reason: `quarantined:${state.reason}` };
  const weights = await computeWeights();
  if (weights.paused) return null;
  const rows = weights.rows.filter((row) => row.sourceId === input.sourceId && row.active && row.factor < 1);
  if (!rows.length) return null;
  const factor = Math.min(...rows.map((row) => row.factor));
  return { factor, reason: "feedback_weight" };
}

export async function feedbackSummary() {
  const weights = await computeWeights();
  return {
    paused: weights.paused,
    minSample: weights.minSample,
    halfLifeDays: weights.halfLifeDays,
    slices: weights.rows.map((row) => ({
      domain: row.domain, country: row.country, dimension: row.dimension, sourceId: row.sourceId,
      exposures: row.exposures, sampleCount: row.sampleCount, useful: row.useful, useless: row.useless, inaccurate: row.inaccurate,
      hitRate: row.hitRate, falseRate: row.falseRate, confidenceLow: row.confidenceLow, confidenceHigh: row.confidenceHigh,
      priorHit: row.priorHit, priorSample: row.priorSample, factor: row.factor, active: row.active, status: row.status,
    })),
  };
}
