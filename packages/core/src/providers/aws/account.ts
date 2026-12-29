import type { HostingKind } from "../accounts";

export const AWS_ACCOUNT = {
  shortName: "AWS",
  label: "Amazon Web Services",
  credential: "aws-compute",
  backup: "Amazon S3",
  hosting: {
    static: "S3 + CloudFront",
    node: "AWS Lambda",
    compose: "ECS Fargate",
  } satisfies Record<HostingKind | "compose", string>,
} as const;

export const AWS_COMPUTE = {
  ...AWS_ACCOUNT,
  kind: "vm",
  regionField: "defaultRegion",
  inventoryScope: "region",
  resourceConsoleUrl: (id: string, region: string) =>
    id.startsWith("arn:aws:cloudformation:")
      ? `https://console.aws.amazon.com/cloudformation/home?region=${encodeURIComponent(region)}#/stacks/events?stackId=${encodeURIComponent(id)}`
      : undefined,
  region: "us-east-1",
  size: "t3.small",
} as const;

export const AWS_ADMINISTRATOR_POLICY_ARN = "arn:aws:iam::aws:policy/AdministratorAccess";
/** Commercial AWS regions share this IAM role ARN format. */
export const AWS_IAM_ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@/-]{1,512}$/;
/** Version-qualified connector. Capture region and account for deployment checks. */
export const AWS_LAMBDA_CONNECTOR_ARN = /^arn:aws:lambda:([a-z0-9-]+):(\d{12}):network-connector:[a-zA-Z0-9_-]+:[1-9]\d*$/;
