import type {
  AwsComposeRoute,
  AwsComposePlan,
  AwsComposeService,
} from "@repo/core";
import {
  attr,
  id,
  output,
  ref,
  rejectDynamicReferences,
  replicasKey,
  required,
  scheduleKey,
  serviceKey,
  sub,
  taskKey,
  volumeKey,
  type Template,
} from "./infra-shared";

const allow = (Action: string[], Resource: unknown) => ({ Effect: "Allow", Action, Resource });
const role = (Service: string, Statement: object[]) => ({
  Type: "AWS::IAM::Role",
  Properties: {
    AssumeRolePolicyDocument: {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "aws:SourceAccount": ref("AWS::AccountId") } },
        },
      ],
    },
    Policies: [
      {
        PolicyName: "OpenShip",
        PolicyDocument: { Version: "2012-10-17", Statement },
      },
    ],
  },
});

function mounts(
  template: Template,
  service: AwsComposeService,
  foundation: Record<string, string>,
) {
  if (!service.volumes.length) return {};
  const filesystem = required(foundation, "FileSystem");
  const taskRole = "FileRole" + id(service.name);
  // A named volume may appear at multiple mount paths in the same container.
  // Define it once, granting write only if at least one mount is writable.
  const volumes = new Map<string, boolean>();
  for (const volume of service.volumes) {
    volumes.set(volume.name, Boolean(volumes.get(volume.name)) || !volume.readOnly);
  }
  const grants: object[] = [];
  const Volumes = Array.from(volumes, ([name, writable]) => {
    const Name = volumeKey(name);
    const AccessPointId = required(foundation, Name);
    const actions = ["elasticfilesystem:ClientMount"];
    if (writable) actions.push("elasticfilesystem:ClientWrite");
    grants.push({
      ...allow(
        actions,
        sub(
          "arn:${AWS::Partition}:elasticfilesystem:${AWS::Region}:${AWS::AccountId}:file-system/" +
            filesystem,
        ),
      ),
      Condition: {
        StringEquals: {
          "elasticfilesystem:AccessPointArn": sub(
            "arn:${AWS::Partition}:elasticfilesystem:${AWS::Region}:${AWS::AccountId}:access-point/" +
              AccessPointId,
          ),
        },
      },
    });
    return {
      Name,
      EFSVolumeConfiguration: {
        FilesystemId: filesystem,
        TransitEncryption: "ENABLED",
        AuthorizationConfig: { IAM: "ENABLED", AccessPointId },
      },
    };
  });
  template.Resources[taskRole] = role("ecs-tasks.amazonaws.com", grants);
  return { TaskRoleArn: attr(taskRole, "Arn"), Volumes };
}

function addTask(
  template: Template,
  name: string,
  service: AwsComposeService,
  foundation: Record<string, string>,
  image: string,
  secret: string | undefined,
  revision: string,
) {
  const { Resources, Outputs } = template;
  const suffix = id(service.name);
  const task = taskKey(service.name);
  const execution = "Execution" + suffix;
  const logs = required(foundation, "LogGroup");
  const keys = [...new Set(service.secretKeys)].sort();
  if (!image) throw new Error(`Missing AWS runtime image for ${service.name}.`);
  if (keys.length && (!secret || keys.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))))
    throw new Error(`Invalid AWS secret binding for ${service.name}.`);
  // ECS uses the execution role for startup only. The application never gets
  // permissions to fetch secrets, pull registry images or inspect other logs.
  Resources[execution] = role("ecs-tasks.amazonaws.com", [
    allow(["ecr:GetAuthorizationToken"], "*"),
    allow(
      ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"],
      sub(
        "arn:${AWS::Partition}:ecr:${AWS::Region}:${AWS::AccountId}:repository/" + name + "-images",
      ),
    ),
    allow(
      ["logs:CreateLogStream", "logs:PutLogEvents"],
      sub(
        "arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:" +
          logs +
          ":log-stream:*/" +
          service.name +
          "/*",
      ),
    ),
    ...(keys.length ? [allow(["secretsmanager:GetSecretValue"], secret)] : []),
  ]);
  const files = mounts(template, service, foundation);
  const ports = new Set(service.ports);
  if (service.port && !service.path) ports.add(service.port);
  Resources[task] = {
    Type: "AWS::ECS::TaskDefinition",
    Properties: {
      Family: name + "-" + suffix,
      RequiresCompatibilities: ["FARGATE"],
      NetworkMode: "awsvpc",
      RuntimePlatform: { CpuArchitecture: "X86_64", OperatingSystemFamily: "LINUX" },
      Cpu: String(service.cpu),
      Memory: String(service.memory),
      ExecutionRoleArn: attr(execution, "Arn"),
      ...files,
      ContainerDefinitions: [
        {
          Name: "app",
          Image: image,
          Essential: true,
          DockerLabels: { "openship.revision": service.revision ?? revision },
          ...(service.command && { Command: service.command }),
          ...(service.entrypoint && { EntryPoint: service.entrypoint }),
          ...(service.stopTimeout && { StopTimeout: service.stopTimeout }),
          ...(service.healthCheck && {
            HealthCheck: {
              Command: service.healthCheck,
              Interval: service.healthInterval,
              Timeout: service.healthTimeout,
              Retries: service.healthRetries,
              StartPeriod: service.healthStartPeriod,
            },
          }),
          ...(ports.size && {
            PortMappings: Array.from(ports, (ContainerPort) => ({
              ContainerPort,
              Protocol: "tcp",
            })),
          }),
          ...(keys.length && {
            Secrets: keys.map((Name) => ({
              Name,
              ValueFrom: secret + ":" + Name + "::" + (service.secretVersion ?? ""),
            })),
          }),
          ...(service.volumes.length && {
            MountPoints: service.volumes.map((volume) => ({
              ContainerPath: volume.path,
              SourceVolume: volumeKey(volume.name),
              ReadOnly: volume.readOnly,
            })),
          }),
          LogConfiguration: {
            LogDriver: "awslogs",
            Options: {
              "awslogs-group": logs,
              "awslogs-region": ref("AWS::Region"),
              "awslogs-stream-prefix": (service.revision ?? revision) + "/" + service.name,
            },
          },
        },
      ],
    },
  };
  Outputs[task] = output(ref(task));
  return [attr(execution, "Arn"), ...(files.TaskRoleArn ? [files.TaskRoleArn] : [])];
}

