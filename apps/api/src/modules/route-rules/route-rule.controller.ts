/** HTTP adapters for project-owned edge rules. */
import type { Context } from "hono";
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

export async function updateAwsComposeRoutes(c: Context) {
  return c.json(await operationData(c, operations().updateAwsComposeRoutes(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function getDeliveryTopology(c: Context) {
  return c.json(await operationData(c, operations().getDeliveryTopology(operationContext(c), param(c, "id"))));
}
export async function getHostingDomains(c: Context) {
  return c.json(await operationData(c, operations().getHostingDomains(operationContext(c), param(c, "id"))));
}
export async function retryHostingDomainVerification(c: Context) {
  return c.json(await operationData(c, operations().retryHostingDomainVerification(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function setHostingPrimaryDomain(c: Context) {
  return c.json(await operationData(c, operations().setHostingPrimaryDomain(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function detachHostingDomain(c: Context) {
  return c.json(await operationData(c, operations().detachHostingDomain(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function attachHostingDomain(c: Context) {
  return c.json(await operationData(c, operations().attachHostingDomain(operationContext(c), param(c, "id"), await c.req.json())));
}
export async function getHostingDomainDns(c: Context) {
  return c.json(await operationData(c, operations().getHostingDomainDns(operationContext(c), param(c, "id"), { hostname: c.req.query("hostname") ?? "" })));
}
export async function configureHostingDomainDns(c: Context) {
  return c.json(await operationData(c, operations().configureHostingDomainDns(operationContext(c), param(c, "id"), await c.req.json())));
}
