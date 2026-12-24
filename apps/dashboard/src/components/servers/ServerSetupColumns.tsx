import type { ReactNode } from "react";

/** Server setup screens share one form width and task sidebar at each breakpoint. */
export function ServerSetupColumns({
  children,
  sidebar,
}: {
  children: ReactNode;
  sidebar: ReactNode;
}) {
  return (
    <div className="@container/server-create">
      <div className="grid items-start gap-5 @min-[48rem]/server-create:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 @min-[48rem]/server-create:col-start-1 @min-[48rem]/server-create:row-start-1">
          {children}
        </div>
        <aside className="flex min-w-0 flex-col gap-5 @min-[48rem]/server-create:sticky @min-[48rem]/server-create:top-6">
          {sidebar}
        </aside>
      </div>
    </div>
  );
}
