import { randomBytes, randomUUID } from "node:crypto";
import { AppError, SYSTEM, type StaticSite, type StaticSiteStatus } from "@repo/core";
import { repos, type schema } from "@repo/db";
import type { ExecutionContext } from "../../../../context";
import { env } from "../../../config/env";
import { assertFreeSubdomainQuota } from "../../../lib/plan-guard";
import { createProvisionLock } from "../../../lib/provision-lock";
import { staticPublisherConfig, withStaticPublisher } from "../../cloud/static-publisher";
import { getFolderSession } from "./session-store";
import { staticArchive } from "./static-archive";

type Site = typeof schema.staticSite.$inferSelect;

function summary(site: Site): StaticSite {
  const { hostname, revision, bytes, files, publishedAt } = site;
  return { hostname, revision, bytes, files, published: !!publishedAt };
}

function changed() {
  return new AppError("This site changed. Refresh before publishing or removing it.", 409, "STATIC_SITE_CHANGED");
}

async function canManage(ctx: ExecutionContext) {
  return env.CLOUD_MODE && ctx.role === "owner" && !ctx.tokenScope &&
    (await repos.user.findById(ctx.userId))?.emailVerified;
}

export async function staticSiteStatus(ctx: ExecutionContext): Promise<StaticSiteStatus> {
  if (!await canManage(ctx)) return { available: false, site: null };
  const site = await repos.staticSite.find(ctx.organizationId);
  return { available: !!staticPublisherConfig(), site: site ? summary(site) : null };
}

/** One site for the whole account, independent of the number of Cloud spaces.
 * Pin the revision shown in the confirmation so stale tabs cannot replace it. */
export async function publishStaticSite(ctx: ExecutionContext, sessionId: string, expected: string): Promise<StaticSite> {
  if (!await canManage(ctx)) throw new AppError("A verified Cloud account owner is required", 403, "STATIC_SITE_FORBIDDEN");
  const publisher = staticPublisherConfig();
  if (!publisher) throw new AppError("Static hosting is unavailable", 503, "STATIC_PUBLISHER_UNAVAILABLE");
  const { organizationId } = ctx;

  return createProvisionLock(`static-site:${organizationId}`).run(async () => {
    const session = getFolderSession(sessionId);
    if (!session || session.orgId !== organizationId || session.userId !== ctx.userId || session.projectId ||
        !session.stagingDir || !session.uploaded || session.uploading || !session.managedWorkspaceId) {
      throw new AppError("Upload a new site folder to continue.", 404, "STATIC_SITE_SOURCE_REQUIRED");
    }
    let site = await repos.staticSite.find(organizationId);
    if ((site?.revision ?? "new") !== expected) throw changed();

    const archive = await staticArchive(session.stagingDir);
    if (!site) {
      const hostname = `site-${randomBytes(10).toString("hex")}.${SYSTEM.DOMAINS.CLOUD_DOMAIN}`;
      await assertFreeSubdomainQuota(organizationId, [hostname], session.managedWorkspaceId);
      // Reserve before talking to Pages. A lost create acknowledgement must
      // retry the same hostname, never orphan a second public site.
      site = await repos.staticSite.reserve({
        organizationId, workspaceId: session.managedWorkspaceId,
        hostname, revision: randomUUID(), ...publisher,
      });
    }
    await withStaticPublisher(site, publisher => publisher.publish(archive));
    return summary(await repos.staticSite.publish(site, {
      bytes: archive.bytes, files: archive.files, revision: randomUUID(),
    }));
  });
}

export async function removeStaticSite(ctx: ExecutionContext, expected: string) {
  if (!await canManage(ctx)) throw new AppError("A verified Cloud account owner is required", 403, "STATIC_SITE_FORBIDDEN");
  const { organizationId } = ctx;
  await createProvisionLock(`static-site:${organizationId}`).run(async () => {
    const site = await repos.staticSite.find(organizationId);
    if (!site || site.revision !== expected) throw changed();
    await withStaticPublisher(site, publisher => publisher.remove());
    await repos.staticSite.release(site);
  });
}
