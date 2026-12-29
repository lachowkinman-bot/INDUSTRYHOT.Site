import { writeFileSync } from "node:fs";
import path from "node:path";
import { readState } from "./lib.mjs";

const run = process.argv[2];
if (!run) { console.error("usage: drive.mjs <run>"); process.exit(2); }
const state = readState(run);
const dir = state.dir;
const results = {};
const assert = (name, pass, detail = "") => {
  results[name] = { pass, detail };
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!pass) process.exitCode = 1;
};

const home = await fetch(`${state.baseUrl}/`);
const homeHtml = await home.text();
writeFileSync(path.join(dir, "home.html"), homeHtml);
assert("public home renders", home.status === 200 && homeHtml.includes("九域热点"), `HTTP ${home.status}, ${homeHtml.length} bytes`);
assert("public home exposes no quality metrics", !/命中率|误报率|统计权重|来源不足|sampleCount/.test(homeHtml));

const admin = await fetch(`${state.baseUrl}/admin/source-eval`);
const adminHtml = await admin.text();
writeFileSync(path.join(dir, "admin-source-eval.html"), adminHtml);
assert("admin source-eval page renders through web proxy", admin.status === 200 && adminHtml.includes("信源检索评估"), `HTTP ${admin.status}, ${adminHtml.length} bytes`);

const headers = { "x-csrf-token": "dev", "content-type": "application/json" };
for (const [name, url] of [
  ["status", "/api/admin/source-eval/status"],
  ["sources", "/api/admin/source-eval/sources"],
  ["weights", "/api/admin/source-eval/weights"],
  ["insights", "/api/admin/source-eval/insights"],
]) {
  const response = await fetch(`${state.baseUrl}${url}`, { headers });
  const text = await response.text();
  writeFileSync(path.join(dir, `${name}.json`), text);
  assert(`admin ${name} API through web proxy`, response.status === 200, `HTTP ${response.status}`);
  if (name === "sources" && response.status === 200) {
    const data = JSON.parse(text);
    assert("baseline source pack seeded", data.total >= 190 && data.rows.some((row) => row.packStatus === "active"), `total ${data.total}`);
    assert("admin source rows include domain/country slices", data.rows.some((row) => row.domain && row.country));
  }
  if (name === "status" && response.status === 200) {
    const data = JSON.parse(text);
    assert("readiness status has settings and guard counts", typeof data.llmKeyConfigured === "boolean" && data.guards && data.settings?.auto_run_enabled === true);
  }
}

// A write path through the real proxy: 30-day weight pause toggle with CSRF token.
const pause = await fetch(`${state.baseUrl}/api/admin/source-eval/weights/pause`, { method: "POST", headers, body: JSON.stringify({ paused: true }) });
assert("admin write through web proxy (weights pause)", pause.status === 200, `HTTP ${pause.status}`);
const resume = await fetch(`${state.baseUrl}/api/admin/source-eval/weights/pause`, { method: "POST", headers, body: JSON.stringify({ paused: false }) });
assert("admin write restore (weights resume)", resume.status === 200, `HTTP ${resume.status}`);

writeFileSync(path.join(dir, "drive.json"), JSON.stringify(results, null, 2));
console.log(`evidence: ${dir}`);
