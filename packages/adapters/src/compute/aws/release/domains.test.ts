import { runInNewContext } from "node:vm";
import { httpTemplate, setSiteDefaultAccess, staticTemplate, type ViewerTemplate } from "./templates";
import { afterEach, expect, it, vi } from "vitest";
import { CloudFrontClient, type ViewerCertificate } from "@aws-sdk/client-cloudfront";
import { CloudFormationClient } from "@aws-sdk/client-cloudformation";
import { ACMClient, ResourceNotFoundException } from "@aws-sdk/client-acm";
import { cloudFrontDomains, siteViewerSettings } from "./domains";
import { findSiteCertificate } from "./certificates";

const options = {
  roleArn: "arn:aws:iam::123456789012:role/openship",
  region: "eu-west-1",
  externalId: "tenant",
};
const host = "assigned.cloudfront.net";
const arn = "arn:aws:acm:us-east-1:123456789012:certificate/8521312f-0000-0000-0000-493fcf0a1145";
const cert = {
  ACMCertificateArn: arn,
  SSLSupportMethod: "sni-only" as const,
  MinimumProtocolVersion: "TLSv1.2_2021" as const,
};
afterEach(() => vi.restoreAllMocks());

function fixture(viewer: ViewerCertificate = cert, aliases = ["old.example.org"]) {
  vi.spyOn(CloudFormationClient.prototype, "send")
    .mockImplementationOnce(async () => ({
      Stacks: [
        {
          StackId: "stack",
          Tags: [{ Key: "openship:project", Value: "proj" }],
          Outputs: [{ OutputKey: "Domain", OutputValue: host }],
        },
      ],
    }))
    .mockImplementationOnce(async () => ({
      StackResourceDetail: {
        ResourceType: "AWS::CloudFront::Distribution",
        PhysicalResourceId: "E1",
      },
    }));
  const config = {
    Aliases: { Items: aliases, Quantity: aliases.length },
    ViewerCertificate: viewer,
    Origins: { Quantity: 1 },
    Enabled: true,
  };
  const edge = vi
    .spyOn(CloudFrontClient.prototype, "send")
    .mockImplementationOnce(async () => ({
      Distribution: { DomainName: host, Status: "Deployed", DistributionConfig: config },
      ETag: "one",
    }))
    .mockImplementationOnce(async () => ({ ETag: "two" }));
  return { edge, config };
}

it("attaches to the owning distribution using the observed revision and carries all existing aliases", async () => {
  const { edge, config } = fixture();
  const result = await cloudFrontDomains(options, "proj", host, {
    hostnames: ["new.example.org"],
    revision: "one",
    certificateRef: arn,
  });
  expect(result).toMatchObject({
    aliases: ["old.example.org", "new.example.org"],
    pending: true,
    revision: "two",
  });
  expect(edge.mock.calls[1][0].input).toEqual({
    Id: "E1",
    IfMatch: "one",
    DistributionConfig: { ...config, Aliases: { Items: result.aliases, Quantity: 2 } },
  });
  expect(siteViewerSettings(result.aliases, cert)).toEqual({
    Aliases: result.aliases,
    ViewerCertificate: {
      AcmCertificateArn: arn,
      SslSupportMethod: "sni-only",
      MinimumProtocolVersion: "TLSv1.2_2021",
    },
  });
});
it("uses SNI when adding the first custom certificate", async () => {
  const { edge } = fixture({ CloudFrontDefaultCertificate: true, SSLSupportMethod: "vip" }, []);
  await cloudFrontDomains(options, "proj", host, {
    hostnames: ["first.example.org"], revision: "one", certificateRef: arn,
  });
  expect(edge.mock.calls[1][0].input).toMatchObject({
    DistributionConfig: { ViewerCertificate: cert },
  });
});

