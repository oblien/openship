import { describe, expect, it } from "vitest";
import { deploymentUrl, mapRowToDeployment } from "./utils";

describe("deploymentUrl", () => {
  it("keeps the scheme the API already stored on the deployment url", () => {
    const deployment = mapRowToDeployment({
      id: "d1",
      status: "ready",
      url: "https://app.example.com",
    });
    expect(deploymentUrl(deployment.domain)).toBe("https://app.example.com");
  });

  it("prefixes https:// for a bare hostname", () => {
    expect(deploymentUrl("app.example.com")).toBe("https://app.example.com");
  });
});
