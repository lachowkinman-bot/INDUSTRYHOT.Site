import { readState, docker } from "./lib.mjs";

const run = process.argv[2];
if (!run) { console.error("usage: doctor.mjs <run>"); process.exit(2); }
const state = readState(run);
let ok = true;
const check = (name, pass, detail = "") => { console.log(`${pass ? "OK" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!pass) ok = false; };

for (const [name, pid] of [["api", state.apiPid], ["web", state.webPid]]) {
  try { process.kill(pid, 0); check(`${name} process`, true, `pid ${pid}`); }
  catch { check(`${name} process`, false, `pid ${pid} not alive`); }
}
const pg = docker(["inspect", "-f", "{{.State.Running}}", state.pgName]);
check("postgres container", pg.status === 0 && pg.stdout.trim() === "true", state.pgName);

try {
  const home = await fetch(`${state.baseUrl}/`);
  const html = await home.text();
  check("web home", home.status === 200 && html.includes("九域热点"), `HTTP ${home.status}`);
  const status = await fetch(`${state.apiUrl}/api/admin/source-eval/status`);
  const body = await status.json();
  check("source-eval api", status.status === 200 && typeof body.llmKeyConfigured === "boolean", `HTTP ${status.status}`);
  const page = await fetch(`${state.baseUrl}/admin/source-eval`);
  const adminHtml = await page.text();
  check("admin source-eval page", page.status === 200 && adminHtml.includes("信源检索评估"), `HTTP ${page.status}`);
} catch (error) {
  check("http", false, String(error));
}
process.exit(ok ? 0 : 1);