function routePriorities(services: AwsComposeRoute[], blockDefault: boolean) {
  // CloudFront forwards Host. Match dedicated domains before shared prefixes and /.
  const routes = services
    .slice()
    .sort(
      (a, b) =>
        Number(!!b.hostnames) - Number(!!a.hostnames) ||
        b.path.length - a.path.length ||
        a.path.localeCompare(b.path) || a.name.localeCompare(b.name),
    );
  const priorities = new Map<string, number>();
  let next = blockDefault ? 2 : 1;
  for (const service of routes) {
    priorities.set(service.name, next);
    next += service.hostnames?.length ?? 1;
  }
  if (next > 101) throw new Error("The default address rule and service routes exceed 100 load balancer rules.");
  return priorities;
}

/** Attach the same rules to a new template or patch a deployed one. Runtime settings,
 * schedules, service discovery and private dependencies stay exactly as published. */
export function setServiceRoutes(
  template: Template,
  foundation: Record<string, string>,
  routes: AwsComposeRoute[],
  disableDefault = template.Outputs.DefaultAddressDisabled?.Value === "true",
) {
  rejectDynamicReferences(routes);
  const { Resources, Outputs } = template;
  const blockDefault = !!routes.length && disableDefault;
  const priorities = routePriorities(routes, blockDefault);
  const byName = new Map(routes.map((r) => [r.name, r]));
  for (const key of Object.keys(Resources))
    if (/^(Target[0-9a-f]{16}|Route[0-9]+|AllowPort[0-9]+)$/.test(key)) delete Resources[key];
  // CloudFront forwards the viewer Host and has caching disabled. Reject direct
  // requests before any shared path, keeping the distribution as the DNS target.
  if (blockDefault) {
    Outputs.DefaultAddressDisabled = output("true");
    Resources.Route1 = {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: required(foundation, "ListenerArn"),
        Priority: 1,
        Conditions: [{ Field: "host-header", Values: ["*.cloudfront.net"] }],
        Actions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "403" } }],
      },
    };
  } else delete Outputs.DefaultAddressDisabled;
  for (const [key, node] of Object.entries(Outputs)) {
    if (!/^Node[0-9a-f]{16}$/.test(key)) continue;
    const info = JSON.parse(String(node.Value));
    if (info.target !== "fargate") continue;
    const name = String(info.name);
    const service = Resources[serviceKey(name)];
    if (key !== "Node" + id(name) || service?.Type !== "AWS::ECS::Service")
      throw new Error("The active service does not match its AWS stack.");
    const route = byName.get(name);
    const dependencies = [service.DependsOn ?? []]
      .flat()
      .filter((d) => !/^(Route|AllowPort)[0-9]+$/.test(d));
    if (route) {
      byName.delete(name);
      const task = Resources[taskKey(name)];
      const containers = task?.Properties.ContainerDefinitions as
        | { Name: string; PortMappings?: { ContainerPort: number; Protocol?: string }[] }[]
        | undefined;
      const app = containers?.find((c) => c.Name === "app");
      if (!app || task?.Type !== "AWS::ECS::TaskDefinition")
        throw new Error("The deployed app container is missing.");
      const rule = addRoute(template, route, foundation, priorities.get(name)!);
      const mappings = (app.PortMappings ??= []);
      if (!mappings.some((p) => p.ContainerPort === route.port && (p.Protocol ?? "tcp") === "tcp"))
        mappings.push({ ContainerPort: route.port!, Protocol: "tcp" });
      dependencies.push(...rule.dependencies);
      Object.assign(service.Properties, rule.settings);
    } else if (info.path || (service.Properties.LoadBalancers as unknown[] | undefined)?.length) {
      service.Properties.LoadBalancers = [];
      delete service.Properties.HealthCheckGracePeriodSeconds;
    }
    if (dependencies.length) service.DependsOn = dependencies;
    else delete service.DependsOn;
    // Place route metadata consistently even when a previously private app
    // gains its first URL. CloudFormation compares the serialized output.
    delete info.path;
    delete info.hostnames;
    node.Value = JSON.stringify({ ...info, path: route?.path, hostnames: route?.hostnames });
  }
  if (byName.size) throw new Error("Choose a running service from the active AWS deployment.");
  return template;
}

