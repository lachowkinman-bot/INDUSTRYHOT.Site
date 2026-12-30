// Versioned source packs keyed by domain and country, field-level local overrides, and upgrade merging.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "@aihot/backend/config";
import { sql, type Db } from "@aihot/backend/db";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { assertSupportedConfig } from "@aihot/backend/sources/config-keys";
import { enqueue, QUEUES } from "@aihot/backend/jobs/queue";
import { republishKey } from "@aihot/backend/jobs/publication";
import { lockedTransition } from "./guard.ts";

export interface PackSource {
  id: string;
  name: string;
  kind: string;
  config: Record<string, unknown>;
  tier?: string;
  owner_entity_id?: string | null;
  participation_mode?: string;
  interval_minutes?: number;
  tags?: string[];
  site_fulltext?: boolean;
  syndicate_fulltext?: boolean;
  verification?: Record<string, unknown>;
}

export interface SourcePack {
  domain: string;
  country: string;
  version: string;
  sources: PackSource[];
}

export interface PackEntryRow {
  source_id: string;
  pack_domain: string;
  pack_country: string;
  domain: string;
  country: string;
  dimension: string;
  status: string;
  pack_version: string;
  source: PackSource;
  conflicts: Record<string, { base: unknown; local: unknown; incoming: unknown }>;
  updated_at: Date;
}

export const PACK_FIELDS = [
  "name", "kind", "config", "tier", "owner_entity_id", "participation_mode",
  "interval_minutes", "tags", "site_fulltext", "syndicate_fulltext",
] as const;

type Field = (typeof PACK_FIELDS)[number];

const categoryLabel = new Map<string, string>(CATEGORIES.map((c) => [c.label, c.key]));
const subtopicDomain: Record<string, string> = {
  "算力/芯片": "ai-tech", "开源生态": "ai-tech", "模型发布": "ai-tech", "AI 应用": "ai-tech",
  "酒店运营": "hotel", "连锁/加盟": "restaurant", "企业财税": "finance", "法律合规": "legal",
};

function metadata(source: PackSource): { domain: string; country: string; dimension: string; audit: string } {
  const tags = source.tags ?? [];
  let domain = "";
  let country = "";
  let dimension = "";
  for (const tag of tags) {
    if (categoryLabel.has(tag)) domain = categoryLabel.get(tag)!;
    else if (subtopicDomain[tag]) domain = subtopicDomain[tag]!;
  }
  if (tags.length >= 3 && ["用工", "薪税", "社保", "工作许可"].includes(tags[1]!)) {
    country = tags[0]!;
    dimension = tags[1]!;
    if (!domain) domain = "hr";
  }
  if (!domain) domain = "hr";
  const notes = typeof source.verification?.notes === "string" ? source.verification.notes : "";
  const unreachable = source.verification?.reachable === false;
  const audit = /建议下线/.test(notes) ? "pending_offline" : unreachable ? "unverified_network" : "";
  return { domain, country, dimension, audit };
}

/** Build the baseline domain/country packs from the existing source seed data. */
export function loadBaselinePacks(): SourcePack[] {
  const parsed = JSON.parse(readFileSync(path.join(REPO_ROOT, "industry/sources.json"), "utf8")) as { sources: PackSource[] };
  const groups = new Map<string, { domain: string; country: string; sources: PackSource[] }>();
  for (const source of parsed.sources) {
    const meta = metadata(source);
    const key = `${meta.domain}\u0000${meta.country}`;
    if (!groups.has(key)) groups.set(key, { domain: meta.domain, country: meta.country, sources: [] });
    groups.get(key)!.sources.push(source);
  }
  return [...groups.values()].map((group) => {
    const body = sortJson(group.sources);
    const version = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
    return { domain: group.domain, country: group.country, version, sources: group.sources };
  }).sort((a, b) => `${a.domain}\0${a.country}`.localeCompare(`${b.domain}\0${b.country}`));
}

function sortJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortJson) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sortJson(v)])) as T;
  }
  return value;
}

/** Canonical JSON for comparing jsonb values whose key order PostgreSQL canonicalizes. */
function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

/** Normalize optional pack fields the same way the sources table stores them (absent ≡ null default). */
function packFieldValue(source: PackSource, field: Field): unknown {
  const value = (source as unknown as Record<string, unknown>)[field];
  if (value !== undefined && value !== null) return value;
  if (field === "tags") return [];
  if (field === "config") return {};
  if (field === "tier") return "T2";
  if (field === "participation_mode") return "editorial";
  if (field === "interval_minutes") return 60;
  if (field === "site_fulltext" || field === "syndicate_fulltext") return false;
  if (field === "name") return source.id;
  return null;
}

async function snapshotLocalOverrides(tx: Db, source: PackSource, packVersion: string, existing: Record<string, unknown>): Promise<void> {
  for (const field of PACK_FIELDS) {
    const localValue = existing[field] ?? null;
    const packValue = packFieldValue(source, field);
    if (stableStringify(localValue) === stableStringify(packValue)) continue;
    await tx`INSERT INTO source_eval_overrides (source_id, field, value, base_version, updated_at)
      VALUES (${source.id}, ${field}, ${tx.json(localValue as never)}, ${packVersion}, now())
      ON CONFLICT (source_id, field) DO UPDATE SET value = EXCLUDED.value, base_version = EXCLUDED.base_version, updated_at = now()`;
  }
}

async function queueRepublish(tx: Db, sourceId: string, actor: string): Promise<void> {
  await tx`INSERT INTO settings (key, value, updated_by) VALUES (${republishKey(sourceId)}, ${tx.json({ status: "queued", queuedAt: new Date().toISOString() } as never)}, ${actor})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`;
  await enqueue(QUEUES.republishSource, { sourceId }, { singletonKey: sourceId }, tx);
}

function packSourceRow(source: PackSource, version: string) {
  const meta = metadata(source);
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    config: source.config,
    tier: source.tier ?? "T2",
    first_party: (source.tier ?? "T2") === "T1",
    owner_entity_id: source.owner_entity_id ?? null,
    participation_mode: source.participation_mode ?? "editorial",
    interval_minutes: source.interval_minutes ?? 60,
    tags: source.tags ?? [],
    site_fulltext: source.site_fulltext ?? false,
    syndicate_fulltext: source.syndicate_fulltext ?? false,
    ...meta,
    version,
  };
}

async function insertSourceFromPack(db: Db, source: PackSource, version: string): Promise<boolean> {
  const row = packSourceRow(source, version);
  const inserted = await db<{ id: string }[]>`
    INSERT INTO sources (id, name, kind, config, tier, first_party, owner_entity_id, participation_mode,
      interval_minutes, tags, site_fulltext, syndicate_fulltext, enabled, next_fetch_at)
    VALUES (${row.id}, ${row.name}, ${row.kind}, ${db.json(row.config as never)}, ${row.tier}, ${row.first_party},
      ${row.owner_entity_id}, ${row.participation_mode}, ${row.interval_minutes}, ${row.tags}, ${row.site_fulltext},
      ${row.syndicate_fulltext}, true, now())
    ON CONFLICT (id) DO NOTHING RETURNING id`;
  void version;
  return inserted.length > 0;
}

async function updateSourceFields(db: Db, sourceId: string, fields: Field[], source: PackSource) {
  if (!fields.length) return;
  const values = Object.fromEntries(fields.map((field) => [field, packFieldValue(source, field)]));
  if (fields.includes("tier")) values.first_party = (values.tier ?? "T2") === "T1";
  const columns = fields.includes("tier") ? [...fields, "first_party"] : fields;
  await db`UPDATE sources SET ${db(values as never, ...columns)}, updated_at = now() WHERE id = ${sourceId}`;
}

