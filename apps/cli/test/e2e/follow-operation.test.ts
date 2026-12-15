import { afterEach, describe, expect, it, vi } from "vitest";
import { domainCommand } from "../../src/commands/domain";
import { projectRoutingCommand } from "../../src/commands/project-management";
import { setJsonMode } from "../../src/lib/output";
import { runCommand, stubFetch, type FetchStub } from "../helpers/harness";

vi.mock("../../src/lib/config", () => ({
  getApiUrl: () => "https://controller.example.test",
  getToken: () => "opsh_pat_fixture",
}));

let stream: FetchStub;
afterEach(() => {
  stream?.restore();
  setJsonMode(false);
});

describe.each([
  { command: domainCommand, args: ["verify", "d1"], path: "/domains/d1/verify/stream" },
  {
    command: projectRoutingCommand,
    args: ["retry", "proj_one"],
    path: "/projects/proj_one/routing/retry/stream",
  },
])("--follow $path", ({ command, args, path }) => {
  describe.each([true, false])("json=%s", (json) => {
    it.each([
      { event: "complete", data: { type: "complete", status: "completed" }, error: null },
      {
        event: "complete",
        data: { type: "complete", status: "failed" },
        error: "did not complete successfully",
      },
      {
        event: "log",
        data: { type: "log", message: "Working" },
        error: "before completion was confirmed",
      },
    ])("handles $data", async ({ event, data, error }) => {
      setJsonMode(json);
      stream = stubFetch(() => ({
        text: `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        headers: { "Content-Type": "text/event-stream" },
      }));
      const result = await runCommand(command, [...args, "--follow"]);
      expect(result.code, result.err).toBe(error ? 1 : 0);
      expect(stream.calls).toHaveLength(1);
      expect(stream.calls[0]).toMatchObject({
        method: "POST",
        url: `https://controller.example.test/api${path}`,
      });
      if (json) expect(JSON.parse(result.out)).toEqual({ event, data });
      else expect(result.out).toBe(`${event}: ${JSON.stringify(data)}\n`);
      if (error) expect(result.err).toContain(error);
      else expect(result.err).not.toContain("did not complete successfully");
    });
  });
});
