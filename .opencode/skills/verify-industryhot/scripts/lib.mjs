import { existsSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawnSync, spawn } from "node:child_process";

export const SKILL_DIR = path.resolve(import.meta.dirname, "..");
export const REPO_ROOT = path.resolve(SKILL_DIR, "../../..");
export const EVIDENCE_ROOT = path.join(SKILL_DIR, "evidence");

export function evidenceDir(run) {
  const dir = path.join(EVIDENCE_ROOT, run);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readState(run) {
  const file = path.join(evidenceDir(run), "state.json");
  if (!existsSync(file)) throw new Error(`no state for run ${run}`);
  return JSON.parse(readFileSync(file, "utf8"));
}

export function saveState(run, state) {
  const dir = evidenceDir(run);
  const file = path.join(dir, "state.json");
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const next = { ...previous, ...state };
  import("node:fs").then(({ writeFileSync }) => writeFileSync(file, JSON.stringify(next, null, 2)));
  return next;
}

export async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

export function docker(args, options = {}) {
  return spawnSync("docker", args, { encoding: "utf8", ...options });
}

export async function waitFor(url, ok, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (ok(response.status)) return response;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`timed out waiting for ${url}: ${last}`);
}

export function startProcess(name, script, env, logFile) {
  const { openSync, closeSync } = requireFs();
  const fd = openSync(logFile, "a");
  const child = spawn(process.execPath, [script], { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: ["ignore", fd, fd] });
  child.unref();
  closeSync(fd);
  return { pid: child.pid, name };
}

function requireFs() {
  return { openSync: asyncFs.openSync, closeSync: asyncFs.closeSync };
}
import * as asyncFs from "node:fs";

export function listRuns() {
  if (!existsSync(EVIDENCE_ROOT)) return [];
  return readdirSync(EVIDENCE_ROOT).filter((name) => existsSync(path.join(EVIDENCE_ROOT, name, "state.json")));
}
