import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import {
  CreateDeploymentSchema,
  isCreateDeploymentResult,
  isAcceptedDeploymentResult,
  parseCreateDeploymentInput,
} from "../src";
import { deploymentFixture } from "./fixtures";

describe("deployment contract", () => {
  it("accepts positional revisions and refuses options at deployment creation", () => {
    const valid = (commitSha: string) => Value.Check(CreateDeploymentSchema, { projectId: "p1", commitSha });
    expect(valid("abc1234")).toBe(true);
    expect(valid("release/v2")).toBe(true);
    expect(valid("-draft")).toBe(false);
    expect(valid(" --draft")).toBe(false);
  });

  it("advertises all public controller/CLI flags without exposing internal pipeline controls", () => {
    expect(Object.keys(CreateDeploymentSchema.properties).sort()).toEqual([
      "acceptComposeChanges",
      "branch",
      "commitSha",
      "composeRevision",
      "environment",
      "forceAll",
      "projectId",
      "refresh",
      "serverId",
      "serviceIds",
      "smartRoute",
      "updateRevision",
    ]);
    expect(
      Value.Check(CreateDeploymentSchema, {
        projectId: "p1",
        forceAll: true,
        smartRoute: true,
        refresh: false,
        serviceIds: ["s1"],
      }),
    ).toBe(true);
    expect(Value.Check(CreateDeploymentSchema, {})).toBe(false);
    expect(
      parseCreateDeploymentInput({
        projectId: "p1",
        reuseSnapshot: {},
        keepUnchangedTargets: true,
        routedFromDeploymentId: "private-release",
        queuedBuild: { expectedActiveDeploymentId: "private-release" },
        rollbackStrategy: "git",
        forcePullImages: true,
        handoverImages: [],
        actionRequestId: "private-receipt",
        actionLeaseOwner: "private-controller",
        trigger: "actions",
      }),
    ).toEqual({ projectId: "p1" });
  });

  it.each(["composeRevision", "updateRevision"] as const)(
    "preserves a valid %s and rejects malformed revisions",
    (field) => {
      const input = { projectId: "p1", [field]: "a".repeat(64) };
      expect(parseCreateDeploymentInput(input)).toEqual(input);
      for (const invalid of ["", "a".repeat(63), "A".repeat(64), "z".repeat(64)]) {
        expect(Value.Check(CreateDeploymentSchema, { ...input, [field]: invalid })).toBe(false);
      }
    },
  );

  it("accepts complete deployment records and compatible ID-only responses", () => {
    const ids = { deployment_id: "dep-project-a", project_id: "project-a" };
    expect(isCreateDeploymentResult(ids)).toBe(true);
    expect(
      isCreateDeploymentResult({ ...ids, deployment: deploymentFixture(), skipped: true }),
    ).toBe(true);
  });

  it("distinguishes pending checks from manual build admission", () => {
    const waiting = { project_id: "project-a", awaiting_actions: true, action_request_id: "adep-a" };
    expect(isCreateDeploymentResult(waiting)).toBe(true);
    expect(isAcceptedDeploymentResult(waiting)).toBe(false);
    expect(isAcceptedDeploymentResult({ project_id: "project-a", deployment_id: "dep-a" })).toBe(true);
    expect(isCreateDeploymentResult({ ...waiting, deployment_id: "dep-a" })).toBe(false);
  });

  it.each([
    null,
    { deployment_id: "dep-project-a" },
    { deployment_id: "", project_id: "project-a" },
    { deployment_id: "dep-project-a", project_id: "project-a", skipped: "yes" },
    { deployment_id: "dep-project-a", project_id: "project-a", deployment: null },
    { deployment_id: "dep-project-a", project_id: "project-a", deployment: { id: "dep-project-a" } },
    { deployment_id: "wrong-id", project_id: "project-a", deployment: deploymentFixture() },
    { deployment_id: "dep-project-a", project_id: "wrong-project", deployment: deploymentFixture() },
    {
      deployment_id: "dep-project-a",
      project_id: "project-a",
      deployment: { ...deploymentFixture(), createdAt: 123 },
    },
  ])("rejects malformed or inconsistent deployment results: %j", (value) => {
    expect(isCreateDeploymentResult(value)).toBe(false);
  });
});
