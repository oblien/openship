import { AmplifyClient, ListBranchesCommand } from "@aws-sdk/client-amplify";
import { AppRunnerClient, DescribeServiceCommand } from "@aws-sdk/client-apprunner";
import {
  ElasticBeanstalkClient,
  DescribeEnvironmentResourcesCommand,
} from "@aws-sdk/client-elastic-beanstalk";
import { EKSClient, DescribeClusterCommand } from "@aws-sdk/client-eks";
import { SchedulerClient, GetScheduleCommand } from "@aws-sdk/client-scheduler";
import type { AwsImportKind, ProviderInspection } from "@repo/core";
import { hostnames } from "../../provider-import";
import type { Config, Request } from "../import-data";
import { pages, usingClient } from "../import-utils";
import { reportFailure } from "./indexing";

// Read extra details only for the chosen deployment. Keep the list projection
// usable for roles with limited access and never persist full provider objects.
export async function inspectApplication(
  kind: AwsImportKind,
  view: ProviderInspection,
  config: Config,
  request: Request,
) {
  try {
    switch (kind) {
      case "eks": {
        const { cluster } = await usingClient(new EKSClient(config), (c) =>
          c.send(new DescribeClusterCommand({ name: view.name }), request),
        );
        if (!cluster || cluster.arn !== view.id) throw new Error("Unexpected cluster");
        view.status = cluster.status ?? view.status;
        view.detail = ["Kubernetes", cluster.version, cluster.platformVersion]
          .filter(Boolean)
          .join(" · ");
        for (const pool of cluster.computeConfig?.nodePools ?? [])
          view.components.push({ name: pool, detail: "EKS Auto Mode" });
        break;
      }
      case "apprunner": {
        view.domains = hostnames([view.detail]);
        const { Service } = await usingClient(new AppRunnerClient(config), (c) =>
          c.send(new DescribeServiceCommand({ ServiceArn: view.id }), request),
        );
        if (!Service || Service.ServiceArn !== view.id) throw new Error("Unexpected service");
        const size = Service.InstanceConfiguration;
        const quantity = (value: string | undefined, unit: string) =>
          value && /^\d+$/.test(value) ? value + " " + unit : value;
        view.detail =
          [quantity(size?.Cpu, "CPU units"), quantity(size?.Memory, "MB")]
            .filter(Boolean)
            .join(" · ") || view.detail;
        view.domains = hostnames([Service.ServiceUrl]);
        view.status = Service.Status ?? view.status;
        break;
      }
      case "beanstalk": {
        const { EnvironmentResources: r } = await usingClient(
          new ElasticBeanstalkClient(config),
          (c) =>
            c.send(new DescribeEnvironmentResourcesCommand({ EnvironmentId: view.id }), request),
        );
        for (const lb of r?.LoadBalancers ?? [])
          if (lb.Name) view.components.push({ name: lb.Name, detail: "Load balancer" });
        for (const group of r?.AutoScalingGroups ?? [])
          if (group.Name) view.components.push({ name: group.Name, detail: "Auto Scaling" });
        break;
      }
      case "amplify": {
        const branches = await usingClient(new AmplifyClient(config), (c) =>
          pages(async (nextToken) => {
            const d = await c.send(new ListBranchesCommand({ appId: view.id, nextToken }), request);
            return [d.branches, d.nextToken];
          }),
        );
        for (const b of branches)
          if (b.branchName)
            view.components.push({
              name: b.branchName,
              detail: [b.stage, b.framework].filter(Boolean).join(" · ") || "Branch",
            });
        break;
      }
      case "schedule": {
        const { Target, ScheduleExpression, ScheduleExpressionTimezone } = await usingClient(
          new SchedulerClient(config),
          (c) =>
            c.send(
              new GetScheduleCommand({ Name: view.name, GroupName: view.id.split("/").at(-2) }),
              request,
            ),
        );
        view.detail =
          [ScheduleExpression, ScheduleExpressionTimezone].filter(Boolean).join(" · ") ||
          view.detail;
        const task = Target?.EcsParameters?.TaskDefinitionArn?.split("/").at(-1);
        if (task) view.components.push({ name: task, detail: "Scheduled ECS task" });
        break;
      }
    }
    view.components.sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    const { reason } = reportFailure(kind, error);
    view.warnings.push(
      reason === "denied"
        ? "Additional deployment details could not be read. Check the connection’s permissions."
        : "Some deployment details are unavailable. Refresh to try again.",
    );
  }
}
