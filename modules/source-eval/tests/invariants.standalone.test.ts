import assert from "node:assert/strict";
import { test } from "node:test";
import { passesWeightedGate, boundWeightFactor } from "../backend/weights.ts";
import { needsExtraKey } from "../backend/candidates.ts";
import { loadBaselinePacks } from "../backend/packs.ts";

test("a downweight factor never admits a raw score below the doubled threshold", () => {
  for (const threshold of [40, 60, 65, 64, 76]) {
    for (const sum of [0, threshold * 2 - 1]) {
      for (const factor of [0.85, 0.9, 0.95, 1]) {
        assert.equal(passesWeightedGate(sum, threshold, factor), false);
      }
    }
    assert.equal(passesWeightedGate(threshold * 2, threshold, 1), true);
    assert.equal(passesWeightedGate(threshold * 2, threshold, 0.99), false);
  }
});

test("weight factors are bounded downweights only", () => {
  assert.equal(boundWeightFactor(1.5), 1);
  assert.equal(boundWeightFactor(0.1), 0.85);
  assert.equal(boundWeightFactor(0.93), 0.93);
});

test("baseline source packs satisfy objective structural compliance", () => {
  const packs = loadBaselinePacks();
  const ids = new Set<string>();
  for (const pack of packs) {
    assert.ok(pack.domain && pack.version);
    for (const source of pack.sources) {
      assert.ok(source.id && source.name && source.kind && source.config);
      assert.equal(ids.has(source.id), false, `duplicate ${source.id}`);
      ids.add(source.id);
    }
  }
  assert.ok(ids.size >= 1);
  assert.equal(needsExtraKey("x_search", "https://x.com/a"), true);
  assert.equal(needsExtraKey("rss", "https://example.com/feed"), false);
});
