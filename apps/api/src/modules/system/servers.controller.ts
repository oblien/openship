/** HTTP status/envelope adapters over the shared server operations. */
import type { Context } from "hono";
import { parseInput, ServerResourceSchemas } from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { param } from "../../lib/controller-helpers";
import { operationContext, operationData } from "../../lib/operation-context";
import { operationEvents } from "../../lib/operation-stream";

const operations = () => getPlatformKernel().servers;
export async function serverDestinations(c: Context) {
  return c.json(await operationData(c, operations().destinations(operationContext(c))));
}
export async function buildServers(c: Context) {
  return c.json(await operationData(c, operations().buildServers(operationContext(c))));
}
export async function buildServerStatus(c: Context) {
  c.header("Cache-Control", "private, no-store");
  return c.json(await operationData(c, operations().buildServerStatus(operationContext(c), param(c, "id"))));
}
export async function designateBuildServer(c: Context) {
  return c.json(await operationData(c, operations().designateBuildServer(operationContext(c), param(c, "id"))));
}
export async function listServers(c: Context) {
  return c.json(await operationData(c, operations().list(operationContext(c))));
}
export async function getServer(c: Context) {
  return c.json(await operationData(c, operations().get(operationContext(c), param(c, "id"))));
}
export async function getInfrastructure(c: Context) {
  return c.json(await operationData(c, operations().infrastructure(operationContext(c), param(c, "id"))));
}
export async function inspectSwarm(c: Context) {
  const details = c.req.query("details");
  const input = parseInput(ServerResourceSchemas.inspectSwarm.input, {
    ...(details === undefined ? {} : { details: details === "true" ? true : details === "false" ? false : details }),
  });
  return c.json(await operationData(c, operations().inspectSwarm(operationContext(c), param(c, "id"), input)));
}
export async function connectSwarm(c: Context) {
  return c.json(await operationData(c, operations().connectSwarm(operationContext(c), param(c, "id"), await c.req.json())), 201);
}
export async function probeReachability(c: Context) {
  return c.json(await operationData(c, operations().reachability(operationContext(c), param(c, "id"))));
}
export async function createServer(c: Context) {
  return c.json(await operationData(c, operations().create(operationContext(c), await c.req.json())), 201);
}
export async function updateServer(c: Context) {
  return c.json(await operationData(c, operations().update(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function serverDeletionPreview(c: Context) {
  return c.json(await operationData(c, operations().deletionPreview(operationContext(c), param(c, "id"))));
}
export async function deleteServer(c: Context) {
  const result = await operationData(c, operations().remove(operationContext(c), param(c, "id"), {
    destroyOnSource: c.req.query("destroyOnSource") === "true",
  }));
  return c.json(result, result.ok ? 200 : 409);
}
export async function execOnServer(c: Context) {
  return c.json({ data: await operationData(c, operations().exec(operationContext(c), param(c, "id"), await c.req.json())) });
}

export async function createManagedServer(c: Context) {
  return c.json(await operationData(c, operations().createManaged(operationContext(c), await c.req.json())), 201);
}
export async function availableManagedServers(c: Context) {
  return c.json(await operationData(c, operations().availableManaged(operationContext(c))));
}
export async function connectManagedServer(c: Context) {
  return c.json(await operationData(c, operations().connectManaged(operationContext(c), await c.req.json())), 201);
}
export async function serverUsage(c: Context) {
  return c.json(await operationData(c, operations().usage(operationContext(c), param(c, "id"))));
}
export async function serverUsageConsumers(c: Context) {
  const input = parseInput(ServerResourceSchemas.usageConsumers.input, { resource: c.req.query("resource") });
  c.header("Cache-Control", "private, no-store");
  return c.json(await operationData(c, operations().usageConsumers(operationContext(c), param(c, "id"), input)));
}
export async function serverUsageHistory(c: Context) {
  const from = c.req.query("from");
  const to = c.req.query("to");
  const input = parseInput(ServerResourceSchemas.usageHistory.input, {
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  });
  return c.json(await operationData(c, operations().usageHistory(operationContext(c), param(c, "id"), input)));
}
export async function getServerFirewall(c: Context) {
  return c.json(await operationData(c, operations().getFirewall(operationContext(c), param(c, "id"))));
}
export async function getServerNetworkSettings(c: Context) {
  const details = c.req.query("details");
  const input = parseInput(ServerResourceSchemas.getNetworkSettings.input, {
    details: details === "true" ? true : details === "false" ? false : details,
  });
  return c.json(await operationData(c, operations().getNetworkSettings(operationContext(c), param(c, "id"), input)));
}
export async function updateServerNetworkSettings(c: Context) {
  return c.json(await operationData(c, operations().updateNetworkSettings(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function ensureServer(c: Context) {
  return c.json(await operationData(c, operations().ensure(operationContext(c), param(c, "id"))), 202);
}
export async function previewServerResize(c: Context) {
  return c.json(await operationData(c, operations().previewResize(operationContext(c), param(c, "id"))));
}
export async function resizeServer(c: Context) {
  return c.json(await operationData(c, operations().resize(operationContext(c), param(c, "id"), await c.req.json())), 202);
}
export async function retryServerOperation(c: Context) {
  return c.json(await operationData(c, operations().retry(operationContext(c), param(c, "id"))), 202);
}
export async function removeManagedServer(c: Context) {
  return c.json(await operationData(c, operations().removeManaged(operationContext(c), param(c, "id"), await c.req.json())), 202);
}

export async function serverSecurity(c: Context) {
  return c.json({ data: await operationData(c, operations().security(operationContext(c), param(c, "id"))) });
}
export async function checkServerSecurity(c: Context) {
  return c.json({ data: await operationData(c, operations().checkSecurity(operationContext(c), param(c, "id"))) });
}
export async function planServerSecurity(c: Context) {
  return c.json({ data: await operationData(c, operations().planSecurityPatch(operationContext(c), param(c, "id"), await c.req.json())) });
}
export async function applyServerSecurity(c: Context) {
  return c.json({ data: await operationData(c, operations().applySecurityPatch(operationContext(c), param(c, "id"), await c.req.json())) });
}
export async function serverSecurityRuns(c: Context) {
  return c.json({ data: await operationData(c, operations().securityRuns(operationContext(c), param(c, "id"))) });
}

export async function serverSecurityRunEvents(c: Context) {
  return operationEvents(c, signal => operations().openSecurityRunEvents(
    operationContext(c), param(c, "id"), param(c, "runId"), { signal },
  ));
}
