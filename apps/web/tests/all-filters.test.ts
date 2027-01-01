// The all-updates page must keep every category tab visible (not clipped behind the search/filter
// controls) and offer a real country/region dropdown that submits the filter.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { chromium, expect, type Browser } from "@playwright/test";
import type { FeedItemSummary } from "@aihot/contracts/site";
import { CATEGORY_KEYS, CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { readFilters } from "../app/lib/seo.ts";
import { startWebServer, type WebServer } from "./web-server.ts";

const at = "2026-10-04T08:00:00.000Z";
const item: FeedItemSummary = {
  id: "all-filters-fixture", title: "全部行业动态测试", summary: "固定摘要", reason: null,
  source: { name: "Fixture" }, publishedAt: at, timelineAt: at, category: "ai-tech", tags: [],
  score: 80, selected: true, channel: "news", x: null,
};
const countryOptions = ["美国", "英国", "日本"];
const poolRequests: string[] = [];
let web: WebServer;
let browser: Browser;

const api = createServer((req, res) => {
  const url = new URL(req.url!, "http://local");
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/api/site/meta") return res.end(JSON.stringify({ changelogVersion: "fixture" }));
  if (url.pathname === "/api/site/pool") {
    poolRequests.push(req.url!);
    const f = readFilters(url.searchParams);
    return res.end(JSON.stringify({
      filters: { ...f, q: url.searchParams.get("q"), tab: url.searchParams.get("tab") === "relevance" ? "relevance" : "time" },
      items: [{ ...item, title: f.country ? `country=${f.country}` : item.title }],
      page: 1, pageCount: 1, total: 1, todayCount: 0, freshness: at, countryOptions,
    }));
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ code: "not_found" }));
});

before(async () => {
  web = await startWebServer(api);
  browser = await chromium.launch({ channel: "chromium" });
});
after(async () => {
  await browser?.close();
  await web?.stop();
});

test("desktop keeps every category tab visible and filters through the country dropdown", async () => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 } });
  const page = await context.newPage();
  try {
    await page.goto(web.origin + "/all");
    await expect(page.getByRole("heading", { name: "全部行业动态", exact: true })).toBeVisible();

    const tabs = page.locator('nav[aria-label="筛选"] a');
    assert.equal(await tabs.count(), CATEGORY_KEYS.length + 2);
    assert.deepEqual(await tabs.allTextContents(), ["全部", "一手", ...CATEGORY_KEYS.map((key) => CATEGORY_LABELS[key])]);
    for (const label of CATEGORY_KEYS.map((key) => CATEGORY_LABELS[key])) {
      await expect(page.locator('nav[aria-label="筛选"] a', { hasText: label }).first()).toBeVisible();
    }
    for (const width of [1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const clipped = await page.evaluate(() => {
        const track = document.querySelector('nav[aria-label="筛选"]');
        const root = track?.parentElement;
        if (!track || !root) return ["missing filter track"];
        const rr = root.getBoundingClientRect();
        return [...track.querySelectorAll("a")].filter((a) => {
          const r = a.getBoundingClientRect();
          return r.left < rr.left - 0.5 || r.right > rr.right + 0.5 || r.top < rr.top - 0.5 || r.bottom > rr.bottom + 0.5 || r.right > window.innerWidth;
        }).map((a) => (a.textContent ?? "").trim());
      });
      assert.deepEqual(clipped, [], `no category tab may be clipped at ${width}px`);
    }

    const select = page.locator('select[name="country"]:visible');
    await expect(select).toBeVisible();
    assert.deepEqual(await select.locator("option").allTextContents(), ["全部国家/地区", ...countryOptions]);
    await select.selectOption("美国");
    await expect(page).toHaveURL(/\/all\?.*country=/);
    await expect(page.getByText("country=美国", { exact: true })).toBeVisible();
    await expect(page.locator('select[name="country"]:visible')).toHaveValue("美国");
    assert.ok(poolRequests.some((request) => request.includes(`country=${encodeURIComponent("美国")}`)));
  } finally {
    await context.close();
  }
});

test("phone exposes the country dropdown and keeps every category reachable in the filter sheet", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  try {
    await page.goto(web.origin + "/all");
    const select = page.locator('select[name="country"]:visible');
    await expect(select).toBeVisible();
    assert.deepEqual(await select.locator("option").allTextContents(), ["全部国家/地区", ...countryOptions]);
    await select.selectOption("日本");
    await expect(page).toHaveURL(/\/all\?.*country=/);
    await expect(page.getByText("country=日本", { exact: true })).toBeVisible();
    await expect(page.locator('select[name="country"]:visible')).toHaveValue("日本");

    await page.locator('header[data-phone-bar] button[aria-label^="筛选"]').click();
    for (const label of ["不限", "一手", ...CATEGORY_KEYS.map((key) => CATEGORY_LABELS[key])]) {
      await expect(page.getByRole("link", { name: label, exact: true })).toBeVisible();
    }
  } finally {
    await context.close();
  }
});
