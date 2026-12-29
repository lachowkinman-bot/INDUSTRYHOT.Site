// Exhaustive bounded check over the real source-eval weight helper implementations.
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../../..");
const weights = await import(pathToFileURL(path.join(root, "modules/source-eval/backend/weights.ts")).href);

let checked = 0;
for (let threshold = 0; threshold <= 100; threshold += 1) {
  for (let sum = 0; sum <= 200; sum += 1) {
    for (let factor = 0; factor <= 1; factor += 0.05) {
      checked += 1;
      if (sum < threshold * 2 && weights.passesWeightedGate(sum, threshold, factor)) {
        console.error(`COUNTEREXAMPLE downweight admitted sub-threshold report: sum=${sum} threshold=${threshold} factor=${factor.toFixed(2)}`);
        process.exit(1);
      }
    }
  }
}
for (let i = -100; i <= 300; i += 1) {
  const value = i / 100;
  const bounded = weights.boundWeightFactor(value);
  checked += 1;
  if (!(bounded >= 0.85 && bounded <= 1)) {
    console.error(`COUNTEREXAMPLE boundWeightFactor out of bounds: input=${value} output=${bounded}`);
    process.exit(1);
  }
}
// Edge values used by the engine.
for (const [sum, threshold] of [[120, 60], [130, 65], [128, 64], [80, 40]]) {
  checked += 1;
  if (!weights.passesWeightedGate(sum, threshold, 1)) {
    console.error(`COUNTEREXAMPLE exact threshold rejected: sum=${sum} threshold=${threshold}`);
    process.exit(1);
  }
}
console.log(JSON.stringify({ ok: true, checked, scope: "bounded exhaustive input space; real weights.ts functions" }));
