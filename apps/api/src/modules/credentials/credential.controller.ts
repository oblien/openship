/** HTTP envelopes over shared credential authorization, verification and audit. */
import type { Context } from "hono";
import { CredentialResourceSchemas, parseInput } from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { param } from "../../lib/controller-helpers";
import { operationContext, operationData } from "../../lib/operation-context";

const operations = () => getPlatformKernel().credentials;
export async function workerPreview(c: Context) {
  return c.json({
    data: await operationData(
      c,
      operations().workerPreview(operationContext(c), param(c, "id"), await c.req.json()),
    ),
  });
}
export async function cloudflareInventory(c: Context) {
  return c.json({
    data: await operationData(
      c,
      operations().cloudflareInventory(operationContext(c), param(c, "id"), await c.req.json()),
    ),
  });
}
export async function workerReview(c: Context) {
  return c.json({
    data: await operationData(
      c,
      operations().workerReview(operationContext(c), param(c, "id"), await c.req.json()),
    ),
  });
}
export async function workerStorage(c: Context) {
  return c.json({
    data: await operationData(
      c,
      operations().workerStorage(operationContext(c), param(c, "id"), await c.req.json()),
    ),
  });
}
export async function connectCli(c: Context) {
  return c.json({ data: await operationData(c, operations().connectCli(operationContext(c), await c.req.json())) }, 201);
}
export async function authorize(c: Context) {
  return c.json(
    await operationData(c, operations().authorize(operationContext(c), await c.req.json())),
  );
}
export async function completeAuthorization(c: Context) {
  return c.json({
    data: await operationData(
      c,
      operations().completeAuthorization(operationContext(c), await c.req.json()),
    ),
  });
}
export async function listProviders(c: Context) {
  return c.json({ data: await operationData(c, operations().listProviders(operationContext(c))) });
}
export async function listCredentials(c: Context) {
  return c.json({ data: await operationData(c, operations().list(operationContext(c))) });
}
export async function getCredential(c: Context) {
  return c.json({ data: await operationData(c, operations().get(operationContext(c), param(c, "id"))) });
}
export async function createCredential(c: Context) {
  return c.json({ data: await operationData(c, operations().create(operationContext(c), await c.req.json())) }, 201);
}
export async function updateCredential(c: Context) {
  return c.json({ data: await operationData(c, operations().update(operationContext(c), param(c, "id"), await c.req.json())) });
}
export async function deleteCredential(c: Context) {
  return c.json(
    await operationData(
      c,
      operations().remove(
        operationContext(c),
        param(c, "id"),
        parseInput(CredentialResourceSchemas.remove.input, c.req.query()),
      ),
    ),
  );
}
export async function verifyCredential(c: Context) {
  return c.json({ data: await operationData(c, operations().verify(operationContext(c), param(c, "id"))) });
}
