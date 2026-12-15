import { describe, expect, it } from "vitest";
import { readComposeHealthcheckConfig } from "./compose-healthcheck";

describe("compose healthcheck", () => {
  it("normalizes the docker compose config array form", () => {
    expect(
      readComposeHealthcheckConfig({
        test: ["CMD-SHELL", "pg_isready -U app"],
        interval: "5s",
        timeout: "3s",
        retries: 12,
        start_period: "10s",
      }).config.healthcheck,
    ).toEqual({
      test: "pg_isready -U app",
      interval: "5s",
      timeout: "3s",
      retries: 12,
      startPeriod: "10s",
    });
  });

  it("reduces CMD to argv and NONE to disable, like the YAML importer", () => {
    expect(
      readComposeHealthcheckConfig({ test: ["CMD", "/bin/check", "--flag"] }).config.healthcheck
        ?.test,
    ).toEqual(["/bin/check", "--flag"]);
    expect(readComposeHealthcheckConfig({ test: ["NONE"] }).config.healthcheck).toEqual({
      disable: true,
    });
    expect(readComposeHealthcheckConfig({ disable: true }).config.healthcheck).toEqual({
      disable: true,
    });
    expect(
      readComposeHealthcheckConfig({ test: "curl -f localhost" }).config.healthcheck?.test,
    ).toBe("curl -f localhost");
  });

  it("interpolates only when the caller passes a resolver", () => {
    const raw = { test: ["CMD-SHELL", "curl -f ${HEALTH_PATH}"], retries: "${RETRIES}" };
    expect(readComposeHealthcheckConfig(raw).config.healthcheck).toEqual({
      test: "curl -f ${HEALTH_PATH}",
    });
    expect(
      readComposeHealthcheckConfig(raw, (v) =>
        v.replace("${HEALTH_PATH}", "/health").replace("${RETRIES}", "5"),
      ).config.healthcheck,
    ).toEqual({ test: "curl -f /health", retries: 5 });
  });

  it("omits the key for absent or empty healthcheck blocks", () => {
    for (const raw of [undefined, null, "pg_isready", {}, { test: 5 }]) {
      expect(readComposeHealthcheckConfig(raw).config).toEqual({});
    }
  });
});
