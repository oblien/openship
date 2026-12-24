import { NextRequest, NextResponse } from "next/server";
import { acceptsDashboardHost } from "@/lib/local-host";
import { PRODUCT_VIEW_COOKIE, PRODUCT_VIEW_HEADER } from "@/lib/product-view";
import { authContinuationHref } from "@/lib/cloud-auth";
import { parseThemeCookie, THEME_COOKIE, THEME_HEADER } from "@/lib/theme-cookie";

// Cookie presence only — never proof of a valid session. Server-side
// `getSession()` in (dashboard) layout is the real authoritative
// check; this middleware just short-circuits the obviously-unauthed
// case to skip the layout fetch.

const PUBLIC_ROUTES = [
  "/r/",
  "/login",
  "/two-factor",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  // Better Auth redirects browser-flow failures here. It must remain visible
  // without a session or the middleware turns the useful error back into a
  // silent login redirect.
  "/auth/error",
  // Callback pages report OAuth errors or call the authenticated API to finish
  // installation. They must render even if the popup has no dashboard cookie;
  // redirecting to login loses the callback query and leaves the opener waiting.
  "/auth/callback/",
  "/authorize",
  "/onboarding",
  // The MCP OAuth consent page. It must reach its own render even without a
  // session cookie, because it sends the user to /login with a `returnTo` that
  // comes BACK here and resumes the client's authorize. The consent page owns
  // the complete authorize query and the login handoff.
  "/mcp/authorize",
  "/accept-invite",
  // This route validates the session itself and preserves the organization
  // through login; the generic redirect below would discard the billing link.
  "/cloud-billing",
];

const SESSION_COOKIE_SUFFIX = ".session_token";

export function proxy(req: NextRequest) {
  if (!acceptsDashboardHost(req.headers)) return new NextResponse(null, { status: 403 });
  const { pathname, search } = req.nextUrl;

  // Never redirect API routes. The page-auth redirect below is meant for
  // navigations; applying it to /api/* breaks single-host proxy mode
  // (NEXT_PUBLIC_API_PROXY=true), where the sign-in POST itself goes to
  // /api/proxy/api/auth/sign-in/email — with no session cookie yet, it
  // was being bounced to /login, making login impossible. API auth is
  // enforced by the API process, which returns 401 rather than a redirect.
  if (pathname.startsWith("/api/")) return NextResponse.next();

  const isPublic = pathname === "/connections/callback" || PUBLIC_ROUTES.some((r) => pathname.startsWith(r));
  const hasCookie = req.cookies.getAll().some((c) => c.name.endsWith(SESSION_COOKIE_SUFFIX));

  if (!hasCookie && !isPublic) {
    const url = new URL(authContinuationHref("/login", `${pathname}${search}`), req.url);
    return NextResponse.redirect(url);
  }

  // Stamp the pathname+search onto a request header so server layouts
  // can read query params (layouts don't receive `searchParams` in App
  // Router). (auth)/layout.tsx uses this to honor a `callback=` on
  // /login when the user already has a SaaS session.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-pathname-with-search", `${pathname}${search}`);

  // Mirror the locale cookie onto a request header. The root layout reads it
  // to render the right language/direction on the SERVER (no English→Arabic
  // flash on reload). `cookies()` / `headers().get("cookie")` can come back
  // empty in the SSR render path, but request cookies are always available
  // here in the proxy — so we inject a header the layout can read reliably.
  const locale = req.cookies.get("openship-locale")?.value;
  if (locale) requestHeaders.set("x-openship-locale", locale);

  // Forward the validated browser preference so SSR paints the chosen palette.
  // Never accept a request header in place of an absent/invalid cookie.
  requestHeaders.delete(THEME_HEADER);
  const theme = req.cookies.get(THEME_COOKIE)?.value;
  if (parseThemeCookie(theme)) requestHeaders.set(THEME_HEADER, theme!);

  // Same trick for the per-user product view (full platform vs Openship Mail).
  // The (dashboard) layout resolves the rail on the server so first paint is
  // already correct — reading it from an unreliable cookies() would flip the
  // whole sidebar after hydration.
  const productView = req.cookies.get(PRODUCT_VIEW_COOKIE)?.value;
  if (productView) requestHeaders.set(PRODUCT_VIEW_HEADER, productView);

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  // API routes authenticate in the API process. Matching them here makes Next
  // clone/buffer uploads, truncating the stream at its middleware body limit.
  matcher: ["/((?!api(?:/|$)|_next/static|_next/image|favicon.ico|.*\\..*).*)"],
};
