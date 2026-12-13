import { LambdaWebClient, ListWebFunctionEndpointsCommand } from "@aws-sdk/client-lambda-web";

export function webEndpoints(
  client: LambdaWebClient,
  functionName: string,
  request: { abortSignal: AbortSignal },
) {
  return pages(async (nextToken) => {
    const d = await client.send(
      new ListWebFunctionEndpointsCommand({ functionName, nextToken }),
      request,
    );
    return [d.endpoints, d.nextToken];
  });
}

// Every page is read using the same assumed role. Stop on a repeated cursor or
// an unexpectedly large inventory rather than silently presenting a partial list.
export async function pages<T>(
  read: (cursor?: string) => Promise<[T[] | undefined, string | undefined]>,
) {
  let cursor: string | undefined;
  const items: T[] = [];
  const seen = new Set<string>();
  do {
    const [page, next] = await read(cursor);
    items.push(...(page ?? []));
    if (items.length > 10000 || seen.size > 200 || (next && seen.has(next)))
      throw new Error("Inventory limit exceeded");
    if (next) seen.add(next);
    cursor = next;
  } while (cursor);
  return items;
}

export async function usingClient<C extends { destroy(): void }, T>(
  client: C,
  run: (c: C) => Promise<T>,
) {
  try {
    return await run(client);
  } finally {
    client.destroy();
  }
}
