import { createHash } from "node:crypto";
import { attr, output, ref, required } from "./infra-shared";
export {
  foundationTemplate,
  assertFoundationUpdate,
  composeAvailabilityZones,
} from "./infra-foundation";
export { servicesTemplate, composeWorkloads } from "./infra-services";
export {
  credentialKey,
  endpointKey,
  replicasKey,
  scheduleKey,
  serviceKey,
  taskKey,
} from "./infra-shared";

export function siteTemplate(name: string, foundation: Record<string, string>) {
  const template = {
    Resources: {
      Origin: {
        Type: "AWS::CloudFront::VpcOrigin",
        Properties: {
          VpcOriginEndpointConfig: {
            Arn: required(foundation, "AlbArn"),
            Name: name,
            HTTPPort: 80,
            OriginProtocolPolicy: "http-only",
          },
        },
      },
      Distribution: {
        Type: "AWS::CloudFront::Distribution",
        Properties: {
          DistributionConfig: {
            Enabled: true,
            IPV6Enabled: true,
            PriceClass: "PriceClass_100",
            Origins: [
              {
                Id: "compose",
                DomainName: required(foundation, "AlbDnsName"),
                VpcOriginConfig: { VpcOriginId: attr("Origin", "Id") },
              },
            ],
            DefaultCacheBehavior: {
              TargetOriginId: "compose",
              ViewerProtocolPolicy: "redirect-to-https",
              Compress: true,
              AllowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
              CachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", // CachingDisabled
              OriginRequestPolicyId: "216adef6-5c7f-47e4-b989-5492eafa07d3", // AllViewer, including Host
            },
            CustomErrorResponses: [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504].map(
              (ErrorCode) => ({ ErrorCode, ErrorCachingMinTTL: 0 }),
            ),
          },
        },
      },
    },
    Outputs: {
      Domain: output(attr("Distribution", "DomainName")),
      DistributionId: output(ref("Distribution")),
    },
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(template)).digest("hex");
  return { ...template, Outputs: { ...template.Outputs, DeliveryConfig: { Value: fingerprint } } };
}
