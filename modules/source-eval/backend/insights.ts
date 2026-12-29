// Read-only evaluation insights and optional anonymized export/import. Never writes prompts, thresholds
// or calls a model on a read path.
import { z } from "zod";
import { getSettings, setSetting } from "./settings.ts";
import { feedbackSummary } from "./weights.ts";

export interface InsightSlice {
  domain: string;
  country: string;
  sourceId: string;
  exposures: number;
  sampleCount: number;
  hitRate: number;
  falseRate: number;
  factor: number;
  status: string;
  reading: string;
}

function readingOf(slice: { hitRate: number; falseRate: number; active: boolean; sampleCount: number; factor: number }): string {
  if (!slice.active) return "样本不足，仅作观察，未参与入选降权";
  if (slice.factor < 0.95) return "命中率低于同切片先验，已被有界降权，建议复核信源噪声";
  if (slice.falseRate > 0.15) return "误报率偏高，建议抽查失实条目";
  return "表现稳定，维持当前权重";
}

export async function buildInsightReport() {
  const summary = await feedbackSummary();
  const slices: InsightSlice[] = summary.slices.map((slice) => ({
    domain: slice.domain, country: slice.country, sourceId: slice.sourceId,
    exposures: slice.exposures, sampleCount: slice.sampleCount, hitRate: slice.hitRate, falseRate: slice.falseRate,
    factor: slice.factor, status: slice.status,
    reading: readingOf({ hitRate: slice.hitRate, falseRate: slice.falseRate, active: slice.active, sampleCount: slice.sampleCount, factor: slice.factor }),
  }));
  return {
    generatedAt: new Date().toISOString(),
    advisory: "只读洞察仅供参考，不会自动写入提示词、评分标准、门槛或信源包",
    paused: summary.paused,
    minSample: summary.minSample,
    halfLifeDays: summary.halfLifeDays,
    slices,
  };
}

export async function exportInsightData() {
  const report = await buildInsightReport();
  return {
    version: 1,
    exportedAt: report.generatedAt,
    slices: report.slices.map((slice) => ({
      domain: slice.domain, country: slice.country, sourceId: slice.sourceId,
      exposures: slice.exposures, sampleCount: slice.sampleCount,
      hitRate: slice.hitRate, falseRate: slice.falseRate, factor: slice.factor, status: slice.status,
    })),
  };
}

const ImportSchema = z.object({
  version: z.literal(1),
  slices: z.array(z.object({
    domain: z.string(), country: z.string(), sourceId: z.string(),
    exposures: z.number(), sampleCount: z.number(), hitRate: z.number(), falseRate: z.number(),
    factor: z.number(), status: z.string(),
  })).max(5000),
});

export async function importInsightData(input: unknown, actor: string) {
  const parsed = ImportSchema.parse(input);
  await setSetting("imported_summary", { ...parsed, importedBy: actor, importedAt: new Date().toISOString() });
  return { imported: parsed.slices.length };
}

export async function importedSummary() {
  const settings = await getSettings();
  return settings.imported_summary;
}
