import { isGrantRestricted } from "@repo/core";
import { repos, type Project } from "@repo/db";
import type { ExecutionContext } from "../../context";
import { authorization } from "./authorization";

/** Apply before grouping, paging or counting projects for a restricted principal. */
export function projectReadFilter(ctx: ExecutionContext) {
  if (!isGrantRestricted(ctx)) return undefined;
  const scope = { ...ctx, scopeMode: "fixed" as const };
  return (id: string) => authorization.checkPermissionOnResource(scope, {
    resourceType: "project", resourceId: id, action: "read",
  });
}

/** The query must already be scoped to the authorized organization. */
export async function readableProjects<T extends { id: string }>(ctx: ExecutionContext | null, rows: T[]): Promise<T[]> {
  const canRead = ctx && projectReadFilter(ctx);
  if (!canRead) return rows;
  const visible: T[] = [];
  for (const row of rows) if (await canRead(row.id)) visible.push(row);
  return visible;
}

/** Use the same project scope for live server readings and their stored history. */
export async function readableServerProjects(
  ctx: ExecutionContext,
  serverId: string,
  opts?: { includeLocal?: boolean },
) {
  const projects = opts?.includeLocal
    ? await repos.project.listActiveByServer(ctx.organizationId, serverId, { includeLocal: true })
    : await repos.project.listActiveByServer(ctx.organizationId, serverId);
  return (await readableProjects(ctx, projects)).map(({ id, name }) => ({ id, name }));
}

/** Enumerate a tenant's projects without the old 1,000-row ceiling, filtering before aggregation. */
export async function listAuthorizedProjects(ctx: ExecutionContext | null, organizationId: string): Promise<Project[]> {
  const projects: Project[] = [];
  const canRead = ctx && projectReadFilter(ctx);
  for (let page = 1; ; page++) {
    const result = await repos.project.listByOrganization(organizationId, { page, perPage: 500 });
    for (const project of result.rows) {
      if (canRead && !(await canRead(project.id))) continue;
      projects.push(project);
    }
    if (result.rows.length < 500 || page * 500 >= result.total) break;
  }
  return projects;
}
