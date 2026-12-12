import {
  awsComposePrimaryDomain,
  awsComposeRoutes,
  projectDomainCapabilities,
  type ManagedDestination,
} from "@repo/core";
import type { DeploymentConfigSnapshot } from "../../deployments/build.service";
import { prepareAwsComposeRoutes } from "./compose-routing";

export function awsHosting(destination: Extract<ManagedDestination, { provider: "aws" }>) {
  return {
    dns: "connected" as const,
    customDomains: (providerUrl: string) =>
      projectDomainCapabilities({ awsRelease: destination, providerUrl }).customDomains,
    setup: (meta: DeploymentConfigSnapshot) => meta.awsPublication?.domainSetup,
    compose:
      destination.kind === "compose"
        ? {
            prepare: prepareAwsComposeRoutes,
            receipt: (meta: DeploymentConfigSnapshot) => meta.awsPublication,
          }
        : undefined,
    primary: (hostnames: string[]) => awsComposePrimaryDomain(destination.compose, hostnames),
    dedicated(hostname: string, meta: DeploymentConfigSnapshot) {
      return [
        ...awsComposeRoutes(meta.awsRelease?.compose),
        ...awsComposeRoutes(destination.compose),
      ].some((route) => route.hostnames?.includes(hostname));
    },
  };
}
