import { AWS_REGIONS } from "./regions";

/** Public resource catalogue shared by the picker, contracts and AWS adapter. */
export const awsImportKinds = {
  cloudfront: "CloudFront sites",
  lambda: "Lambda functions",
  "lambda-web": "Lambda Web Functions",
  ecs: "ECS applications",
  s3: "S3 websites",
  ec2: "EC2 instances",
  rds: "RDS databases",
  elasticache: "ElastiCache",
  efs: "EFS file systems",
  alb: "Load balancers",
  apigateway: "API Gateway REST APIs",
  apigatewayv2: "API Gateway HTTP and WebSocket APIs",
  schedule: "EventBridge schedules",
  rule: "EventBridge rules",
  sqs: "SQS queues",
  sns: "SNS topics",
  dynamodb: "DynamoDB tables",
  route53: "Route 53 hosted zones",
  acm: "ACM certificates",
  eks: "EKS clusters",
  apprunner: "App Runner services",
  beanstalk: "Elastic Beanstalk environments",
  amplify: "Amplify apps",
} as const;
export type AwsImportKind = keyof typeof awsImportKinds;
// Only application deployments can anchor a project. Hosts, clusters, routes,
// certificates, data stores and other infrastructure are inventory references.
// ECS always requires a selection of actual services, never an empty cluster.
export const awsProjectKinds = {
  cloudfront: "site",
  s3: "assets",
  amplify: "site",
  apprunner: "app",
  beanstalk: "app",
  lambda: "function",
  "lambda-web": "function",
  ecs: "services",
} as const satisfies Partial<Record<AwsImportKind, string>>;

export const awsGlobalImports = new Set<string>(["cloudfront", "route53"]);

// Regional endpoint lists are shared by manual selection, discovery and
// server validation. Do not attempt a DNS lookup on an unsupported endpoint.
// https://docs.aws.amazon.com/general/latest/gr/apprunner.html
// https://docs.aws.amazon.com/general/latest/gr/amplify.html
const regional = (ids: string) => AWS_REGIONS.filter((r) => ids.split(" ").includes(r.id));
const regions: Partial<Record<AwsImportKind, typeof AWS_REGIONS>> = {
  "lambda-web": AWS_REGIONS.filter((r) => r.webFunctions),
  apprunner: regional(
    "us-east-2 us-east-1 us-west-2 ap-south-1 ap-southeast-1 ap-southeast-2 ap-northeast-1 eu-central-1 eu-west-1 eu-west-2 eu-west-3",
  ),
  amplify: regional(
    "us-east-2 us-east-1 us-west-1 us-west-2 ap-east-1 ap-south-1 ap-northeast-3 ap-northeast-2 ap-southeast-1 ap-southeast-2 ap-northeast-1 ca-central-1 eu-central-1 eu-west-1 eu-west-2 eu-south-1 eu-west-3 eu-north-1 me-south-1 sa-east-1",
  ),
};

export function awsImportRegions(kind: AwsImportKind) {
  return awsGlobalImports.has(kind) ? [] : (regions[kind] ?? AWS_REGIONS);
}
