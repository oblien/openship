// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { Sidebar } from "@/components/sidebar";
import { getActiveOrganizationId, setActiveOrganizationId } from "@/lib/api/client";
import { signOut } from "@/lib/auth-client";
import { ToastProvider } from "@/components/toast";
import { DashboardProviders } from "./providers";

const user = { id: "user", name: "User", email: "user@example.test", emailVerified: true };
const router = { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() };
let isPending: boolean;
let error: { status: number } | null;
let session: { user: typeof user; session: { activeOrganizationId: string } } | null;
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: session, isPending, error }),
  authClient: {
    organization: {
      list: async () => ({ data: [] }),
      getFullOrganization: async () => ({ data: { id: "first" } }),
    },
  },
  signOut: vi.fn(),
}));

let container: HTMLDivElement;
let root: Root;
const requested = vi.fn();
const home = vi.fn<() => Promise<Response>>();
const unauthorized = () => Response.json({ error: "Unauthorized" }, { status: 401 });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  isPending = false;
  error = null;
  session = { user, session: { activeOrganizationId: "first" } };
  home.mockImplementation(async () => Response.json({}));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    requested(path);
    if (path.endsWith("/github/home")) return home();
    return Response.json({});
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  setActiveOrganizationId(null);
  container.remove();
  vi.unstubAllGlobals();
});

async function render(
  content: ReactNode = "Dashboard",
  authMode: "cloud" | "local" | "none" = "cloud",
) {
  await act(async () =>
    root.render(
      <I18nProvider>
        <ToastProvider>
          {content ? (
            <DashboardProviders
              selfHosted={authMode !== "cloud"}
              deployMode={authMode === "none" ? "desktop" : authMode}
              authMode={authMode}
              initialUser={user}
              cloudAuthUrl=""
              cloudApiUrl=""
            >
              {content}
            </DashboardProviders>
          ) : (
            "Login"
          )}
        </ToastProvider>
      </I18nProvider>,
    ),
  );
}

it("does not refresh GitHub as a new workspace when the session clears before navigation", async () => {
  await render();
  expect(home).toHaveBeenCalledTimes(1);
  requested.mockClear();
  session = null;
  home.mockImplementation(async () => unauthorized());
  await render();
  expect(router.replace).toHaveBeenCalledWith("/login");
  await render(null);
  expect(requested).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain("Unauthorized");
  expect(home).toHaveBeenCalledTimes(1);
});

it("ignores a GitHub request that fails after leaving the dashboard", async () => {
  let finish!: (response: Response) => void;
  home.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await render();
  await render(null);
  await act(async () => finish(unauthorized()));
  expect(container.textContent).not.toContain("Unauthorized");
});

it("refreshes GitHub on a real workspace change and still reports errors while signed in", async () => {
  await render();
  session = { user, session: { activeOrganizationId: "second" } };
  home.mockImplementation(async () => unauthorized());
  await render();
  expect(home).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Unauthorized");
});

it("stops dashboard requests and clears the workspace as soon as sidebar logout succeeds", async () => {
  vi.mocked(signOut).mockResolvedValue({ data: { success: true }, error: null });
  await render(<Sidebar />, "local");
  expect(getActiveOrganizationId()).toBe("first");
  requested.mockClear();
  const button = container.querySelector<HTMLButtonElement>('button[title="Log out"]');
  expect(button).not.toBeNull();
  await act(async () => button!.click());
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(router.replace).toHaveBeenCalledWith("/login");
  expect(getActiveOrganizationId()).toBeNull();
  expect(localStorage.getItem("openship.activeOrgId")).toBeNull();
  session = null;
  await render(<Sidebar />, "local");
  expect(router.replace).toHaveBeenCalledTimes(1);
  expect(requested).not.toHaveBeenCalled();
});

it("keeps the dashboard usable when sign-out fails", async () => {
  vi.mocked(signOut).mockResolvedValue({
    data: null,
    error: { status: 503, statusText: "Unavailable" },
  });
  await render(<Sidebar />);
  const button = container.querySelector<HTMLButtonElement>('button[title="Log out"]');
  await act(async () => button!.click());
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(router.replace).not.toHaveBeenCalled();
  expect(button!.disabled).toBe(false);
  expect(getActiveOrganizationId()).toBe("first");
});

it("keeps the server-rendered dashboard during hydration and transient session failures", async () => {
  session = null;
  isPending = true;
  await render();
  expect(container.textContent).toContain("Dashboard");
  isPending = false;
  error = { status: 503 };
  await render();
  expect(router.replace).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Dashboard");
});

it("does not redirect a zero-auth desktop when the browser session is absent", async () => {
  await render("Dashboard", "none");
  session = null;
  await render("Dashboard", "none");
  expect(router.replace).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Dashboard");
});
