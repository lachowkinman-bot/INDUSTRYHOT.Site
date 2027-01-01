// Reader-facing country filter choices come from official source country tags, and filtering by
// one of them returns only that country's public items.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadPool } from "@aihot/backend/publication/pool";

const key = tag();
const country = `测试国${key}`;
const source = `country-${key}`;
const now = new Date(Date.now() + 1000);

after(async () => { await closeDb(); });

test("country options list official source countries and pool filters by them", async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, tags, next_fetch_at)
    VALUES (${source}, ${`${country} 官方`}, 'rss', 'T1', 'editorial', ${[country, "用工", "官方"]}, '2100-01-01')`;
  const { articleId } = await upsertMaterial({
    sourceId: source, url: `https://example.org/${source}`, title: "Country filter item",
    bodyText: "Confirmed material", bodyStatus: "ok", publishedAt: new Date(), via: "fetch",
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, title_zh, summary_zh, category, selected, score)
    VALUES (${articleId}, 1, 'rule', 'pass', '国家筛选测试', '摘要', 'hr', true, 80)`;
  await publishArticle(articleId, { releasedAt: new Date(Date.now() - 60_000) });

  const unfiltered = await loadPool({ channel: "all", category: null, tag: null, now });
  assert.ok(unfiltered.countryOptions.includes(country), "the official source country appears in the picker");
  assert.ok(!unfiltered.countryOptions.includes("官方"), "source nature tags are not listed as countries");

  const filtered = await loadPool({ channel: "all", category: null, tag: null, country, now });
  assert.deepEqual(filtered.items.map((i) => i.id), [articleId]);
  assert.equal(filtered.filters.country, country);
});
