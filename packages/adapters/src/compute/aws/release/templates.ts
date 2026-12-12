import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { PAGE_CACHE_MAX_SECONDS, pageViewerCode } from "./page-cache";

const ref = (name: string) => ({ Ref: name });
const attribute = (name: string, key: string) => ({ "Fn::GetAtt": [name, key] });
const sub = (value: string) => ({ "Fn::Sub": value });
const output = (value: unknown) => ({ Value: value });
const allow = (Action: string[], Resource: unknown) => ({ Effect: "Allow", Action, Resource });
const trust = (Service: string) => ({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service }, Action: "sts:AssumeRole" }],
});

export function storageTemplate(node: boolean, functionName: string, assetDistribution?: string) {
  return {
    Resources: {
      BuildLogs: { Type: "AWS::Logs::LogGroup", Properties: { RetentionInDays: 7 } },
      Store: {
        Type: "AWS::S3::Bucket",
        Properties: {
          OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
          VersioningConfiguration: { Status: "Enabled" },
          LifecycleConfiguration: {
            Rules: ["source/", "staging/"].map((Prefix) => ({
              Id: Prefix.slice(0, -1),
              Prefix,
              Status: "Enabled",
              ExpirationInDays: 2,
              NoncurrentVersionExpiration: { NoncurrentDays: 1 },
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
            })),
          },
        },
      },
      ...(node && {
        ExecutionRole: {
          Type: "AWS::IAM::Role",
          Properties: {
            AssumeRolePolicyDocument: trust("lambda.amazonaws.com"),
            ManagedPolicyArns: ["arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"],
          },
        },
        PackagePolicy: {
          Type: "AWS::S3::BucketPolicy",
          Properties: {
            Bucket: ref("Store"),
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                {
                  ...allow(
                    ["s3:GetObject", "s3:GetObjectVersion"],
                    sub("${Store.Arn}/published/*"),
                  ),
                  Principal: { Service: "lambda.amazonaws.com" },
                  Condition: {
                    StringEquals: { "aws:SourceAccount": ref("AWS::AccountId") },
                    ArnLike: {
                      "aws:SourceArn": sub(
                        "arn:aws:lambda:${AWS::Region}:${AWS::AccountId}:web-function/" +
                          functionName +
                          "/revision/*",
                      ),
                    },
                  },
                },
                ...(assetDistribution
                  ? [
                      {
                        ...allow(["s3:GetObject"], sub("${Store.Arn}/cdn/*")),
                        Principal: { Service: "cloudfront.amazonaws.com" },
                        Condition: {
                          StringEquals: {
                            "AWS:SourceArn": sub(
                              "arn:aws:cloudfront::${AWS::AccountId}:distribution/" +
                                assetDistribution,
                            ),
                          },
                        },
                      },
                    ]
                  : []),
              ],
            },
          },
        },
      }),
    },
    Outputs: {
      LogGroup: output(ref("BuildLogs")),
      ...(assetDistribution && { AssetDistribution: output(assetDistribution) }),
      Bucket: output(ref("Store")),
      ...(node && { Role: output(attribute("ExecutionRole", "Arn")) }),
    },
  };
}

const originAccess = {
  Type: "AWS::CloudFront::OriginAccessControl",
  Properties: {
    OriginAccessControlConfig: {
      Name: ref("AWS::StackName"),
      OriginAccessControlOriginType: "s3",
      SigningBehavior: "always",
      SigningProtocol: "sigv4",
    },
  },
};

const assetOrigin = (bucket: string, region: string) => ({
  Id: "site",
  DomainName: bucket + ".s3." + region + ".amazonaws.com",
  OriginAccessControlId: ref("Access"),
  S3OriginConfig: { OriginAccessIdentity: "" },
});
const cachingOptimized = "658327ea-f89d-4fab-a63d-7e88639e58f6";
const viewerFunction = (code: string, name: unknown = ref("AWS::StackName"), storeArn?: string) => ({
  Type: "AWS::CloudFront::Function",
  Properties: {
    Name: name,
    AutoPublish: true,
    FunctionConfig: {
      Comment: "OpenShip application routing", Runtime: "cloudfront-js-2.0",
      ...(storeArn && { KeyValueStoreAssociations: [{ KeyValueStoreARN: storeArn }] }),
    },
    FunctionCode: code,
  },
});
// This runs before the cache lookup. The generated address remains the DNS
// target for aliases, but visitors must send a custom domain as the Host.
const defaultHostCheck = "if (/\\.cloudfront\\.net\\.?(:[0-9]+)?$/i.test(event.request.headers.host.value)) return { statusCode: 403 };";
type Behavior = { FunctionAssociations?: unknown[] };
export type ViewerTemplate = {
  Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
  Outputs: Record<string, { Value: unknown }>;
};