it.each(["stale", "foreign-certificate", "other-project", "other-site"])(
  "rejects %s before changing the provider",
  async (kind) => {
    const { edge } = fixture();
    await expect(
      cloudFrontDomains(
        options,
        kind === "other-project" ? "another" : "proj",
        kind === "other-site" ? "unrelated.cloudfront.net" : host,
        {
          hostnames: ["new.example.org"],
          revision: kind === "stale" ? "zero" : "one",
          certificateRef:
            kind === "foreign-certificate" ? arn.replace("123456789012", "123456789099") : arn,
        },
      ),
    ).rejects.toThrow();
    expect(edge.mock.calls.length).toBeLessThanOrEqual(1);
  },
);
it("selects an issued certificate covering every alias and enforces a single wildcard label", async () => {
  const acm = new ACMClient({ region: "us-east-1" });
  const send = vi.spyOn(acm, "send").mockImplementation(async () => ({
    CertificateSummaryList: [
      { CertificateArn: "partial", SubjectAlternativeNameSummaries: ["example.com"] },
      { CertificateArn: arn, SubjectAlternativeNameSummaries: ["*.example.org", "example.com"] },
    ],
  }));
  await expect(
    findSiteCertificate(
      acm,
      ["example.com", "app.example.org"],
      undefined,
      new AbortController().signal,
    ),
  ).resolves.toBe(arn);
  await expect(
    findSiteCertificate(acm, ["deep.app.example.org"], undefined, new AbortController().signal),
  ).rejects.toThrow("validate");
  expect(send.mock.calls[0][0].input).toMatchObject({ CertificateStatuses: ["ISSUED"] });
  acm.destroy();
});

it("does not request a new certificate if the release became inactive during certificate lookup", async () => {
  const { edge } = fixture({ CloudFrontDefaultCertificate: true }, []);
  const send = vi.spyOn(ACMClient.prototype, "send")
    .mockImplementationOnce(async () => ({ CertificateSummaryList: [] }));
  const write = vi.fn();
  await expect(cloudFrontDomains(options, "proj", host, {
    hostnames: ["app.example.org"], revision: "one",
    validation: { signal: AbortSignal.timeout(15000), write },
    withMutation: async () => { throw new Error("inactive release"); },
  })).rejects.toThrow("inactive release");
  expect(send).toHaveBeenCalledTimes(1);
  expect(edge).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

it("requests DNS validation, then attaches the issued certificate to the existing distribution", async () => {
  const { edge } = fixture({ CloudFrontDefaultCertificate: true }, []);
  const hostname = "app.example.org";
  const write = vi.fn();
  const send = vi.spyOn(ACMClient.prototype, "send")
    .mockImplementationOnce(async () => ({ CertificateSummaryList: [] }))
    .mockImplementationOnce(async () => ({ CertificateArn: arn }))
    .mockImplementationOnce(async () => ({ Certificate: { Status: "PENDING_VALIDATION", DomainValidationOptions: [{
      DomainName: hostname, ResourceRecord: { Type: "CNAME", Name: "_abc.app.example.org.", Value: "_xyz.acm-validations.aws." },
    }] } }))
    .mockImplementationOnce(async () => ({ Certificate: { Status: "ISSUED" } }));
  const admitted = vi.fn();
  await cloudFrontDomains(options, "proj", host, {
    hostnames: [hostname], revision: "one", validation: { signal: AbortSignal.timeout(15000), write },
    withMutation: action => { admitted(); return action(); },
  });
  expect(admitted).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0].input).toMatchObject({ DomainName: hostname, ValidationMethod: "DNS" });
  expect(write).toHaveBeenCalledExactlyOnceWith(hostname, "_abc.app.example.org", "_xyz.acm-validations.aws");
  expect(edge.mock.calls[1][0].input).toMatchObject({ IfMatch: "one", DistributionConfig: { ViewerCertificate: { ACMCertificateArn: arn } } });
}, 15000);

