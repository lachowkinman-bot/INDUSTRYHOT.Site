// Empty admin writes (POST/DELETE/… without a body) must not send a JSON Content-Type: Fastify's
// JSON parser rejects an empty body when that header is present (FST_ERR_CTP_EMPTY_JSON_BODY).
import assert from "node:assert/strict";
import { test } from "node:test";
import { adminWriteRequest } from "../app/features/admin/request.ts";

test("empty admin writes omit Content-Type; JSON writes keep it", () => {
  const empty = adminWriteRequest("DELETE", undefined, "csrf-token", "key-1");
  const headers = empty.headers as Record<string, string>;
  assert.equal(empty.method, "DELETE");
  assert.equal(empty.credentials, "same-origin");
  assert.equal(headers["x-csrf-token"], "csrf-token");
  assert.equal(headers["idempotency-key"], "key-1");
  assert.equal(headers["content-type"], undefined);
  assert.equal(empty.body, undefined);

  const post = adminWriteRequest("POST", { paused: true }, "csrf-token", "key-2");
  assert.equal((post.headers as Record<string, string>)["content-type"], "application/json");
  assert.equal(post.body, JSON.stringify({ paused: true }));
});