/** Reuse the site's existing viewer handler. An independent assets behavior
 * bypasses the app handler, so protect that behavior without rewriting its URI. */
export function setSiteDefaultAccess(template: ViewerTemplate, enabled: boolean) {
  const { Resources, Outputs } = template;
  const viewer = Resources.PageRequests ?? Resources.ReleasePaths;
  const config = Resources.Distribution?.Properties.DistributionConfig as
    { DefaultCacheBehavior?: Behavior; CacheBehaviors?: Behavior[] } | undefined;
  const code = viewer?.Properties.FunctionCode;
  const handler = "function handler(event) {";
  const association = (name: string) => ({
    EventType: "viewer-request", FunctionARN: attribute(name, "FunctionMetadata.FunctionARN"),
  });
  if (!config || viewer?.Type !== "AWS::CloudFront::Function" || typeof code !== "string" || !code.includes(handler)
    || !config.DefaultCacheBehavior?.FunctionAssociations?.some(item =>
      isDeepStrictEqual(item, association(Resources.PageRequests ? "PageRequests" : "ReleasePaths"))))
    throw new Error("Update this project's deployment before changing access to its default address.");
  const unguarded = code.replace(defaultHostCheck, "");
  viewer.Properties.FunctionCode = enabled ? unguarded : unguarded.replace(handler, handler + defaultHostCheck);
  const behaviors = config.CacheBehaviors ?? [];
  for (const behavior of behaviors) {
    if (behavior.FunctionAssociations?.some(item => !isDeepStrictEqual(item, association("AssetAccess"))))
      throw new Error("A custom asset handler is already configured on this distribution.");
    if (enabled) delete behavior.FunctionAssociations;
    else behavior.FunctionAssociations = [association("AssetAccess")];
  }
  if (enabled) {
    delete Resources.AssetAccess;
    delete Outputs.DefaultAddressDisabled;
  } else {
    if (behaviors.length) Resources.AssetAccess = viewerFunction(
      handler + defaultHostCheck + "return event.request; }", sub("${AWS::StackName}-assets"),
    );
    Outputs.DefaultAddressDisabled = output("true");
  }
}

const viewerAssociation = {
  EventType: "viewer-request",
  FunctionARN: attribute("ReleasePaths", "FunctionMetadata.FunctionARN"),
};

// Build tools use content hashes or Next build IDs in these public asset paths.
// Both promotion and the viewer function use the same matcher across deployments.
export const immutableSiteAsset =
  /^(?:\/_next\/static\/|\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.|\/static\/(?:js|css|media)\/[^/]+\.[a-f0-9]{8,}\.)/;

export function staticTemplate(
  bucket: string,
  region: string,
  storeArn: string,
) {
  const template = {
    Resources: {
      Access: originAccess,
      ReleasePaths: viewerFunction(`import cf from 'cloudfront';
var store = cf.kvs();
async function handler(event) {
  var r = event.request;
  var target = await store.get('static', {format: 'json'});
  if (target.sharedAssets && ${immutableSiteAsset.toString()}.test(r.uri)) {
    r.uri = '/published/shared-assets' + r.uri;
    return r;
  }
  var accept = r.headers.accept;
  if (target.spa && accept && accept.value.indexOf('text/html') !== -1 && !r.uri.split('/').pop().includes('.')) {
    r.uri = '/index.html';
  }
  r.uri = '/published/' + target.release + r.uri + (r.uri.endsWith('/') ? 'index.html' : '');
  return r;
}`, ref("AWS::StackName"), storeArn),
      Distribution: {
        Type: "AWS::CloudFront::Distribution",
        Properties: {
          DistributionConfig: {
            Enabled: true,
            IPV6Enabled: true,
            DefaultRootObject: "index.html",
            PriceClass: "PriceClass_100",
            Origins: [assetOrigin(bucket, region)],
            DefaultCacheBehavior: {
              TargetOriginId: "site",
              ViewerProtocolPolicy: "redirect-to-https",
              Compress: true,
              FunctionAssociations: [viewerAssociation],
              CachePolicyId: cachingOptimized,
            },
          },
        },
      },
      SitePolicy: {
        Type: "AWS::S3::BucketPolicy",
        Properties: {
          Bucket: bucket,
          PolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                ...allow(["s3:GetObject"], "arn:aws:s3:::" + bucket + "/published/*"),
                Principal: { Service: "cloudfront.amazonaws.com" },
                Condition: {
                  StringEquals: {
                    "AWS:SourceArn": sub(
                      "arn:aws:cloudfront::${AWS::AccountId}:distribution/${Distribution}",
                    ),
                  },
                },
              },
            ],
          },
        },
      },
    },
    Outputs: { Domain: output(attribute("Distribution", "DomainName")), DistributionId: output(ref("Distribution")), StaticReleaseStoreArn: output(storeArn) },
  };
  return withDeliveryFingerprint(template);
}

