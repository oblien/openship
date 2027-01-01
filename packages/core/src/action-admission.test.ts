import { describe, expect, it } from "vitest";
import { ActionGitHubAdmissionRequestSchema } from "./actions";
import { parseGitHubId } from "./git-providers";

const request = {
  id: "c".repeat(64),
  repository: "owner/repo",
  repositoryId: "1",
  runId: String(Number.MAX_SAFE_INTEGER),
  attempt: 1,
};

describe("GitHub runner admission", () => {
  it("preserves the listener's decimal strings up to the largest exact ID", () => {
    expect(ActionGitHubAdmissionRequestSchema.parse(request)).toEqual(request);
    expect(parseGitHubId(request.runId)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    1,
    ["1"],
    null,
    "",
    "0",
    "-1",
    "01",
    "+1",
    " 1",
    "2\n",
    "1e3",
    "0x10",
    "1.5",
    "9007199254740992",
  ])("rejects a noncanonical or unsafe identifier %j", (value) => {
    expect(parseGitHubId(value)).toBeNull();
    for (const key of ["runId", "repositoryId"]) {
      expect(
        ActionGitHubAdmissionRequestSchema.safeParse({ ...request, [key]: value }).success,
      ).toBe(false);
    }
  });

  it.each([
    { id: [request.id] },
    { id: request.id.toUpperCase() },
    { id: "abc" },
    { repository: 17 },
    { attempt: 0 },
    { attempt: 1.5 },
    { attempt: "1" },
    { attempt: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed listener fields %j", (fields) => {
    expect(ActionGitHubAdmissionRequestSchema.safeParse({ ...request, ...fields }).success).toBe(
      false,
    );
  });
});