function addRoute(
  { Resources }: Template,
  service: AwsComposeRoute,
  foundation: Record<string, string>,
  priority: number,
) {
  const { port, path } = service;
  if (!port || !path) throw new Error("A public AWS route requires a path and a container port.");
  const target = "Target" + id(service.name);
  const access = "AllowPort" + port;
  Resources[access] = {
    Type: "AWS::EC2::SecurityGroupIngress",
    Properties: {
      GroupId: required(foundation, "TaskSecurityGroup"),
      SourceSecurityGroupId: required(foundation, "AlbSecurityGroup"),
      IpProtocol: "tcp",
      FromPort: port,
      ToPort: port,
    },
  };
  Resources[target] = {
    Type: "AWS::ElasticLoadBalancingV2::TargetGroup",
    Properties: {
      VpcId: required(foundation, "VpcId"),
      Protocol: "HTTP",
      Port: port,
      TargetType: "ip",
      HealthCheckPath: service.healthPath ?? "/",
      // A route serving only API endpoints may intentionally return 404 at /.
      Matcher: { HttpCode: service.healthPath ? "200-399" : "200-499" },
      HealthCheckIntervalSeconds: 15,
      HealthyThresholdCount: 2,
      UnhealthyThresholdCount: 3,
      TargetGroupAttributes: [{ Key: "deregistration_delay.timeout_seconds", Value: "30" }],
    },
  };
  // Logical IDs belong to priority slots. Reordering routes updates conditions
  // and actions in place without two rules ever claiming the same priority.
  const prefix = path.replace(/\/$/, "");
  const rules = (service.hostnames ?? [undefined]).map((host, index) => {
    const slot = priority + index;
    const rule = "Route" + slot;
    Resources[rule] = {
      Type: "AWS::ElasticLoadBalancingV2::ListenerRule",
      Properties: {
        ListenerArn: required(foundation, "ListenerArn"),
        Priority: slot,
        Conditions: [
          ...(host ? [{ Field: "host-header", Values: [host.toLowerCase()] }] : []),
          { Field: "path-pattern", Values: prefix ? [prefix, prefix + "/*"] : ["/*"] },
        ],
        Actions: [{ Type: "forward", TargetGroupArn: ref(target) }],
      },
    };
    return rule;
  });
  return {
    dependencies: [...rules, access],
    settings: {
      HealthCheckGracePeriodSeconds: 60,
      LoadBalancers: [{ ContainerName: "app", ContainerPort: port, TargetGroupArn: ref(target) }],
    },
  };
}

function network(foundation: Record<string, string>) {
  return {
    AwsvpcConfiguration: {
      AssignPublicIp: "ENABLED",
      Subnets: [required(foundation, "SubnetA"), required(foundation, "SubnetB")],
      SecurityGroups: [required(foundation, "TaskSecurityGroup")],
    },
  };
}

function addSchedule(
  { Resources, Outputs }: Template,
  service: AwsComposeService,
  foundation: Record<string, string>,
  dependencies: string[],
  roles: object[],
) {
  if (!service.schedule) throw new Error(`Missing EventBridge schedule for ${service.name}.`);
  const schedule = scheduleKey(service.name);
  const scheduler = "Scheduler" + id(service.name);
  const cluster = required(foundation, "ClusterArn");
  const task = ref(taskKey(service.name));
  Resources[scheduler] = role("scheduler.amazonaws.com", [
    { ...allow(["ecs:RunTask"], task), Condition: { ArnEquals: { "ecs:cluster": cluster } } },
    {
      ...allow(["iam:PassRole"], roles),
      Condition: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } },
    },
  ]);
  Resources[schedule] = {
    Type: "AWS::Scheduler::Schedule",
    ...(dependencies.length && { DependsOn: dependencies }),
    Properties: {
      ScheduleExpression: service.schedule,
      ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" },
      State: "ENABLED",
      Target: {
        Arn: cluster,
        RoleArn: attr(scheduler, "Arn"),
        EcsParameters: {
          TaskDefinitionArn: task,
          LaunchType: "FARGATE",
          TaskCount: 1,
          NetworkConfiguration: network(foundation),
        },
        RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 },
      },
    },
  };
  Outputs[schedule] = output(ref(schedule));
  Outputs[scheduler] = output(attr(scheduler, "Arn"));
}

