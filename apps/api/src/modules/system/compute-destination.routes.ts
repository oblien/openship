import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import {
  ComputeDestinationOperations as operations,
  ComputeDestinationPaths as paths,
  ConnectedVmPaths,
  PROVIDER_ATTACHED_SERVERS_PATH,
  PROVIDER_RESOURCES_PATH,
  RELEASE_PRICING_PATH,
  ProviderOperationSchemas,
  ProviderFleetAdmin,
  parseInput,
} from "@repo/contracts";
import { getPlatformKernel } from "@repo/platform/engine/lib/platform";
import { operationContext, operationData } from "../../lib/operation-context";
import { secureRouter } from "../../lib/secure-router";

const r = secureRouter(new Hono(), { module: "system", basePath: "/api/system" });

// The static tag is read by the HTTP documentation generator. Keep it checked
// against the same permission used by the platform's scoped provider operations.
const fleetAdmin = {
  tag: "server:admin" satisfies `server:${typeof ProviderFleetAdmin.action}`,
  collection: ProviderFleetAdmin.scope === "all",
  authorizationHandledByOperation: true,
} as const;

r.get(
  "/provider-resources/release-pricing" satisfies typeof RELEASE_PRICING_PATH,
  {
    query: ProviderOperationSchemas.releasePricing.input,
    tag: "project:list",
    authorizationHandledByOperation: true,
    mcp: { description: "Estimate build and hosting costs using public provider rates." },
  },
  async (c) => c.json(await operationData(c, getPlatformKernel().providers.releasePricing(
    operationContext(c), parseInput(ProviderOperationSchemas.releasePricing.input, c.req.query()),
  ))),
);

r.post(
  "/provider-resources/vm/power" satisfies typeof ConnectedVmPaths.setConnectedVmPower,
  {
    ...fleetAdmin,
    auditHandledByOperation: true,
    rateLimit: "write-authed",
    body: ProviderOperationSchemas.setConnectedVmPower.input,
    mcp: { description: "Start or stop the VM selected in the provider authorization." },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.setConnectedVmPower(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.post(
  "/provider-resources/vm/power-state" satisfies typeof ConnectedVmPaths.getConnectedVmPower,
  {
    ...fleetAdmin,
    readOnly: true,
    rateLimit: "write-authed",
    body: ProviderOperationSchemas.getConnectedVmPower.input,
    mcp: { description: "Read the power state and consented controls of a connected VM." },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.getConnectedVmPower(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.get(
  "/provider-resources" satisfies typeof PROVIDER_RESOURCES_PATH,
  {
    query: ProviderOperationSchemas.listProviderResources.input,
    tag: "settings:read",
    authorizationHandledByOperation: true,
    mcp: {
      description:
        "List OpenShip resources linked to a provider account, including hosted projects, managed compute and attached servers.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.listProviderResources(
          operationContext(c),
          parseInput(ProviderOperationSchemas.listProviderResources.input, c.req.query()),
        ),
      ),
    );
  },
);

r.get(
  "/provider-resources/attached-servers" satisfies typeof PROVIDER_ATTACHED_SERVERS_PATH,
  {
    query: ProviderOperationSchemas.listProviderAttachments.input,
    tag: "server:list",
    authorizationHandledByOperation: true,
    mcp: {
      description:
        "List the accessible deployment servers attached to this workspace’s provider accounts and their connection IDs.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.listProviderAttachments(operationContext(c), c.req.query()),
      ),
    );
  },
);

r.use(paths.publishComputeWorker, bodyLimit({ maxSize: 4_500_000 }));

r.post(
  "/compute-destinations/estimate" satisfies typeof paths.estimateComputeDestination,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    readOnly: true,
    body: operations.estimateComputeDestination.input,
    mcp: {
      description:
        "Estimate regional Linux VM, boot disk and public IPv4 pricing for a connected cloud account.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.estimateComputeDestination(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

r.post(
  "/compute-destinations/sizes" satisfies typeof paths.listComputeSizes,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    readOnly: true,
    body: operations.listComputeSizes.input,
    mcp: {
      description: "List regional VM sizes and their CPU and memory for a connected cloud account.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.listComputeSizes(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.post(
  "/compute-destinations/machine" satisfies typeof paths.getComputeMachine,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    readOnly: true,
    body: operations.getComputeMachine.input,
    mcp: {
      description: "Read the current VM from the cloud account that owns this managed destination.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.getComputeMachine(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.post(
  "/compute-destinations/machines" satisfies typeof paths.listComputeMachines,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    readOnly: true,
    body: operations.listComputeMachines.input,
    mcp: {
      description: "Browse existing virtual machines in a connected cloud account for SSH setup.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.listComputeMachines(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.get(
  "/compute-destinations" satisfies typeof paths.listComputeDestinations,
  {
    query: operations.listComputeDestinations.input,
    ...fleetAdmin,
    mcp: {
      description:
        "List compute destinations, provisioning progress, and connected deployment servers for this organization.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.listComputeDestinations(operationContext(c), c.req.query()),
      ),
    );
  },
);

r.post(
  "/compute-destinations" satisfies typeof paths.createComputeDestination,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.createComputeDestination.input,
    mcp: {
      description:
        "Provision a destination with an organization-owned cloud connection. AWS and Azure bill the connected account.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.createComputeDestination(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

r.post(
  "/compute-destinations/power" satisfies typeof paths.setComputePower,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.setComputePower.input,
    mcp: {
      description:
        "Start or stop an OpenShip-managed VM. Stopping releases its compute allocation and interrupts running services.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.setComputePower(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.post(
  "/compute-destinations/resize" satisfies typeof paths.resizeComputeDestination,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.resizeComputeDestination.input,
    mcp: {
      description:
        "Change the VM size of an existing destination. The provider may restart the machine.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.resizeComputeDestination(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

r.post(
  "/compute-destinations/retry" satisfies typeof paths.retryComputeDestination,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.retryComputeDestination.input,
    mcp: {
      description: "Resume a failed destination operation against its existing provider resource.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.retryComputeDestination(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

r.post(
  "/compute-destinations/remove" satisfies typeof paths.removeComputeDestination,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.removeComputeDestination.input,
    mcp: {
      description:
        "Destroy this destination and its provider resources, including its VM disk or Worker. Move workloads and detach domains first.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.removeComputeDestination(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

r.post(
  "/compute-destinations/worker/publish" satisfies typeof paths.publishComputeWorker,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.publishComputeWorker.input,
    mcp: {
      description:
        "Publish a bundled JavaScript module or static assets to this organization’s Cloudflare Worker.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.publishComputeWorker(operationContext(c), await c.req.json()),
      ),
    );
  },
);

r.post(
  "/compute-destinations/worker/domain" satisfies typeof paths.setComputeWorkerDomain,
  {
    ...fleetAdmin,
    rateLimit: "write-authed",
    auditHandledByOperation: true,
    body: operations.setComputeWorkerDomain.input,
    mcp: {
      description: "Attach or detach a custom hostname on the selected Worker and Cloudflare zone.",
    },
  },
  async (c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await operationData(
        c,
        getPlatformKernel().providers.setComputeWorkerDomain(
          operationContext(c),
          await c.req.json(),
        ),
      ),
    );
  },
);

export const computeDestinationRoutes = r.hono;
