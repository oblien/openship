import { describe, expect, it } from "vitest";
import { redactUrlCredentials } from "./url-credentials";
import { safeErrorMessage } from "./errors";
import { shellQuote } from "./shell-split";

const APP = "ghs_" + "A".repeat(36);
const PAT = "ghp_" + "B".repeat(36);

describe("redactUrlCredentials", () => {
  it("strips x-access-token userinfo from an App clone URL", () => {
    const msg = `fatal: clone of 'https://x-access-token:${APP}@github.com/Acme-Co/shared-auth.git' into submodule path '/tmp/x/lib/auth' failed`;
    const out = redactUrlCredentials(msg);
    expect(out).not.toContain(APP);
    expect(out).toContain("https://***@github.com/Acme-Co/shared-auth.git");
  });

  it("strips <token>:x-oauth-basic userinfo and bare tokens", () => {
    const out = redactUrlCredentials(`remote: https://${PAT}:x-oauth-basic@github.com/a/b.git and ${PAT}`);
    expect(out).not.toContain(PAT);
    expect(out).toBe("remote: https://***@github.com/a/b.git and ***");
  });

  it("strips a long JWT-style installation token from a clone URL (#979)", () => {
    const token = `eyJ${"a".repeat(1000)}.${"b".repeat(500)}`;
    const out = redactUrlCredentials(`fatal: unable to access 'https://x-access-token:${token}@github.com/a/b.git/'`);
    expect(out).toBe("fatal: unable to access 'https://***@github.com/a/b.git/'");
  });

  it("leaves credential-free URLs, scp ssh and @ in paths alone", () => {
    const text = "https://github.com/a/b.git git@github.com:a/b.git https://x.dev/users/@me";
    expect(redactUrlCredentials(text)).toBe(text);
  });

  it("passes through empty / nullish values", () => {
    expect(redactUrlCredentials("")).toBe("");
    expect(redactUrlCredentials(null)).toBeNull();
    expect(redactUrlCredentials(undefined)).toBeUndefined();
  });

  it("stays linear on a huge line of scheme-legal characters", () => {
    const big = "a".repeat(2_000_000);
    const t0 = Date.now();
    redactUrlCredentials(big);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("safeErrorMessage", () => {
  it.each([
    "Authorization: Bearer sensitive-value",
    '{"X-Auth-Key":"sensitive-value"}',
    "HTTP 403: Basic sensitive-value",
    '{"secretAccessKey":"sensitive-value"}',
    "https://storage.example.test/object?X-Amz-Signature=sensitive-value",
    "-----BEGIN PRIVATE KEY-----\nsensitive-value",
  ])("removes provider credentials from persisted errors (%s)", (detail) => {
    const output = safeErrorMessage(new Error("Request failed. " + detail));
    expect(output).toContain("Request failed.");
    expect(output).not.toContain("sensitive-value");
  });
  it("never exposes query text or parameters from a nested database error", () => {
    const message = 'example.org: Failed query: insert into "records" values ($1)\nparams: private-value';
    for (const error of [message, new Error(message)])
      expect(safeErrorMessage(error)).toBe("A database operation failed. Please retry.");
  });
  it.each(["legacy-private-token", "quoted'private-token", "private token", "private\ntoken"])(
    "omits command credentials regardless of token format: %j",
    (token) => {
      for (const key of ["USERNAME", "PASSWORD"]) {
        const command = `OPENSHIP_GIT_${key}=${shellQuote(token)} git clone https://github.com/acme/app.git`;
        for (const value of [command, shellQuote(command)]) {
          const result = safeErrorMessage(new Error(`Clone failed: ${value}`));
          expect(result).not.toContain(token);
          expect(result).not.toContain("private");
          expect(result).toContain("Clone failed:");
          expect(result).toContain("[REDACTED GIT COMMAND]");
        }
      }
    },
  );

  it("redacts credentials in error messages", () => {
    const err = new Error(`git exited with code 128: fatal: unable to access 'https://x-access-token:${APP}@github.com/a/b.git/'`);
    expect(safeErrorMessage(err)).not.toContain(APP);
    expect(safeErrorMessage(`https://u:${APP}@h/x`)).toBe("https://***@h/x");
  });
});
