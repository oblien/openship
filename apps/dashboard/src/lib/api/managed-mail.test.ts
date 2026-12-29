import { expect, it, vi } from "vitest";
import { api } from "./client";
import { createManagedMailApi, managedMailApi } from "./managed-mail";

vi.mock("./client", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

it("keeps each plan bound to its own sending routes across interleaved requests", () => {
  const dedicated = createManagedMailApi("managed-mail-business");
  const shared = createManagedMailApi("managed-mail-shared");
  dedicated.domains();
  shared.usage();
  dedicated.queue();
  managedMailApi.domains();
  dedicated.keys();
  dedicated.deliverability("sender");
  shared.returnPathDnsPlan("other", "cloudflare");
  shared.returnPathDnsApply("other", "reviewed-mx");
  dedicated.enableReturnPath("sender");
  dedicated.senderDnsApply("sender", "reviewed-plan");
  dedicated.testEmail("sender", { to: "a@example.test", idempotencyKey: "test-submission-key" });
  dedicated.enableApiRelay("local-vps", "sender");
  dedicated.connect("local-vps", "sender");
  shared.setCap("domains", "shared.example", 0);
  dedicated.revoke("pat_test");
  expect(vi.mocked(api.get).mock.calls.map(args => args[0])).toEqual([
    "mail/sending/domains?serviceId=managed-mail-business", "mail/sending/usage?serviceId=managed-mail-shared",
    "mail/sending/queue?serviceId=managed-mail-business",
    "mail/sending/domains", "mail/sending/keys?serviceId=managed-mail-business",
    "mail/sending/domains/sender/deliverability?serviceId=managed-mail-business",
  ]);
  expect(vi.mocked(api.post).mock.calls.map(args => args[0])).toEqual([
    "mail/sending/domains/other/return-path/dns/plan?serviceId=managed-mail-shared",
    "mail/sending/domains/other/return-path/dns/apply?serviceId=managed-mail-shared",
    "mail/sending/domains/sender/return-path?serviceId=managed-mail-business",
    "mail/sending/domains/sender/dns/apply?serviceId=managed-mail-business",
    "mail/sending/domains/sender/test-email?serviceId=managed-mail-business",
    "mail/managed/local-vps/sending/sender/api-relay?serviceId=managed-mail-business",
    "mail/managed/local-vps/sending/sender?serviceId=managed-mail-business",
  ]);
  expect(api.put).toHaveBeenCalledWith("mail/sending/caps/domains?serviceId=managed-mail-shared", { identity: "shared.example", monthlyCap: 0 });
  expect(api.delete).toHaveBeenCalledWith("mail/sending/keys/pat_test?serviceId=managed-mail-business");
});