export function pageCacheStoreTemplate() {
  return {
    Resources: { Store: { Type: "AWS::CloudFront::KeyValueStore", Properties: { Name: ref("AWS::StackName") } } },
    Outputs: { StoreArn: output(attribute("Store", "Arn")) },
  };
}

// The same project distribution serves HTTPS for SSR, API routes and public assets.
// Only the reserved Next browser-asset namespace can reach S3.
export function httpTemplate(
  bucket: string,
  region: string,
  origin: string,
  assetMount?: string,
  storeArn?: string,
  retiredEndpoint?: string,
) {
  const assetBehavior = {
    TargetOriginId: "site",
    ViewerProtocolPolicy: "redirect-to-https",
    Compress: true,
    CachePolicyId: cachingOptimized,
  };
  const template = {
    Resources: {
      ...(assetMount && { Access: originAccess }),
      ...(storeArn && {
        PageCache: {
          Type: "AWS::CloudFront::CachePolicy",
          Properties: {
            CachePolicyConfig: {
              Name: ref("AWS::StackName"),
              MinTTL: 0,
              DefaultTTL: 0,
              MaxTTL: PAGE_CACHE_MAX_SECONDS,
              ParametersInCacheKeyAndForwardedToOrigin: {
                HeadersConfig: { HeaderBehavior: "whitelist", Headers: ["x-openship-page-key"] },
                CookiesConfig: { CookieBehavior: "none" },
                QueryStringsConfig: { QueryStringBehavior: "none" },
                EnableAcceptEncodingGzip: true,
                EnableAcceptEncodingBrotli: true,
              },
            },
          },
        },
      }),
      ...(storeArn
        ? {
            PageRequests: viewerFunction(
              pageViewerCode(),
              sub("${AWS::StackName}-pages"),
              storeArn,
            ),
          }
        : {
            ReleasePaths: viewerFunction(
              "function handler(event) { var r = event.request;" +
                "r.headers['x-forwarded-host'] = {value:r.headers.host.value}; return r; }",
            ),
          }),
      Distribution: {
        Type: "AWS::CloudFront::Distribution",
        Properties: {
          DistributionConfig: {
            Enabled: true,
            IPV6Enabled: true,
            PriceClass: "PriceClass_100",
            Origins: [
              {
                Id: "app",
                DomainName: origin,
                CustomOriginConfig: {
                  OriginProtocolPolicy: "https-only",
                  OriginSSLProtocols: ["TLSv1.2"],
                },
              },
              ...(assetMount ? [{ ...assetOrigin(bucket, region), OriginPath: "/cdn" }] : []),
            ],
            CustomErrorResponses: [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504].map(
              (ErrorCode) => ({ ErrorCode, ErrorCachingMinTTL: 0 }),
            ),
            ...(assetMount && {
              CacheBehaviors: [{ ...assetBehavior, PathPattern: assetMount + "/*" }],
            }),
            DefaultCacheBehavior: {
              TargetOriginId: "app",
              ViewerProtocolPolicy: "redirect-to-https",
              Compress: true,
              AllowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
              CachePolicyId: storeArn
                ? ref("PageCache")
                : "4135ea2d-6df8-44a3-9df3-4b5a84be39ad", // CachingDisabled
              OriginRequestPolicyId: "b689b0a8-53d0-40ab-baf2-68738e2966ac", // AllViewerExceptHostHeader
              FunctionAssociations: [
                storeArn
                  ? {
                      ...viewerAssociation,
                      FunctionARN: attribute("PageRequests", "FunctionMetadata.FunctionARN"),
                    }
                  : viewerAssociation,
              ],
            },
          },
        },
      },
    },
    Outputs: {
      Domain: output(attribute("Distribution", "DomainName")),
      DistributionId: output(ref("Distribution")),
      ...(storeArn && { PageCacheStoreArn: output(storeArn) }),
      ...(retiredEndpoint && { RetiredEndpoint: output(retiredEndpoint) }),
    },
  };
  return withDeliveryFingerprint(template);
}

function withDeliveryFingerprint<T extends { Outputs: object }>(template: T) {
  // Aliases and certificates are owned by domain management and reconciled on structural changes.
  const fingerprint = createHash("sha256").update(JSON.stringify(template)).digest("hex");
  return { ...template, Outputs: { ...template.Outputs, DeliveryConfig: { Value: fingerprint } } };
}
