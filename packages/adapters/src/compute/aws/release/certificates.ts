import {
  ACMClient,
  DescribeCertificateCommand,
  RequestCertificateCommand,
  ResourceNotFoundException,
  paginateListCertificates,
} from "@aws-sdk/client-acm";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AppError } from "@repo/core";
import type { DomainMutation } from "../../managed-release";

/** CloudFront permits a wildcard to cover exactly one label, including when
 * a distribution already has a wildcard alias of its own. */
function covers(names: string[], aliases: string[]) {
  const sans = new Set(names.map((name) => name.toLowerCase()));
  return aliases.every((host) => sans.has(host) || sans.has("*" + host.slice(host.indexOf("."))));
}

export async function findSiteCertificate(
  client: ACMClient,
  aliases: string[],
  current: string | undefined,
  signal: AbortSignal,
) {
  let candidate: string | undefined;
  for await (const page of paginateListCertificates(
    { client },
    {
      CertificateStatuses: ["ISSUED"],
      Includes: { keyTypes: ["RSA_1024", "RSA_2048", "RSA_3072", "RSA_4096", "EC_prime256v1"] },
    },
    { abortSignal: signal },
  )) {
    for (const cert of page.CertificateSummaryList ?? []) {
      if (
        cert.Type === "PRIVATE" ||
        !cert.CertificateArn ||
        (cert.NotAfter && cert.NotAfter.getTime() <= Date.now())
      )
        continue;
      let names = cert.SubjectAlternativeNameSummaries ?? [];
      if (!covers(names, aliases) && cert.HasAdditionalSubjectAlternativeNames) {
        const full = await client.send(
          new DescribeCertificateCommand({ CertificateArn: cert.CertificateArn }),
          { abortSignal: signal },
        );
        names = full.Certificate?.SubjectAlternativeNames ?? [];
      }
      if (!covers(names, aliases)) continue;
      if (cert.CertificateArn === current || !current) return cert.CertificateArn;
      candidate ??= cert.CertificateArn;
    }
  }
  if (candidate) return candidate;
  throw new AppError(
    "Request and validate an ACM certificate in US East (N. Virginia) that covers all hostnames on this distribution, then try again.",
    409,
    "HOSTING_CERTIFICATE_REQUIRED",
  );
}

/** Preserve existing aliases. ACM can reuse their validation; the selected DNS
 * connections can write proofs only for the hostnames explicitly selected. */
export async function managedSiteCertificate(
  client: ACMClient,
  projectId: string,
  aliases: string[],
  requested: string[],
  current: string | undefined,
  signal: AbortSignal,
  validate: (hostname: string, name: string, value: string) => Promise<void>,
  progress?: (message: string) => void | Promise<void>,
  withMutation: DomainMutation = write => write(),
) {
  try {
    const issued = await findSiteCertificate(client, aliases, current, signal);
    await progress?.("ACM · reusing an issued certificate for " + aliases.join(", "));
    return issued;
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "HOSTING_CERTIFICATE_REQUIRED") throw error;
  }
  const opts = { abortSignal: signal };
  const names = [...aliases].sort();
  const hostname = names.find((name) => name.length <= 64);
  if (!hostname)
    throw new AppError(
      "Choose an issued ACM certificate that includes these long hostnames as alternate names.",
      409,
      "HOSTING_CERTIFICATE_REQUIRED",
    );
  // The active release may have changed while ACM was listing certificates.
  // Only the request needs the project lock. Validation can take minutes.
  const { CertificateArn } = await withMutation(() => client.send(
    new RequestCertificateCommand({
      DomainName: hostname,
      SubjectAlternativeNames: names,
      ValidationMethod: "DNS",
      IdempotencyToken: createHash("sha256")
        .update(JSON.stringify([projectId, hostname, names]))
        .digest("hex")
        .slice(0, 32),
      Tags: [{ Key: "openship:project", Value: projectId }],
    }),
    opts,
  ));
  if (!CertificateArn) throw new Error("ACM did not return the requested certificate.");
  await progress?.("ACM certificate: https://us-east-1.console.aws.amazon.com/acm/home?region=us-east-1#/certificates/" + encodeURIComponent(CertificateArn.split("/").pop()!));
  const selected = new Set(requested);
  const submitted = new Set<string>();
  let waitingForCertificate = true;
  const visibilityDeadline = Date.now() + 30_000;
  const started = Date.now();
  let lastReport = -Infinity;
  let previousState: string | undefined;
  while (true) {
    signal.throwIfAborted();
    const { Certificate } = await client
      .send(new DescribeCertificateCommand({ CertificateArn }), opts)
      .catch((error) => {
        // A newly requested ARN can briefly be missing from DescribeCertificate.
        if (
          waitingForCertificate &&
          error instanceof ResourceNotFoundException &&
          Date.now() < visibilityDeadline
        )
          return { Certificate: undefined };
        throw error;
      });
    if (Certificate) waitingForCertificate = false;
    const state = Certificate?.Status;
    if (state && (state !== previousState || Date.now() - lastReport >= 30_000)) {
      await progress?.(`ACM · ${state} · ${Math.round((Date.now() - started) / 1000)}s elapsed`);
      previousState = state;
      lastReport = Date.now();
    }
    if (Certificate?.Status === "ISSUED") return CertificateArn;
    if (Certificate?.Status && Certificate.Status !== "PENDING_VALIDATION")
      throw new Error(
        `ACM certificate ${Certificate.Status}: ${Certificate.FailureReason ?? hostname}`,
      );
    for (const option of Certificate?.DomainValidationOptions ?? []) {
      if (option.ValidationStatus === "SUCCESS") continue;
      const record = option.ResourceRecord;
      if (
        !option.DomainName ||
        !selected.has(option.DomainName) ||
        !record?.Name ||
        !record.Value ||
        record.Type !== "CNAME"
      )
        continue;
      const name = record.Name.toLowerCase().replace(/\.$/, "");
      const value = record.Value.toLowerCase().replace(/\.$/, "");
      const key = JSON.stringify([name, value]);
      if (!submitted.has(key)) {
        if (
          name.slice(name.indexOf(".") + 1) !== option.DomainName ||
          !/^_[a-z0-9]+\./.test(name) ||
          !value.endsWith(".acm-validations.aws")
        )
          throw new Error("ACM returned an unexpected DNS validation record.");
        await validate(option.DomainName, name, value);
        submitted.add(key);
      }
    }
    await delay(5000, undefined, { signal });
  }
}
