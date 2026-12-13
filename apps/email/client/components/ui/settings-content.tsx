import { SidebarToggle } from '@/components/ui/sidebar-toggle';
import { AppSidebar } from '@/components/ui/app-sidebar';
import { useActiveConnection } from '@/hooks/use-connections';
import { m } from '@/paraglide/messages';
import { useLocation } from 'react-router';

export function SettingsLayoutContent({ children }: { children: React.ReactNode }) {
  const account = useActiveConnection();
  const { pathname } = useLocation();
  return (
    <div className="flex h-dvh min-w-0 flex-1 md:py-1 dark:bg-[#141414]">
      <AppSidebar className="hidden lg:flex" />
      <main className="bg-panelLight dark:bg-panelDark flex min-w-0 flex-1 flex-col overflow-hidden md:me-1 md:rounded-2xl">
        <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-[13px] sm:px-5">
          <SidebarToggle className="size-8 px-1.5" />
          <span className="font-medium">{m['common.actions.settings']()}</span>
          <span className="ms-auto truncate text-muted-foreground">{account.data?.email}</span>
        </header>
        <div key={pathname} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="mail-settings @container mx-auto w-full max-w-[816px] px-5 py-7 sm:px-9 sm:py-11">
            {children}
          </div>
        </div>
      </main>
    </div>
  );
}