const PUBLICATION_PACK_FIELDS = new Set<string>(["kind", "participation_mode", "site_fulltext", "syndicate_fulltext", "tier", "name", "owner_entity_id"]);

/** Apply one set of packs transactionally, preserving field-level local overrides. */
export async function syncPacks(packs: SourcePack[], actor = "pack-sync"): Promise<{ packs: number; updated: number; pending: number; deprecated: number; conflicts: number }> {
  let updated = 0, pending = 0, deprecated = 0, conflicts = 0;
  const [marker] = await sql<{ key: string }[]>`SELECT key FROM source_eval_settings WHERE key = 'packs_initialized'`;
  const globalFirstInstall = !marker;
  const incomingKeys = new Set(packs.map((pack) => `${pack.domain}\u0000${pack.country}`));
  const globalIncomingIds = new Set(packs.flatMap((pack) => pack.sources.map((source) => source.id)));
  for (const pack of packs) {
    await sql.begin(async (tx) => {
      const [existingPack] = await tx<{ version: string }[]>`SELECT version FROM source_eval_packs WHERE domain = ${pack.domain} AND country = ${pack.country} FOR UPDATE`;
      const oldEntries = await tx<PackEntryRow[]>`SELECT source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at
        FROM source_eval_pack_entries WHERE pack_domain = ${pack.domain} AND pack_country = ${pack.country}`;
      const oldById = new Map(oldEntries.map((entry) => [entry.source_id, entry]));
      const baseline = globalFirstInstall && !existingPack;
      for (const source of pack.sources) {
        try { assertSupportedConfig(source.kind as never, source.config ?? {}); }
        catch (error) { throw new Error(`invalid pack source ${source.id}: ${(error as Error).message}`); }
        const meta = metadata(source);
        let old = oldById.get(source.id);
        if (baseline) {
          const inserted = await insertSourceFromPack(tx, source, pack.version);
          if (!inserted) {
            // Existing deployment adopting its first pack: keep local values as field-level overrides.
            const [existing] = await tx<Record<string, unknown>[]>`SELECT name, kind, config, tier, owner_entity_id, participation_mode, interval_minutes, tags, site_fulltext, syndicate_fulltext
              FROM sources WHERE id = ${source.id}`;
            if (existing) await snapshotLocalOverrides(tx, source, pack.version, existing);
          }
          await tx`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at)
            VALUES (${source.id}, ${pack.domain}, ${pack.country}, ${meta.domain}, ${meta.country}, ${meta.dimension}, 'active', ${pack.version}, ${tx.json(source as never)}, '{}'::jsonb, now())
            ON CONFLICT (source_id) DO UPDATE SET pack_domain = EXCLUDED.pack_domain, pack_country = EXCLUDED.pack_country,
              domain = EXCLUDED.domain, country = EXCLUDED.country, dimension = EXCLUDED.dimension,
              pack_version = EXCLUDED.pack_version, source = EXCLUDED.source, updated_at = now()`;
          continue;
        }
        if (!old) {
          // A locally created source and its entry are never rehomed or overwritten by a pack reusing the id.
          const [localEntry] = await tx<{ source_id: string }[]>`
            SELECT source_id FROM source_eval_pack_entries WHERE source_id = ${source.id} AND pack_domain = 'local'`;
          if (localEntry) continue;
          // A source moved to another domain/country pack in this release is an upgrade of its existing entry,
          // not a pre-existing local source to snapshot as overrides.
          const [moved] = await tx<PackEntryRow[]>`SELECT source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at
            FROM source_eval_pack_entries WHERE source_id = ${source.id} AND pack_domain <> 'local'
              AND (pack_domain <> ${pack.domain} OR pack_country <> ${pack.country}) FOR UPDATE`;
          if (moved) {
            old = moved;
          } else {
            const [existingSource] = await tx<{ id: string }[]>`SELECT id FROM sources WHERE id = ${source.id}`;
            if (existingSource) {
              const [existing] = await tx<Record<string, unknown>[]>`SELECT name, kind, config, tier, owner_entity_id, participation_mode, interval_minutes, tags, site_fulltext, syndicate_fulltext
                FROM sources WHERE id = ${source.id}`;
              if (existing) await snapshotLocalOverrides(tx, source, pack.version, existing);
              await tx`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at)
                VALUES (${source.id}, ${pack.domain}, ${pack.country}, ${meta.domain}, ${meta.country}, ${meta.dimension}, 'active', ${pack.version}, ${tx.json(source as never)}, '{}'::jsonb, now())
                ON CONFLICT (source_id) DO UPDATE SET pack_domain = EXCLUDED.pack_domain, pack_country = EXCLUDED.pack_country,
                  domain = EXCLUDED.domain, country = EXCLUDED.country, dimension = EXCLUDED.dimension,
                  pack_version = EXCLUDED.pack_version, source = EXCLUDED.source, updated_at = now()`;
            } else {
              pending += 1;
              await tx`INSERT INTO source_eval_pack_entries (source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at)
                VALUES (${source.id}, ${pack.domain}, ${pack.country}, ${meta.domain}, ${meta.country}, ${meta.dimension}, 'pending', ${pack.version}, ${tx.json(source as never)}, '{}'::jsonb, now())`;
            }
            continue;
          }
        }
        const samePack = old.pack_domain === pack.domain && old.pack_country === pack.country;
        if (samePack && old.pack_version === pack.version && old.status !== "deprecated") continue;
        const readded = old.status === "deprecated";
        const overrides = await tx<{ field: string; value: unknown }[]>`SELECT field, value FROM source_eval_overrides WHERE source_id = ${source.id}`;
        const overrideMap = new Map(overrides.map((o) => [o.field, o.value]));
        const changedFields: Field[] = [];
        const removeOverrides: Field[] = [];
        const mergedConflicts = { ...(old.conflicts ?? {}) };
        for (const field of PACK_FIELDS) {
          const beforeValue = packFieldValue(old.source, field);
          const afterValue = packFieldValue(source, field);
          const prev = stableStringify(beforeValue);
          const next = stableStringify(afterValue);
          if (prev === next) continue;
          if (overrideMap.has(field)) {
            const localValue = overrideMap.get(field) ?? null;
            const localCmp = stableStringify(localValue);
            if (localCmp === next || localCmp === prev) {
              // Convergence (local already equals incoming) or revert-to-base: adopt incoming, drop the override.
              changedFields.push(field);
              removeOverrides.push(field);
              delete mergedConflicts[field];
            } else {
              mergedConflicts[field] = { base: beforeValue, local: localValue, incoming: afterValue };
              conflicts += 1;
            }
          } else {
            changedFields.push(field);
            delete mergedConflicts[field];
          }
        }
        if (removeOverrides.length) {
          await tx`DELETE FROM source_eval_overrides WHERE source_id = ${source.id} AND field = ANY(${removeOverrides}::text[])`;
        }
        if (readded) {
          pending += 1;
        } else if (changedFields.length) {
          await updateSourceFields(tx, source.id, changedFields, source);
          updated += 1;
          if (changedFields.some((field) => PUBLICATION_PACK_FIELDS.has(field))) {
            await queueRepublish(tx, source.id, actor);
          }
        }
        await tx`UPDATE source_eval_pack_entries SET status = ${readded ? "pending" : old.status},
          pack_domain = ${pack.domain}, pack_country = ${pack.country},
          domain = ${meta.domain}, country = ${meta.country}, dimension = ${meta.dimension},
          pack_version = ${pack.version}, source = ${tx.json(source as never)}, conflicts = ${tx.json(mergedConflicts as never)},
          updated_at = now() WHERE source_id = ${source.id}`;
      }
      for (const old of oldEntries) {
        if (globalIncomingIds.has(old.source_id) || old.status === "deprecated") continue;
        deprecated += 1;
        await tx`UPDATE source_eval_pack_entries SET status = 'deprecated', updated_at = now() WHERE source_id = ${old.source_id}`;
        await lockedTransition(old.source_id, "quarantined", "deprecated", actor, { pack: `${pack.domain}/${pack.country}` }, { next_probe_at: null });
      }
      await tx`INSERT INTO source_eval_packs (domain, country, version, applied_at) VALUES (${pack.domain}, ${pack.country}, ${pack.version}, now())
        ON CONFLICT (domain, country) DO UPDATE SET version = EXCLUDED.version, applied_at = now()`;
    });
  }
  // A whole pack group that disappears from the release is deprecated like individual removed sources.
  const allEntries = await sql<{ source_id: string; pack_domain: string; pack_country: string }[]>`
    SELECT source_id, pack_domain, pack_country FROM source_eval_pack_entries WHERE status <> 'deprecated' AND pack_domain <> 'local'`;
  for (const entry of allEntries) {
    if (incomingKeys.has(`${entry.pack_domain}\u0000${entry.pack_country}`)) continue;
    deprecated += 1;
    await sql`UPDATE source_eval_pack_entries SET status = 'deprecated', updated_at = now() WHERE source_id = ${entry.source_id}`;
    await lockedTransition(entry.source_id, "quarantined", "deprecated", actor, { pack: `${entry.pack_domain}/${entry.pack_country}` }, { next_probe_at: null });
  }
  await sql`INSERT INTO source_eval_settings (key, value, updated_at) VALUES ('packs_initialized', ${sql.json(true as never)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  return { packs: packs.length, updated, pending, deprecated, conflicts };
}

export async function syncBaselinePacks() {
  return syncPacks(loadBaselinePacks());
}

/** Record field-level local choices when the admin edits a source. */
export async function applySourceOverride(change: {
  sourceId: string; before: Record<string, unknown>; after: Record<string, unknown>; actor: string;
}, db: Db = sql): Promise<void> {
  const [entry] = await db<{ pack_version: string }[]>`SELECT pack_version FROM source_eval_pack_entries WHERE source_id = ${change.sourceId}`;
  for (const field of PACK_FIELDS) {
    if (!(field in change.after)) continue;
    if (stableStringify(change.before[field] ?? null) === stableStringify(change.after[field] ?? null)) continue;
    await db`INSERT INTO source_eval_overrides (source_id, field, value, base_version, updated_at)
      VALUES (${change.sourceId}, ${field}, ${db.json(change.after[field] as never)}, ${entry?.pack_version ?? null}, now())
      ON CONFLICT (source_id, field) DO UPDATE SET value = EXCLUDED.value, base_version = EXCLUDED.base_version, updated_at = now()`;
  }
}

export async function restoreOverride(sourceId: string, field: Field, actor: string) {
  if (!(PACK_FIELDS as readonly string[]).includes(field)) throw Object.assign(new Error("unknown pack field"), { statusCode: 400 });
  const [entry] = await sql<{ source: PackSource; pack_version: string }[]>`SELECT source, pack_version FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  if (!entry) throw Object.assign(new Error("source is not in a pack"), { statusCode: 400 });
  const value = packFieldValue(entry.source, field);
  await sql.begin(async (tx) => {
    await updateSourceFields(tx, sourceId, [field], entry.source);
    await tx`DELETE FROM source_eval_overrides WHERE source_id = ${sourceId} AND field = ${field}`;
    await tx`UPDATE source_eval_pack_entries SET conflicts = conflicts - ${field}, updated_at = now() WHERE source_id = ${sourceId}`;
    if (PUBLICATION_PACK_FIELDS.has(field)) await queueRepublish(tx, sourceId, actor);
  });
  return value;
}

