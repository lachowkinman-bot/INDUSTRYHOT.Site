/** Same-origin admin write request. Empty writes must omit Content-Type so the API's JSON parser does not reject them. */
export function adminWriteRequest(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
  csrf: string,
  idempotencyKey: string,
): RequestInit {
  return {
    method,
    credentials: "same-origin",
    headers: {
      "x-csrf-token": csrf,
      "idempotency-key": idempotencyKey,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}
