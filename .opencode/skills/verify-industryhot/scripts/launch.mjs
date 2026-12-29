import { existsSync, openSync, closeSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { EVIDENCE_ROOT, REPO_ROOT, docker, evidenceDir, freePort, waitFor } from "./lib.mjs";

const run = `run-${Date.now().toString(36)}`;
const dir = evidenceDir(run);
const pgName = `industryhot-verify-pg-${run}`;
const pgPort = await freePort();
const apiPort = await freePort();
const webPort = await freePort();
const log = (message) => console.log(`[verify:${run}] ${message}`);
const launchLog = path.join(dir, "launch.log");
const logLine = (message) => import("node:fs").then(({ appendFileSync }) => appendFileSync(launchLog, `${new Date().toISOString()} ${message}\n`));

const dbPassword = randomBytes(18).toString("hex");
const adminPassword = randomBytes(12).toString("base64url");
log("starting isolated PostgreSQL container");
const started = docker(["run", "-d", "--name", pgName, "-e", `POSTGRES_USER=aihot`, "-e", `POSTGRES_PASSWORD=${dbPassword}`, "-e", "POSTGRES_DB=aihot_verify", "-p", `127.0.0.1:${pgPort}:5432`, "postgres:17-alpine"]);
if (started.status !== 0) {
  console.error(started.stderr || started.stdout);
  process.exit(1);
}

const env = {
  DATABASE_URL: `postgres://aihot:${dbPassword}@127.0.0.1:${pgPort}/aihot_verify`,
  AIHOT_DATA_DIR: path.join(dir, "data"),
  AIHOT_CREDENTIALS_DIR: path.join(dir, "no-credentials"),
  SESSION_SECRET: randomBytes(24).toString("hex"),
  IMG_PROXY_SIGN_SECRET: randomBytes(24).toString("hex"),
  ADMIN_PASSWORD: adminPassword,
  DEV_AUTH_ROLE: "admin",
  DEV_AUTH_DISPLAY_NAME: "Verify Admin",
  COLLECT_ENABLED: "false",
  MODEL_CALLS_ENABLED: "false",
  FEISHU_CONTENT_PUSH_ENABLED: "false",
  FEISHU_INTERNAL_ENABLED: "false",
  INDEXNOW_SUBMIT_ENABLED: "false",
  API_HOST: "127.0.0.1",
  API_PORT: String(apiPort),
  API_BASE_URL: `http://127.0.0.1:${apiPort}`,
  WEB_HOST: "127.0.0.1",
  WEB_PORT: String(webPort),
  SITE_URL: `http://127.0.0.1:${webPort}`,
  LOG_LEVEL: "error",
};
const fs = await import("node:fs");
fs.mkdirSync(env.AIHOT_DATA_DIR, { recursive: true });
function save(state) { writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2)); }
save({ run, dir, pgName, pgPort, apiPort, webPort, baseUrl: `http://127.0.0.1:${webPort}`, apiUrl: `http://127.0.0.1:${apiPort}` });

async function runNode(args, label) {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => {
      fs.appendFileSync(launchLog, `--- ${label} (code ${code}) ---\n${out}\n`);
      resolve({ code, out });
    });
  });
}

log("waiting for PostgreSQL");
for (let i = 0; i < 60; i += 1) {
  const check = docker(["exec", pgName, "pg_isready", "-U", "aihot", "-d", "aihot_verify"]);
  if (check.status === 0) break;
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

log("migrating and seeding");
const migrated = await runNode(["scripts/migrate.ts"], "migrate");
if (migrated.code !== 0) { console.error(migrated.out); process.exit(1); }
const seeded = await runNode(["scripts/seed.ts"], "seed");
if (seeded.code !== 0) { console.error(seeded.out); process.exit(1); }

if (!existsSync(path.join(REPO_ROOT, "apps/web/build/server/index.js")) || process.env.SKIP_BUILD !== "1") {
  log("building web");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const build = spawnSync(npm, ["run", "build", "-w", "@aihot/web"], { cwd: REPO_ROOT, encoding: "utf8", shell: process.platform === "win32" });
  fs.appendFileSync(launchLog, `--- web build (code ${build.status}) ---\n${build.stdout ?? ""}\n${build.stderr ?? ""}\n`);
  if (build.status !== 0) { console.error(build.stdout, build.stderr); process.exit(1); }
}

function start(name, script, logName) {
  const fd = openSync(path.join(dir, logName), "a");
  const child = spawn(process.execPath, [script], { cwd: REPO_ROOT, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  child.unref();
  return child.pid;
}

log("starting api and web");
const apiPid = start("api", "apps/api/src/main.ts", "api.log");
const webPid = start("web", "apps/web/server.ts", "web.log");
const state = { run, dir, pgName, pgPort, apiPort, webPort, apiPid, webPid, baseUrl: `http://127.0.0.1:${webPort}`, apiUrl: `http://127.0.0.1:${apiPort}` };
save(state);

try {
  await waitFor(`${env.API_BASE_URL}/api/admin/source-eval/status`, (status) => status === 200, 45_000);
  const home = await waitFor(`${env.SITE_URL}/`, (status) => status === 200, 45_000);
  if (!home.ok) throw new Error("home page not ok");
  log(`ready: ${env.SITE_URL} (api ${env.API_BASE_URL})`);
  console.log(JSON.stringify({ run, baseUrl: env.SITE_URL, apiUrl: env.API_BASE_URL, evidence: dir }));
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
