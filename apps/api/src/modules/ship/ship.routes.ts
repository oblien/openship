/**
 * Ship routes — mounted at /api/ship in app.ts. Self-hosted only.
 *
 * Reads (`settings:read`): the tag is only the Openship baseline (an
 * authenticated member of the active organization; scoped tokens need a
 * settings grant and are then refused by the controller). Ship authority comes
 * from Authentik groups, checked in the controller on every request.
 *
 * Domains (`git:*`, operation-authorized like /api/git): reading values.yaml
 * and publishing the change run the git operations as the caller, which check
 * the caller's repository access; the controller adds the Authentik check.
 */
import { Hono } from "hono";
import { ShipDomainAddBodySchema, ShipLogsQuerySchema, ShipServiceQuerySchema } from "@repo/contracts";
import { secureRouter } from "../../lib/secure-router";
import * as ctrl from "./ship.controller";

const r = secureRouter(new Hono(), {
  module: "ship",
  basePath: "/api/ship",
  localOnly: true,
  mcpExcluded: "Ship is authorized by the caller's Authentik groups; use the openship ship commands.",
});

r.get("/access", { tag: "settings:read", auditHandledByOperation: true }, ctrl.access);
r.get("/logs", { tag: "settings:read", auditHandledByOperation: true, query: ShipLogsQuerySchema }, ctrl.logs);
r.get(
  "/domains",
  { tag: "git:read", authorizationHandledByOperation: true, auditHandledByOperation: true, query: ShipServiceQuerySchema },
  ctrl.domains,
);
r.post(
  "/domains",
  { tag: "git:write", authorizationHandledByOperation: true, auditHandledByOperation: true, body: ShipDomainAddBodySchema },
  ctrl.addDomain,
);

export const shipRoutes = r.hono;
