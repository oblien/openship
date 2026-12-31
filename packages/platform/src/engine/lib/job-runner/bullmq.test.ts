import { expect, it, vi } from "vitest";
import { BullMQJobRunner } from "./bullmq";

vi.mock("../../config/env", () => ({
  env: { REDIS_URL: "rediss://test-user:synthetic-password@redis.example.invalid:6380/1" },
}));

it("describes the backup runner without exposing the Redis URL in startup logs", () => {
  expect(new BullMQJobRunner().describe()).toBe("bullmq (Redis)");
});
