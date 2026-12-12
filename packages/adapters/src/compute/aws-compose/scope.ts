import { isDeepStrictEqual } from "node:util";
import type { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import type { AwsComposePlan } from "@repo/core";
import { deployedTemplate as readTemplate, poll, readOwnedStack } from "../aws-release/stacks";
import { id, taskKey, type Template } from "./infra-shared";

export const deployedTemplate = readTemplate<Template>;

/** A partial release must leave unselected task definitions, execution
 * roles, secrets and log streams on the exact revision AWS is running. */
export function retainUnselected(next: Template, prior: Template, plan: AwsComposePlan) {
  const reject = () => {
    throw new Error(
      "This change needs a full Compose deployment. Check the service list and public routes.",
    );
  };
  for (const service of plan.services) {
    if (service.selected !== false) continue;
    const suffix = id(service.name);
    // The services stack also indexes migrations for project log queries.
    // Keep their real version even though their task definitions live in -jobs.
    const hasTask = !!next.Resources[taskKey(service.name)];
    if (hasTask !== !!prior.Resources[taskKey(service.name)]) reject();
    if (!hasTask && !prior.Outputs["Node" + suffix]) reject();
    for (const key of Object.keys(next.Resources))
      if (key.endsWith(suffix)) delete next.Resources[key];
    for (const [key, value] of Object.entries(prior.Resources))
      if (key.endsWith(suffix)) next.Resources[key] = value;
    for (const key of Object.keys(next.Outputs)) if (key.endsWith(suffix)) delete next.Outputs[key];
    for (const [key, value] of Object.entries(prior.Outputs))
      if (key.endsWith(suffix)) next.Outputs[key] = value;
    next.Outputs["Revision" + suffix] ??= prior.Outputs.Revision!;
  }
  for (const key of new Set([...Object.keys(next.Resources), ...Object.keys(prior.Resources)])) {
    if (key.startsWith("Task") && !!next.Resources[key] !== !!prior.Resources[key]) reject();
    if (
      /^(Route|AllowPort)/.test(key) &&
      !isDeepStrictEqual(next.Resources[key], prior.Resources[key])
    )
      reject();
  }
  return next;
}

export async function scopeUpdate(
  stacks: CloudFormationClient,
  stack: string,
  project: string,
  plan: AwsComposePlan,
  next: Template,
  signal: AbortSignal,
) {
  if (!plan.services.some((s) => s.selected === false)) return next;
  // A recovering worker may find the previous submission still rolling out.
  const { current } = await poll(async () => {
    const current = await readOwnedStack(stacks, stack, project, signal);
    return current?.StackStatus?.endsWith("_IN_PROGRESS") ? undefined : { current };
  }, signal);
  if (
    !current?.StackId ||
    !["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(
      current.StackStatus ?? "",
    )
  )
    throw new Error("A partial Compose deployment needs a stable previous release.");
  return retainUnselected(next, await deployedTemplate(stacks, current.StackId, signal), plan);
}
