// Objective source-pack lint: structure, uniqueness, supported config keys and required registry fields.
// Produces compliance/health counts (not "accuracy"); exits non-zero on any violation.
import { loadBaselinePacks } from "../modules/source-eval/backend/packs.ts";
import { assertSupportedConfig } from "@aihot/backend/sources/config-keys";

const packs = loadBaselinePacks();
const seen = new Set<string>();
const problems: string[] = [];
let sources = 0;
for (const pack of packs) {
  if (!pack.domain || !pack.version) problems.push(`invalid pack identity: ${pack.domain}/${pack.country}`);
  for (const source of pack.sources) {
    sources += 1;
    if (seen.has(source.id)) problems.push(`duplicate source id: ${source.id}`);
    seen.add(source.id);
    if (!["rss", "web_list", "json_list", "x_search", "mp_account", "external"].includes(source.kind)) problems.push(`${source.id}: unknown kind ${source.kind}`);
    try { assertSupportedConfig(source.kind as never, source.config ?? {}); } catch (error) { problems.push(`${source.id}: ${(error as Error).message}`); }
    if (!source.name?.trim()) problems.push(`${source.id}: missing name`);
    if (!source.config || typeof source.config !== "object") problems.push(`${source.id}: missing config`);
  }
}
const compliance = sources === 0 ? 0 : Number((((sources - problems.length) / sources) * 100).toFixed(1));
console.log(JSON.stringify({ packs: packs.length, sources, compliance, problems }, null, 2));
if (problems.length) process.exitCode = 1;
