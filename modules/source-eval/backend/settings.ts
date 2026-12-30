// Module settings: switches, limits and defaults shared by the api routes and the worker schedules.
import { sql, type Db } from "@aihot/backend/db";

export const DEFAULT_SETTINGS = {
  auto_run_enabled: true,
  model_calls_paused: false,
  weight_paused: false,
  phase_a_concurrency: 4,
  phase_a_timeout_ms: 15_000,
  phase_b_per_source: 2,
  phase_b_window_days: 7,
  phase_b_max_items: 200,
  sample_quota_per_domain: 8,
  structural_confirmations: 3,
  weight_min_sample: 30,
  weight_half_life_days: 90,
  hidden_categories: [] as string[],
  domain_auto_run: {} as Record<string, boolean>,
  imported_summary: null as unknown,
  sync_error: null as unknown,
};

export type ModuleSettings = typeof DEFAULT_SETTINGS;

export async function getSettings(): Promise<ModuleSettings> {
  const rows = await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM source_eval_settings`;
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const row of rows) if (row.key in DEFAULT_SETTINGS) out[row.key] = row.value;
  return out as ModuleSettings;
}

export async function getSetting<K extends keyof ModuleSettings>(key: K): Promise<ModuleSettings[K]> {
  const [row] = await sql<{ value: ModuleSettings[K] }[]>`SELECT value FROM source_eval_settings WHERE key = ${key}`;
  return row ? row.value : DEFAULT_SETTINGS[key];
}

export async function setSetting<K extends keyof ModuleSettings>(key: K, value: ModuleSettings[K], db: Db = sql) {
  await db`INSERT INTO source_eval_settings (key, value, updated_at) VALUES (${key}, ${db.json(value as never)}, now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  return value;
}
