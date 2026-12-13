import { AppError, BuildAccessBody, PrepareDeployBody, ResourceIdSchema, parseInput, isAcceptedDeploymentResult,
  type BuildOperations, type PrepareDeploymentInput, type BuildAccessInput, type PreparedProject, type AcceptedDeploymentResult } from "@repo/contracts";
import type { ExecutionContext } from "./context";
import type { Authorization } from "./authorization";
import type { DeploymentExecutionOptions, OperationResult } from "./deployments";

export type PlatformBuildOperations = {
  [K in keyof BuildOperations]: (ctx: ExecutionContext, ...args: Parameters<BuildOperations[K]>) => Promise<OperationResult<Awaited<ReturnType<BuildOperations[K]>>>>;
};
export interface BuildDependencies {
  prepare(ctx: ExecutionContext, input: PrepareDeploymentInput): Promise<PreparedProject>;
  access(ctx: ExecutionContext, input: BuildAccessInput, options?: DeploymentExecutionOptions): Promise<AcceptedDeploymentResult>;
  start(ctx: ExecutionContext, id: string): Promise<AcceptedDeploymentResult>;
  recordAudit(ctx: ExecutionContext, id: string, after?: Record<string, unknown>): void;
}
export function createBuildOperations(authorization: Authorization, dependencies?: BuildDependencies): PlatformBuildOperations {
  const resources = () => {
    if (!dependencies) throw new AppError("Build operations are not configured", 501, "CAPABILITY_UNAVAILABLE");
    return dependencies;
  };
  function result(context: ExecutionContext, value: unknown) {
    const data: unknown = JSON.parse(JSON.stringify(value));
    if (!isAcceptedDeploymentResult(data)) throw new AppError("Invalid build response", 500, "INVALID_DEPLOYMENT_RESPONSE");
    resources().recordAudit(context, data.deployment_id);
    return { context, data };
  }
  // Preserve the API's deployment collection rule. A grant on existing
  // projects does not authorize inspection of an arbitrary source.
  const authorizePreparation = (ctx: ExecutionContext) => authorization.authorize(ctx, {
    resourceType: "deployment", resourceId: "*", action: "write", scope: "list",
  });
  return Object.freeze({
    async prepare(ctx, value) {
      const input = parseInput(PrepareDeployBody, value);
      const context = await authorizePreparation(ctx);
      // Review combines source with saved configuration and interpolation env.
      // Require the same write authority as editing/revealing that configuration.
      if (input.projectId) await authorization.authorize(context, {
        resourceType: "project", resourceId: input.projectId, action: "write",
      });
      const data = await resources().prepare(context, input);
      resources().recordAudit(context, "*", input.includeEnv ? { includeEnv: true } : undefined);
      return { context, data };
    },
    async buildAccess(ctx, value) {
      const input = parseInput(BuildAccessBody, value);
      const context = await authorization.authorize(ctx, { resourceType: "project", resourceId: input.projectId, action: "write", capability: "deployments:trigger" });
      // A trigger may use saved configuration. The fields below can alter it,
      // including reclassifying saved runtime values before build interpolation.
      const editsConfiguration =
        input.hostingDomain || input.hostingDomains?.length || input.routingDns?.length ||
        input.publicEndpoints !== undefined || input.runtimeMode !== undefined || input.services?.length ||
        input.sourceEnvKeys?.length || Object.keys(input.envVars ?? {}).length ||
        Object.keys(input.envPhases ?? {}).length;
      if (editsConfiguration) await authorization.authorize(context, {
        resourceType: "project", resourceId: input.projectId, action: "write",
      });
      return result(context, await resources().access(context, input));
    },
    async start(ctx, value) {
      const id = parseInput(ResourceIdSchema, value);
      const context = await authorization.authorize(ctx, { resourceType: "deployment", resourceId: id, action: "write" });
      return result(context, await resources().start(context, id));
    },
  } satisfies PlatformBuildOperations);
}
