import {
  CloudFormationClient, CreateStackCommand, DescribeStackEventsCommand, DescribeStacksCommand,
  type Stack, type StackEvent,
} from "@aws-sdk/client-cloudformation";
import { afterEach, expect, it, vi } from "vitest";
import { stackProgress } from "./stack-progress";
import { ensureStack } from "./stacks";
import { publishSiteStack } from "./initial-site";
import { staticTemplate } from "./templates";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const stack: Stack = {
  StackName: "site",
  StackId: "stack-id",
  CreationTime: new Date(0),
  StackStatus: "CREATE_IN_PROGRESS",
};
const event: StackEvent = {
  StackName: "site",
  StackId: "stack-id",
  Timestamp: new Date(1000),
  EventId: "event-1",
  ClientRequestToken: "current",
  ResourceType: "AWS::CloudFront::Distribution",
  LogicalResourceId: "Distribution",
  PhysicalResourceId: "EDIST",
  ResourceStatus: "CREATE_IN_PROGRESS",
};

it("links to the real distribution, follows the current operation once and reports waiting and failure", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const client = new CloudFormationClient({});
  const send = vi
    .spyOn(client, "send")
    .mockImplementation(async () => ({
      StackEvents: [
        event,
        {
          ...event,
          EventId: "old",
          ClientRequestToken: "old",
          ResourceStatusReason: "previous failure",
        },
      ],
    }));
  const log = vi.fn();
  const observe = stackProgress(client, "us-west-2", log);
  const signal = new AbortController().signal;
  await observe(stack, signal, "current");
  vi.setSystemTime(32_000);
  await observe(stack, signal, "current");
  send.mockImplementation(async () => ({
    StackEvents: [
      {
        ...event,
        EventId: "event-2",
        ResourceStatus: "CREATE_FAILED",
        ResourceStatusReason: "Account verification required",
      },
      event,
    ],
  }));
  await observe({ ...stack, StackStatus: "ROLLBACK_COMPLETE" }, signal, "current");
  const lines = log.mock.calls.map(([line]) => line);
  expect(lines).toContainEqual(
    expect.stringContaining("us-west-2#/stacks/events?stackId=stack-id"),
  );
  expect(lines.filter((line) => line.includes("/distributions/EDIST"))).toHaveLength(1);
  expect(lines).toContainEqual(expect.stringContaining("31s elapsed"));
  expect(lines).toContainEqual(
    expect.stringContaining("CREATE_FAILED · Account verification required"),
  );
  expect(lines.join("\n")).not.toContain("previous failure");
});

it("keeps tracking stack status when optional resource events are denied", async () => {
  const client = new CloudFormationClient({});
  const send = vi
    .spyOn(client, "send")
    .mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDenied" }));
  const log = vi.fn();
  const observe = stackProgress(client, "us-east-1", log);
  const signal = new AbortController().signal;
  await observe(stack, signal);
  await observe({ ...stack, StackStatus: "CREATE_COMPLETE" }, signal);
  expect(send).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("site · CREATE_COMPLETE"));
});

it.each(["ROLLBACK_IN_PROGRESS", "DELETE_IN_PROGRESS"] as const)(
  "reports the failed CodeBuild resource while AWS is still in %s", async status => {
    const client = new CloudFormationClient({});
    let token: string | undefined;
    const reason = "Max buildspec length is 25600";
    const send = vi.spyOn(client, "send").mockImplementation(async command => {
      if (command instanceof CreateStackCommand) {
        token = command.input.ClientRequestToken;
        expect(command.input.OnFailure).toBe("DELETE");
        return { StackId: "owned-id" };
      }
      if (command instanceof DescribeStacksCommand) {
        if (!token) throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
        expect(command.input.StackName).toBe("owned-id");
        return { Stacks: [{ ...stack, StackId: "owned-id", StackStatus: status,
          Tags: [{ Key: "openship:project", Value: "project" }] }] };
      }
      if (command instanceof DescribeStackEventsCommand) {
        return { StackEvents: [{ ...event, LogicalResourceId: "Builder", ResourceType: "AWS::CodeBuild::Project",
          ClientRequestToken: token, ResourceStatus: "CREATE_FAILED", ResourceStatusReason: reason }] };
      }
      throw new Error("Unexpected CloudFormation operation");
    });
    const work = ensureStack(client, "builder", "project", {}, new AbortController().signal, {
      deleteOnFailure: true, observe: stackProgress(client, "us-east-1", vi.fn()),
    });
    await expect(work).rejects.toThrow("Builder (AWS::CodeBuild::Project): " + reason);
    expect(send).toHaveBeenCalledTimes(4);
  },
);