it("validates selected zones separately and attaches them with one certificate and one conditional distribution update", async () => {
  const { edge } = fixture(cert, ["old.example.org"]);
  const hostnames = ["shop.example.net", "example.com"];
  const aliases = ["old.example.org", ...hostnames];
  const write = vi.fn();
  const acm = vi.spyOn(ACMClient.prototype, "send")
    .mockImplementationOnce(async () => ({ CertificateSummaryList: [] }))
    .mockImplementationOnce(async () => ({ CertificateArn: arn }))
    .mockRejectedValueOnce(new ResourceNotFoundException({ message: "Not yet visible", $metadata: {} }))
    .mockImplementationOnce(async () => ({ Certificate: { Status: "PENDING_VALIDATION", DomainValidationOptions:
      aliases.map(DomainName => ({ DomainName, ResourceRecord: {
        Type: "CNAME", Name: "_abc." + DomainName + ".", Value: "_xyz.acm-validations.aws.",
      } })) } }))
    .mockImplementationOnce(async () => ({ Certificate: { Status: "ISSUED" } }));
  await cloudFrontDomains(options, "proj", host, {
    hostnames, revision: "one", validation: { signal: AbortSignal.timeout(25000), write },
  });
  expect(acm.mock.calls[1][0].input).toMatchObject({ SubjectAlternativeNames: [...aliases].sort() });
  expect(write.mock.calls).toEqual(hostnames.map(name => [name, "_abc." + name, "_xyz.acm-validations.aws"]));
  expect(edge).toHaveBeenCalledTimes(2); // One read, one update.
  expect(edge.mock.calls[1][0].input).toMatchObject({ IfMatch: "one", DistributionConfig: { Aliases: { Items: aliases, Quantity: 3 } } });
}, 25000);

it.each([{ others: [] }, { others: ["other.example.org"] }])("removes only the selected alias and protects the remaining certificate (%j)", async ({ others }) => {
  const { edge } = fixture(cert, ["old.example.org", ...others]);
  const beforeDetach = vi.fn(async () => {});
  const result = await cloudFrontDomains(options, "proj", host, {
    hostnames: ["old.example.org"], revision: "one", beforeDetach,
  });
  expect(beforeDetach).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ aliases: others, pending: true, revision: "two" });
  expect(edge.mock.calls[1][0].input).toMatchObject({
    Id: "E1", IfMatch: "one",
    DistributionConfig: {
      Aliases: others.length ? { Quantity: 1, Items: others } : { Quantity: 0 },
      ViewerCertificate: others.length ? cert : { CloudFrontDefaultCertificate: true },
    },
  });
});

it("never runs DNS cleanup when the release revision has changed", async () => {
  const { edge } = fixture();
  const beforeDetach = vi.fn(async () => {});
  await expect(cloudFrontDomains(options, "proj", host, {
    hostnames: ["old.example.org"], revision: "stale", beforeDetach,
  })).rejects.toThrow(/changed/);
  expect(beforeDetach).not.toHaveBeenCalled();
  expect(edge).toHaveBeenCalledOnce();
});

it.each(["static", "http", "cached"])("blocks direct access to %s pages and assets and restores the original template", async kind => {
  const template: ViewerTemplate = kind === "static" ? staticTemplate("store", "us-east-1", "arn")
    : httpTemplate("store", "us-east-1", "origin", "/assets", kind === "cached" ? "arn" : undefined);
  const original = structuredClone(template);
  setSiteDefaultAccess(template, false);
  setSiteDefaultAccess(template, false);
  expect(template.Outputs.DefaultAddressDisabled).toEqual({ Value: "true" });
  const functions = Object.values(template.Resources).filter(r => r.Type === "AWS::CloudFront::Function");
  expect(functions).toHaveLength(kind === "static" ? 1 : 2);
  for (const fn of functions) {
    const code = String(fn.Properties.FunctionCode).replace(/import cf from 'cloudfront';/, "");
    expect(code.match(/statusCode: 403/g)).toHaveLength(1);
    const handler = runInNewContext(code + "\nhandler", {
      require: () => ({}), cf: { kvs: () => ({ get: async () => ({ release: "test" }) }) },
    });
    const invoke = (value: string) => handler({ context: { requestId: "test" }, request: { headers: { host: { value } }, uri: "/", method: "POST" } });
    expect(await invoke("assigned.CLOUDFRONT.net:443")).toEqual({ statusCode: 403 });
    expect(await invoke("my.example.org")).toHaveProperty("uri");
  }
  setSiteDefaultAccess(template, true);
  expect(template).toEqual(original);
});
