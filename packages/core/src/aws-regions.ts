/** Commercial partition used by OpenShip's AWS adapters. Availability is regional;
 * opt-in and permissions still depend on the connected account.
 * https://docs.aws.amazon.com/global-infrastructure/latest/regions/aws-regions.html
 * https://docs.aws.amazon.com/general/latest/gr/codebuild.html
 * https://docs.aws.amazon.com/general/latest/gr/ses.html#ses_smtp
 * https://aws.amazon.com/about-aws/whats-new/2026/10/aws-lambda-web-functions/
 */
export interface ProviderRegion {
  id: string;
  label: string;
}

export interface AwsRegion extends ProviderRegion {
  codebuild?: boolean;
  webFunctions?: boolean;
  smtp?: boolean;
}

export const AWS_REGIONS: readonly AwsRegion[] = [
  { id: "us-east-1", label: "US East (N. Virginia)", codebuild: true, webFunctions: true, smtp: true },
  { id: "us-east-2", label: "US East (Ohio)", codebuild: true, webFunctions: true, smtp: true },
  { id: "us-west-1", label: "US West (N. California)", codebuild: true, smtp: true },
  { id: "us-west-2", label: "US West (Oregon)", codebuild: true, webFunctions: true, smtp: true },
  { id: "af-south-1", label: "Africa (Cape Town)", codebuild: true },
  { id: "ap-east-1", label: "Asia Pacific (Hong Kong)", codebuild: true },
  { id: "ap-south-2", label: "Asia Pacific (Hyderabad)", codebuild: true },
  { id: "ap-southeast-3", label: "Asia Pacific (Jakarta)", codebuild: true },
  { id: "ap-southeast-5", label: "Asia Pacific (Malaysia)", codebuild: true },
  { id: "ap-southeast-4", label: "Asia Pacific (Melbourne)", codebuild: true },
  { id: "ap-south-1", label: "Asia Pacific (Mumbai)", codebuild: true, smtp: true },
  { id: "ap-southeast-6", label: "Asia Pacific (New Zealand)", codebuild: true },
  { id: "ap-northeast-3", label: "Asia Pacific (Osaka)", codebuild: true, smtp: true },
  { id: "ap-northeast-2", label: "Asia Pacific (Seoul)", codebuild: true, smtp: true },
  { id: "ap-southeast-1", label: "Asia Pacific (Singapore)", codebuild: true, smtp: true },
  { id: "ap-southeast-2", label: "Asia Pacific (Sydney)", codebuild: true, smtp: true },
  { id: "ap-east-2", label: "Asia Pacific (Taipei)" },
  { id: "ap-southeast-7", label: "Asia Pacific (Thailand)", codebuild: true },
  { id: "ap-northeast-1", label: "Asia Pacific (Tokyo)", codebuild: true, webFunctions: true, smtp: true },
  { id: "ca-central-1", label: "Canada (Central)", codebuild: true, smtp: true },
  { id: "ca-west-1", label: "Canada West (Calgary)" },
  { id: "eu-central-1", label: "Europe (Frankfurt)", codebuild: true, smtp: true },
  { id: "eu-west-1", label: "Europe (Ireland)", codebuild: true, webFunctions: true, smtp: true },
  { id: "eu-west-2", label: "Europe (London)", codebuild: true, smtp: true },
  { id: "eu-south-1", label: "Europe (Milan)", codebuild: true },
  { id: "eu-west-3", label: "Europe (Paris)", codebuild: true, smtp: true },
  { id: "eu-south-2", label: "Europe (Spain)", codebuild: true },
  { id: "eu-north-1", label: "Europe (Stockholm)", codebuild: true, smtp: true },
  { id: "eu-central-2", label: "Europe (Zurich)", codebuild: true },
  { id: "il-central-1", label: "Israel (Tel Aviv)", codebuild: true },
  { id: "mx-central-1", label: "Mexico (Central)" },
  { id: "me-south-1", label: "Middle East (Bahrain)", codebuild: true },
  { id: "me-central-1", label: "Middle East (UAE)", codebuild: true },
  { id: "sa-east-1", label: "South America (São Paulo)", codebuild: true, smtp: true },
];

export const AWS_SMTP_REGIONS = AWS_REGIONS.filter(region => region.smtp);