export function servicesTemplate(
  name: string,
  plan: AwsComposePlan,
  foundation: Record<string, string>,
  images: Record<string, string>,
  secrets: Record<string, string>,
  revision: string,
  stage: "jobs" | "services" = "services",
  disableDefault = false,
) {
  rejectDynamicReferences([name, plan, foundation, images, secrets, revision]);
  const template: Template = { Resources: {}, Outputs: { Revision: output(revision) } };
  const { Resources, Outputs } = template;
  const services = plan.services.filter((s) => s.target === "fargate");
  const names = new Set(services.map((s) => s.name));
  const routes: AwsComposeRoute[] = [];
  for (const service of plan.services) {
    const { name: serviceName, target, dependsOn } = service;
    Outputs["Node" + id(serviceName)] = output(
      JSON.stringify({
        name: serviceName,
        target,
        ...(stage === "jobs" && { path: service.path, hostnames: service.hostnames }),
        dependsOn,
        efs: service.volumes.length > 0,
        ...(target === "fargate" && {
          cpu: service.cpu,
          memory: service.memory,
          replicas: service.replicas,
        }),
      }),
    );
    if (["job", "schedule", "fargate"].includes(target))
      Outputs["Revision" + id(serviceName)] = output(service.revision ?? revision);
    if (
      stage === "jobs"
        ? service.target !== "job"
        : !["fargate", "schedule"].includes(service.target)
    )
      continue;
    const roles = addTask(
      template,
      name,
      service,
      foundation,
      images[service.name] ?? service.image ?? "",
      secrets[service.name],
      revision,
    );
    if (service.target === "job") continue;
    const dependencies = service.dependsOn.filter((dep) => names.has(dep)).map(serviceKey);
    if (service.target === "schedule") {
      addSchedule(template, service, foundation, dependencies, roles);
      continue;
    }
    const key = serviceKey(service.name);
    const discovery = "Discovery" + id(service.name);
    Resources[discovery] = {
      Type: "AWS::ServiceDiscovery::Service",
      Properties: {
        Name: service.name,
        DnsConfig: {
          NamespaceId: required(foundation, "NamespaceId"),
          DnsRecords: [{ Type: "A", TTL: 10 }],
          RoutingPolicy: "MULTIVALUE",
        },
        HealthCheckCustomConfig: { FailureThreshold: 1 },
      },
    };
    if (service.path)
      routes.push({
        name: service.name,
        path: service.path,
        port: service.port,
        hostnames: service.hostnames,
        healthPath: service.healthPath,
      });
    Resources[key] = {
      Type: "AWS::ECS::Service",
      ...(dependencies.length && { DependsOn: dependencies }),
      Properties: {
        Cluster: required(foundation, "ClusterArn"),
        LaunchType: "FARGATE",
        DesiredCount: service.replicas,
        TaskDefinition: ref(taskKey(service.name)),
        NetworkConfiguration: network(foundation),
        ServiceRegistries: [{ RegistryArn: attr(discovery, "Arn") }],
        DeploymentConfiguration: {
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
          MaximumPercent: 200,
          MinimumHealthyPercent: 100,
        },
        // Omitting this property leaves an existing ECS load balancer attached.
        LoadBalancers: [],
      },
    };
    Outputs[key] = output(ref(key));
    Outputs[replicasKey(service.name)] = output(String(service.replicas));
  }
  return stage === "services" ? setServiceRoutes(template, foundation, routes, disableDefault) : template;
}

// Pause/resume uses the deployed counts, even after local service edits.
export function composeWorkloads(outputs: Record<string, string>) {
  const services: { arn: string; replicas: number }[] = [];
  const schedules: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (/^Schedule[0-9a-f]{16}$/.test(key)) schedules.push(value);
    if (!/^Service[0-9a-f]{16}$/.test(key)) continue;
    const replicas = Number(required(outputs, "Replicas" + key.slice("Service".length)));
    if (!Number.isSafeInteger(replicas) || replicas < 0)
      throw new Error("Invalid AWS deployment replica count.");
    services.push({ arn: value, replicas });
  }
  return { services, schedules };
}
