// Admin-only HTTP guard for the module's api paths: a live admin session and, for writes, its CSRF token.
import type { FastifyReply, FastifyRequest } from "fastify";
import { sessionPrincipal, type AdminPrincipal } from "@aihot/backend/admin/auth";

export type ModuleAdminHandler = (req: FastifyRequest, reply: FastifyReply, admin: AdminPrincipal) => Promise<unknown>;

export function adminRoute(fn: ModuleAdminHandler) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    const admin = await sessionPrincipal(req.headers.cookie);
    if (!admin) return reply.code(401).send({ detail: "Sign in to the admin first." });
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-csrf-token"] !== admin.csrf) {
      return reply.code(403).send({ detail: "Missing or stale CSRF token." });
    }
    try {
      return await fn(req, reply, admin);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status && status >= 400 && status < 500) {
        return reply.code(status).send({ detail: String((error as Error).message).slice(0, 300) });
      }
      if ((error as { name?: string }).name === "ZodError") {
        return reply.code(400).send({ detail: String((error as Error).message).slice(0, 300) });
      }
      if ((error as { code?: string }).code === "conflict") {
        return reply.code(409).send({ detail: (error as Error).message });
      }
      req.log.error({ err: error, path: req.url.split("?")[0] }, "source-eval api error");
      return reply.code(500).send({ detail: String((error as Error).message).slice(0, 300) });
    }
  };
}

export const q = (req: FastifyRequest) => {
  const raw = (req.query ?? {}) as Record<string, unknown>;
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) out[key] = value.length ? String(value[0]) : undefined;
    else if (value === undefined || value === null) out[key] = undefined;
    else out[key] = String(value);
  }
  return out;
};
export const body = <T = Record<string, unknown>>(req: FastifyRequest) => (req.body ?? {}) as T;
export const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
