/** Forward the incoming auth body once, including for legacy OAuth aliases.
 * The Hono adapter sets duplex on streamed request options. Passing the
 * incoming Request as those options would mutate a read-only object on Bun. */
export function forwardAuthRequest(request: Request, url: URL): Request {
  const { method, headers, body, signal } = request;
  const init: RequestInit & { duplex?: "half" } = { method, headers, body, signal };
  if (body) init.duplex = "half";
  return new Request(url, init);
}
