import { expect, it } from "vitest";
import { forwardAuthRequest } from "./auth-request";

it("forwards a streamed auth POST through an alias without mutating the incoming request", async () => {
  const controller = new AbortController();
  const request = new Request("https://instance.example/api/auth/mcp/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=authorization_code&code=example",
    signal: controller.signal,
  });
  // Bun exposes a read-only request, without Node's default duplex value.
  Object.defineProperty(request, "duplex", { value: undefined });
  const url = new URL("/api/auth/oauth2/token", request.url);
  const forwarded = forwardAuthRequest(request, url);

  expect(forwarded.url).toBe(url.href);
  expect(forwarded.method).toBe("POST");
  expect(forwarded.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  expect(await forwarded.text()).toBe("grant_type=authorization_code&code=example");
  controller.abort();
  expect(forwarded.signal.aborted).toBe(true);
});
