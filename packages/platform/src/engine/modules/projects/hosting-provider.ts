import type { ManagedDestination } from "@repo/core";
import type { Deployment, Project } from "@repo/db";
import type { UpdateHostingRoutesInput } from "@repo/contracts";
import type { DeploymentConfigSnapshot } from "../deployments/build.service";
import { awsHosting } from "./aws/hosting";
import { cloudflareHosting } from "./cloudflare/hosting";

export type PrepareHostingRoutes = (
  project: Project,
  active: Deployment,
  meta: DeploymentConfigSnapshot,
  input: UpdateHostingRoutesInput,
) =>
  | {
      routes: UpdateHostingRoutesInput["routes"];
      sharedPrimary?: string;
      record(providerUrl: string): Promise<void>;
    }
  | undefined;

// The saved release selects the provider. A caller cannot choose another
// credential or request a feature its deployment does not implement.
export function hostingProvider(destination: ManagedDestination) {
  switch (destination.provider) {
    case "aws":
      return awsHosting(destination);
    case "cloudflare":
      return cloudflareHosting(destination);
    default: {
      destination satisfies never;
      throw new Error("Unsupported hosting provider.");
    }
  }
}
