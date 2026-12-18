import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "../db";
import { escapeHtml } from "../lib/escape-html";
import { newsletterDigest } from "../lib/crypto";

export const unsubscribePrefix = "/api/newsletters/unsubscribe";
export function unsubscribeUrl(origin: string, memberId: string, campaignId: string) {
  const payload = memberId + "." + campaignId;
  return (
    origin + unsubscribePrefix + "/" + payload + "." + newsletterDigest("unsubscribe", payload)
  );
}

function page(listName: string, done: boolean) {
  const title = done ? "You’re unsubscribed" : "Unsubscribe?";
  return `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="robots" content="noindex,nofollow">
    <title>${title}</title>
    <style>
      *{box-sizing:border-box}body{margin:0;display:grid;place-items:center;min-height:100svh;padding:16px;background:#f6f6f8;color:#202123;font:16px/1.5 system-ui,sans-serif}
      main{width:min(100%,420px);background:#fff;border:1px solid #0001;border-radius:24px;padding:36px;box-shadow:0 8px 40px #25243e06}
      svg{display:block;background:#eeebfd;color:#6853b2;border-radius:14px;padding:12px}
      h1{font-size:26px;letter-spacing:-.8px;line-height:1.2;margin:24px 0 12px}
      p{margin:0;color:#64646f;overflow-wrap:anywhere}button{width:100%;margin-top:28px;padding:12px;border-radius:12px;border:none;background:#202123;color:white;font:inherit;cursor:pointer}
      @media(prefers-color-scheme:dark){body{background:#111;color:#fff}main{background:#202022}p{color:#ccc}button{background:#fff;color:#202123}}
    </style>
    <main>
      <svg aria-hidden="true" width="48" height="48" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        ${done ? '<path d="m4 12 5 5L20 6"/>' : '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m3 6 9 7 9-7"/>'}
      </svg>
      <h1>${title}</h1>
      <p>${done ? "You won’t receive any more newsletters from" : "Stop receiving newsletters from"} <strong>${escapeHtml(listName)}</strong>${done ? "." : "?"} Your other subscriptions won’t change.</p>
      ${done ? "" : '<form method="post"><button name="List-Unsubscribe" value="One-Click">Unsubscribe</button></form>'}
    </main></html>`;
}

// A token authorizes only this membership. GET is safe for scanners. No session, redirects or tracking.
export const unsubscribeRoutes = new Hono()
  .use("*", bodyLimit({ maxSize: 4096, onError: (c) => c.body(null, 413) }))
  .on(["GET", "POST"], "/:token", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    const match = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(c.req.param("token"));
    if (!match) return c.body(null, 404);
    const [, memberId, campaignId, signature] = match;
    const expected = newsletterDigest("unsubscribe", memberId + "." + campaignId);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return c.body(null, 404);
    const { newsletterMember: m, newsletterList: l, newsletterDelivery: d } = schema;
    const target = and(eq(d.memberId, memberId), eq(d.campaignId, campaignId));
    const list = db
      .select({ name: l.name, leftAt: m.leftAt })
      .from(d)
      .innerJoin(m, eq(m.id, d.memberId))
      .innerJoin(l, eq(m.listId, l.id))
      .where(target)
      .get();
    if (!list) return c.body(null, 404);
    if (c.req.method === "GET") return c.html(page(list.name, list.leftAt !== null));
    const data = await c.req.formData().catch(() => null);
    if (data?.get("List-Unsubscribe") !== "One-Click") return c.body(null, 400);
    db.transaction((tx) => {
      // Credit only the link that actually changed this membership. A second
      // click (even in a different campaign) cannot move the attribution.
      const at = Date.now();
      const changed = tx
        .update(m)
        .set({ leftAt: at })
        .where(and(eq(m.id, memberId), isNull(m.leftAt)))
        .returning({ id: m.id })
        .get();
      if (changed) tx.update(d).set({ unsubscribedAt: at }).where(target).run();
    });
    return c.html(page(list.name, true));
  });