export async function resolveConflict(sourceId: string, field: string, choice: "local" | "pack", actor: string) {
  if (!(PACK_FIELDS as readonly string[]).includes(field)) throw Object.assign(new Error("unknown pack field"), { statusCode: 400 });
  if (choice !== "local" && choice !== "pack") throw Object.assign(new Error("choice must be local or pack"), { statusCode: 400 });
  const [entry] = await sql<{ source: PackSource; conflicts: Record<string, { base: unknown; local: unknown; incoming: unknown }>; pack_version: string }[]>`
    SELECT source, conflicts, pack_version FROM source_eval_pack_entries WHERE source_id = ${sourceId} FOR UPDATE`;
  if (!entry) throw Object.assign(new Error("source is not in a pack"), { statusCode: 400 });
  const conflict = entry.conflicts?.[field];
  if (!conflict) throw Object.assign(new Error("no conflict for this field"), { statusCode: 400 });
  await sql.begin(async (tx) => {
    if (choice === "pack") {
      await updateSourceFields(tx, sourceId, [field as Field], entry.source);
      await tx`DELETE FROM source_eval_overrides WHERE source_id = ${sourceId} AND field = ${field}`;
      if (PUBLICATION_PACK_FIELDS.has(field)) await queueRepublish(tx, sourceId, actor);
    } else {
      await tx`UPDATE source_eval_overrides SET base_version = ${entry.pack_version}, updated_at = now() WHERE source_id = ${sourceId} AND field = ${field}`;
    }
    await tx`UPDATE source_eval_pack_entries SET conflicts = conflicts - ${field}, updated_at = now() WHERE source_id = ${sourceId}`;
  });
  return { sourceId, field, choice };
}

