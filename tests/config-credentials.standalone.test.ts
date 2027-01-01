// Credential resolution order: a non-empty environment variable wins; blank values fall back to the
// per-group credential file so `.env`'s empty LLM_API_KEY= never masks a mounted models.env.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const probe = `
import { credential } from "./packages/backend/src/config.ts";
console.log(JSON.stringify({ value: credential("models", "LLM_API_KEY") }));
`;

function resolveKey(env: Record<string, string | undefined>) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim()).value;
}

test("credentials prefer a non-empty environment variable and ignore blank ones", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aihot-credentials-"));
  try {
    writeFileSync(path.join(dir, "models.env"), "LLM_API_KEY=file-only-key-1234567890\n", "utf8");
    assert.equal(resolveKey({ AIHOT_CREDENTIALS_DIR: dir, LLM_API_KEY: "env-key-1234567890" }), "env-key-1234567890");
    assert.equal(resolveKey({ AIHOT_CREDENTIALS_DIR: dir, LLM_API_KEY: "" }), "file-only-key-1234567890");
    assert.equal(resolveKey({ AIHOT_CREDENTIALS_DIR: dir, LLM_API_KEY: "   " }), "file-only-key-1234567890");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
