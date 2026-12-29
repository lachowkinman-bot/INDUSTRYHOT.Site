import { readState, docker } from "./lib.mjs";

const run = process.argv[2];
if (!run) { console.error("usage: stop.mjs <run>"); process.exit(2); }
const state = readState(run);
for (const [name, pid] of [["web", state.webPid], ["api", state.apiPid]]) {
  if (!pid) continue;
  try { process.kill(pid); console.log(`stopped ${name} pid ${pid}`); }
  catch (error) { console.log(`${name} pid ${pid}: ${error.code ?? error.message}`); }
}
const removed = docker(["rm", "-f", state.pgName]);
console.log(removed.status === 0 ? `removed container ${state.pgName}` : (removed.stderr || `container ${state.pgName} already gone`).trim());
console.log(`evidence kept at ${state.dir}`);
