/**
 * Ship read routes — mounted at /api/ship in app.ts. Self-hosted only.
 *
 * `settings:read` is only the Openship baseline (an authenticated member of the
 * active organization; scoped tokens need a settings grant and are then refused
 * by the controller). Ship authority itself comes from Authentik groups and is
 * checked in the controller for every request.
 */
import { Hono } from "hono";
import { ShipLogsQuerySchema } from "@repo/contracts";
import { secureRouter } from "../../lib/secure-router";
import * as ctrl from "./ship.controller";

const r = secureRouter(new Hono(), {
  module: "ship",
  basePath: "/api/ship",
  localOnly: true,
  mcpExcluded: "Ship reads are authorized by the caller's Authentik groups; use the openship ship commands.",
});

r.get("/access", { tag: "settings:read", auditHandledByOperation: true }, ctrl.access);
r.get("/logs", { tag: "settings:read", auditHandledByOperation: true, query: ShipLogsQuerySchema }, ctrl.logs);

export const shipRoutes = r.hono;
