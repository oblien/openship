import { afterEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@repo/core/diagnostics", () => ({ reportCaughtError: vi.fn() }));
vi.mock("./api", () => ({
  serverApi: { get: vi.fn() },
  ServerApiError: class extends Error {
    constructor(public status: number) { super(); }
  },
}));
import { serverApi, ServerApiError } from "./api";
import { getSession } from "./session";

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("keeps an expired session distinct from an unavailable API", async () => {
  vi.mocked(serverApi.get).mockRejectedValue(new ServerApiError(401, "Unauthorized", null));
  expect(await getSession()).toBeNull();
  expect(serverApi.get).toHaveBeenCalledTimes(1);
});

it("reports an outage when the API stays down through the session retries", async () => {
  vi.useFakeTimers();
  vi.mocked(serverApi.get).mockRejectedValue(new TypeError("fetch failed"));
  const result = getSession();
  await vi.runAllTimersAsync();
  expect(await result).toBeUndefined();
  expect(serverApi.get).toHaveBeenCalledTimes(4);
});

it("recovers the session when the replacement API becomes available", async () => {
  vi.useFakeTimers();
  const session = { user: { id: "admin" }, session: { id: "existing" } };
  vi.mocked(serverApi.get)
    .mockRejectedValueOnce(new ServerApiError(503, "Service unavailable", null))
    .mockResolvedValueOnce(session);
  const result = getSession();
  await vi.runAllTimersAsync();
  expect(await result).toEqual(session);
});
