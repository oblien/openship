/** HTTP adapters for project-owned edge rules. */
import type { ExecutionContext, OperationResult } from "@repo/platform";
import type { Context } from "hono";
import { ProjectRoutingSchemas, parseInput } from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { operationContext, operationData } from "../../lib/operation-context";
import { param } from "../../lib/controller-helpers";

const operations = () => getPlatformKernel().projects;
export async function listRouteRules(c: Context) {
  return c.json({ rules: await operationData(c, operations().listRouteRules(operationContext(c), param(c, "id"))) });
}
export async function createRouteRule(c: Context) {
  return c.json({ rule: await operationData(c, operations().createRouteRule(operationContext(c), param(c, "id"), await c.req.json())) }, 201);
}
export async function updateRouteRule(c: Context) {
  return c.json({ rule: await operationData(c, operations().updateRouteRule(operationContext(c), param(c, "id"), {
    ...await c.req.json(), ruleId: param(c, "ruleId"),
  })) });
}
export async function deleteRouteRule(c: Context) {
  return c.json(await operationData(c, operations().removeRouteRule(operationContext(c), param(c, "id"), param(c, "ruleId"))));
}

export async function listRouteProtection(c: Context) {
  return c.json({ data: await operationData(c, operations().listRouteProtection(operationContext(c), param(c, "id"))) });
}
export async function changeRouteProtection(c: Context) {
  return c.json({ data: await operationData(c, operations().changeRouteProtection(operationContext(c), param(c, "id"), await c.req.json())) });
}

export async function getEdgePages(c: Context) {
  return c.json(await operationData(c, operations().getEdgePages(operationContext(c), param(c, "id"))));
}
export async function updateEdgePages(c: Context) {
  return c.json(await operationData(c, operations().updateEdgePages(operationContext(c), param(c, "id"), await c.req.json())));
}

// Body validation and permissions come from the same registered routing operation
// for HTTP, MCP and the native SDK. Resolve the kernel inside each request.
function routingWrite<Input, Output extends object>(
  select: (projects: ReturnType<typeof operations>) =>
    (context: ExecutionContext, id: string, input: Input) => Promise<OperationResult<Output>>,
) {
  return async (c: Context) => {
    const write = select(operations());
    const result = write(operationContext(c), param(c, "id"), await c.req.json<Input>());
    return c.json(await operationData(c, result));
  };
}

export const updateHostingRoutes = routingWrite((projects) => projects.updateHostingRoutes);
export const retryHostingDomainVerification = routingWrite((projects) => projects.retryHostingDomainVerification);
export const setHostingPrimaryDomain = routingWrite((projects) => projects.setHostingPrimaryDomain);
export const detachHostingDomain = routingWrite((projects) => projects.detachHostingDomain);
export const attachHostingDomain = routingWrite((projects) => projects.attachHostingDomain);
export const configureHostingDomainDns = routingWrite((projects) => projects.configureHostingDomainDns);

export async function getDeliveryTopology(c: Context) {
  return c.json(await operationData(c, operations().getDeliveryTopology(operationContext(c), param(c, "id"))));
}
export async function getHostingDomains(c: Context) {
  return c.json(await operationData(c, operations().getHostingDomains(operationContext(c), param(c, "id"))));
}
export async function getHostingDomainDns(c: Context) {
  const input = parseInput(ProjectRoutingSchemas.getHostingDomainDns.input, c.req.query());
  return c.json(await operationData(c, operations().getHostingDomainDns(operationContext(c), param(c, "id"), input)));
}
