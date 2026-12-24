/**
 * Credential routes.
 *
 * Gated on `settings:*`, matching the DNS credential routes this replaces: a credential is
 * one org-wide infrastructure record, read and written from the Settings page. A
 * resource-scoped root would be wrong — one registry login is not scoped to one project or
 * one domain.
 *
 * The tag is a TOKEN scope, not an org role, so a session user carries whatever their
 * membership allows. Every write therefore also takes `requireRole("admin")`: without it
 * any member could delete the org's registry login and silently break every deploy that
 * pulls a private image. Attached per-route rather than through `r.use("*")`, which would
 * run before auth and read an empty context.
 */

import { Hono } from "hono";
import { secureRouter } from "../../lib/secure-router";
import { requireRole } from "../../middleware";
import * as ctrl from "./credential.controller";
import {
  CreateCredentialBody,
  UpdateCredentialBody,
  CredentialCollectionSchemas,
  CredentialResourceSchemas,
} from "@repo/contracts";

const r = secureRouter(new Hono(), {
  module: "credentials",
  basePath: "/api/credentials",
});

r.post(
  "/:id/worker-preview",
  {
    tag: "settings:admin",
    body: CredentialResourceSchemas.workerPreview.input,
    mcpExcluded: "Runs a user-requested isolated build of project configuration.",
  },
  requireRole("admin"),
  ctrl.workerPreview,
);
r.post(
  "/:id/cloudflare-inventory",
  {
    tag: "settings:admin",
    body: CredentialResourceSchemas.cloudflareInventory.input,
    mcpExcluded: "Account inventory requires administrator access.",
  },
  requireRole("admin"),
  ctrl.cloudflareInventory,
);
r.post(
  "/:id/worker-review",
  {
    tag: "settings:admin",
    body: CredentialResourceSchemas.workerReview.input,
    mcpExcluded: "Connecting an existing Worker requires administrator access.",
  },
  requireRole("admin"),
  ctrl.workerReview,
);
r.post(
  "/:id/worker-storage",
  {
    tag: "settings:admin",
    body: CredentialResourceSchemas.workerStorage.input,
    auditHandledByOperation: true,
    mcpExcluded: "Explicit administrator selection or creation of Worker storage.",
  },
  requireRole("admin"),
  ctrl.workerStorage,
);
r.post(
  "/cli",
  {
    tag: "settings:admin",
    localOnly: true,
    auditHandledByOperation: true,
    body: CredentialCollectionSchemas.connectCli.input,
    mcpExcluded: "Interactive instance administrator consent to link the controller's CLI.",
  },
  requireRole("admin"),
  ctrl.connectCli,
);
r.post(
  "/authorization",
  {
    tag: "settings:admin",
    body: CredentialCollectionSchemas.authorize.input,
    mcp: {
      description:
        "Start an organization platform connection. Open the returned authorization URL; no provider credentials are returned.",
    },
  },
  requireRole("admin"),
  ctrl.authorize,
);
r.post(
  "/authorization/complete",
  {
    tag: "settings:admin",
    body: CredentialCollectionSchemas.completeAuthorization.input,
    auditHandledByOperation: true,
    mcpExcluded: "Browser OAuth callback, bound to the initiating authenticated session.",
  },
  requireRole("admin"),
  ctrl.completeAuthorization,
);

r.get(
  "/providers",
  {
    tag: "settings:read",
    mcp: { description: "List the credential providers this instance supports, with the fields each needs." },
  },
  ctrl.listProviders,
);
r.get(
  "/",
  { tag: "settings:read", mcp: { description: "List the organization's stored credentials. Secrets are masked." } },
  ctrl.listCredentials,
);
r.get(
  "/:id",
  { tag: "settings:read", mcp: { description: "Get one stored credential. The secret is masked." } },
  ctrl.getCredential,
);
r.post(
  "/",
  {
    tag: "settings:admin", auditHandledByOperation: true,
    body: CreateCredentialBody,
    mcp: { description: "Store a credential for a third-party provider (registry login, DNS token)." },
  },
  requireRole("admin"),
  ctrl.createCredential,
);
r.patch(
  "/:id",
  {
    tag: "settings:admin", auditHandledByOperation: true,
    body: UpdateCredentialBody,
    mcp: { description: "Rename, re-scope or rotate a stored credential." },
  },
  requireRole("admin"),
  ctrl.updateCredential,
);
r.delete(
  "/:id",
  {
    tag: "settings:admin",
    auditHandledByOperation: true,
    mcp: { description: "Delete a stored credential." },
    query: CredentialResourceSchemas.remove.input,
  },
  requireRole("admin"),
  ctrl.deleteCredential,
);
r.post(
  // A write, not a read: it records the verdict, which is what makes a credential revoked
  // upstream visible instead of silently failing every consumer.
  "/:id/verify",
  { tag: "settings:admin", auditHandledByOperation: true, mcp: { description: "Re-check a stored credential with its provider and record the result." } },
  requireRole("admin"),
  ctrl.verifyCredential,
);

export const credentialRoutes = r.hono;