/** Admin enables a pending or deprecated pack entry as a local source. */
export async function enablePackSource(sourceId: string, actor: string) {
  const [entry] = await sql<PackEntryRow[]>`SELECT source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at
    FROM source_eval_pack_entries WHERE source_id = ${sourceId}`;
  if (!entry) throw Object.assign(new Error("pack entry not found"), { statusCode: 404 });
  await sql.begin(async (tx) => {
    const inserted = await insertSourceFromPack(tx, entry.source, entry.pack_version);
    if (!inserted) {
      const overrides = await tx<{ field: string }[]>`SELECT field FROM source_eval_overrides WHERE source_id = ${sourceId}`;
      const overridden = new Set(overrides.map((row) => row.field));
      const fields = [...PACK_FIELDS].filter((field) => !overridden.has(field));
      if (fields.length) await updateSourceFields(tx, sourceId, fields, entry.source);
      await tx`UPDATE sources SET enabled = true, updated_at = now() WHERE id = ${sourceId}`;
      if (fields.some((field) => PUBLICATION_PACK_FIELDS.has(field))) await queueRepublish(tx, sourceId, actor);
    }
    await tx`UPDATE source_eval_pack_entries SET status = 'active', updated_at = now() WHERE source_id = ${sourceId}`;
  });
  await lockedTransition(sourceId, "normal", "pack_enabled", actor, {}, { next_probe_at: null, override_by: actor, recovery_streak: 0, fail_streak: 0, structural_streak: 0 });
  return { sourceId, status: "active" };
}

export async function listPackEntries(): Promise<PackEntryRow[]> {
  return sql<PackEntryRow[]>`SELECT source_id, pack_domain, pack_country, domain, country, dimension, status, pack_version, source, conflicts, updated_at
    FROM source_eval_pack_entries ORDER BY domain, country, source_id`;
}

export async function listPacks() {
  return sql<{ domain: string; country: string; version: string; applied_at: Date }[]>`SELECT domain, country, version, applied_at FROM source_eval_packs ORDER BY domain, country`;
}

export async function listOverrides() {
  return sql<{ source_id: string; field: string; value: unknown; base_version: string | null; updated_at: Date }[]>`
    SELECT source_id, field, value, base_version, updated_at FROM source_eval_overrides ORDER BY source_id, field`;
}

export { metadata as sourceMetadata };