it("retries a rejected first alias with the provider URL only after AWS removes the failed stack", async () => {
  const client = new CloudFormationClient({});
  let attempts = 0;
  let token: string | undefined;
  let removed = false;
  const warn = vi.fn();
  const log = vi.fn();
  vi.spyOn(client, "send").mockImplementation(async command => {
    if (command instanceof CreateStackCommand) {
      expect(command.input.OnFailure).toBe("DELETE");
      const config = JSON.parse(command.input.TemplateBody!).Resources.Distribution.Properties.DistributionConfig;
      if (attempts === 0) expect(config.Aliases).toEqual(["site.example.org"]);
      else {
        expect(removed).toBe(true);
        expect(config.Aliases).toBeUndefined();
      }
      attempts++;
      token = command.input.ClientRequestToken;
      return { StackId: "attempt-" + attempts };
    }
    if (command instanceof DescribeStackEventsCommand) {
      return { StackEvents: [{ ...event, ClientRequestToken: token, ResourceStatus: "CREATE_FAILED",
        ResourceStatusReason: "The CNAME is already associated with another distribution" }] };
    }
    if (command instanceof DescribeStacksCommand) {
      if (command.input.StackName === "site") throw Object.assign(new Error("Stack does not exist"), { name: "ValidationError" });
      const status = attempts === 2 ? "CREATE_COMPLETE" : removed ? "DELETE_COMPLETE" : "DELETE_IN_PROGRESS";
      removed = true;
      return { Stacks: [{ ...stack, StackId: command.input.StackName, StackStatus: status,
        Tags: [{ Key: "openship:project", Value: "project" }], Outputs: [{ OutputKey: "Domain", OutputValue: "assigned.cloudfront.net" }] }] };
    }
    throw new Error("Unexpected stack mutation");
  });
  const arn = "arn:aws:acm:us-east-1:123456789012:certificate/cert";
  try {
    const output = await publishSiteStack(client, "site", "project", "us-east-1", staticTemplate("bucket", "us-east-1", "store"),
      new AbortController().signal, log, { hostnames: ["site.example.org"], certificate: Promise.resolve(arn), onFailure: warn }, arn);
    expect(output.Domain).toBe("assigned.cloudfront.net");
    expect(attempts).toBe(2);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stackId=attempt-1"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("stackId=attempt-2"));
    expect(warn).toHaveBeenCalledOnce();
  } finally { client.destroy(); }
});

it("finds the first failing resource behind a page of cancellation events", async () => {
  const client = new CloudFormationClient({});
  const send = vi.spyOn(client, "send")
    .mockImplementationOnce(async () => ({
      StackEvents: [{ ...event, ResourceStatus: "CREATE_FAILED", ResourceStatusReason: "Resource creation cancelled" }],
      NextToken: "next",
    }))
    .mockImplementationOnce(async () => ({
      StackEvents: [{ ...event, EventId: "root", ResourceStatus: "CREATE_FAILED", ResourceStatusReason: "Requires two cache nodes" }],
    }));
  const observe = stackProgress(client, "us-east-1", vi.fn());
  const reason = await observe({ ...stack, StackStatus: "DELETE_IN_PROGRESS" }, new AbortController().signal, "current");
  expect(reason).toContain("Requires two cache nodes");
  expect(send).toHaveBeenCalledTimes(2);
});


it("reports only the active resource type and elapsed time to a routing status card", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const client = new CloudFormationClient({});
  const waiting = vi.fn();
  vi.spyOn(client, "send").mockImplementation(async () => ({
    StackEvents: [
      { ...event, EventId: "other", ClientRequestToken: "old" },
      { ...event, ResourceType: "AWS::CloudFront::VpcOrigin", ResourceStatusReason: "private" },
    ],
  }));
  const observe = stackProgress(client, "us-east-1", vi.fn(), "connecting", waiting);
  const signal = new AbortController().signal;
  await observe(stack, signal, "current");
  expect(waiting).not.toHaveBeenCalled();
  vi.setSystemTime(31_000);
  await observe(stack, signal, "current");
  await observe(stack, signal, "current");
  expect(waiting.mock.calls).toEqual([[31, "AWS::CloudFront::VpcOrigin"]]);
  client.destroy();
});
