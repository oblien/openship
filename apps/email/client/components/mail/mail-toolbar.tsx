import type { ReactNode } from 'react';
import { RefreshCcw } from 'lucide-react';
import { useQueryState } from 'nuqs';
import { useCommandPalette } from '@/components/context/command-palette-context';
import { Search } from '@/components/icons/icons';
import { Button } from '@/components/ui/button';
import { SidebarToggle } from '@/components/ui/sidebar-toggle';
import { isMac } from '@/lib/platform';
import { m } from '@/paraglide/messages';

const searchStyle =
  'border-border/40 bg-background/50 hover:bg-accent/30 dark:border-border/20 dark:bg-background/40 flex h-10 w-full min-w-0 items-center justify-start gap-3 overflow-hidden rounded-lg border px-3 text-sm font-normal shadow-none backdrop-blur-sm';

interface MailToolbarProps {
  onRefresh: () => void;
  refreshing?: boolean;
  refreshLabel?: string;
  children: ReactNode;
}

export function MailToolbar({
  onRefresh,
  refreshing,
  refreshLabel = m['common.actions.refresh'](),
  children,
}: MailToolbarProps) {
  return (
    <div className="z-15 sticky top-0 flex shrink-0 items-center gap-2 p-4 pb-0">
      <SidebarToggle />
      {children}
      <Button
        onClick={onRefresh}
        variant="ghost"
        size="icon"
        aria-label={refreshLabel}
        aria-busy={refreshing}
        className="hover:bg-accent/50 size-10 rounded-lg border-none bg-transparent backdrop-blur-sm"
      >
        <RefreshCcw className="text-muted-foreground size-4" />
      </Button>
    </div>
  );
}

export function MailSearch() {
  const { activeFilters, clearAllFilters } = useCommandPalette();
  const [, setOpen] = useQueryState('isCommandPaletteOpen');
  const count = activeFilters.length;

  return (
    <div className="@container relative flex min-w-0 flex-1 items-center">
      <Button
        variant="outline"
        className={`${searchStyle} text-muted-foreground`}
        onClick={() => void setOpen('true')}
      >
        <Search className="fill-muted-foreground size-4 shrink-0" />
        <span className={`min-w-0 flex-1 truncate text-left ${count ? 'pr-12' : ''}`}>
          {count ? activeFilters.map((filter) => filter.display).join(', ') : 'Search'}
        </span>
        {!count && (
          <kbd className="bg-muted border-border/40 dark:bg-muted/40 pointer-events-none hidden h-6 items-center gap-1 rounded border px-2 text-xs font-medium opacity-80 @[160px]:flex">
            <span className={isMac ? 'text-sm' : undefined}>{isMac ? '⌘' : 'Ctrl'}</span>K
          </kbd>
        )}
      </Button>
      {count > 0 && (
        <Button
          variant="secondary"
          size="sm"
          className="absolute right-2 h-6 rounded-md px-2 text-xs"
          onClick={() => clearAllFilters()}
        >
          Clear
        </Button>
      )}
    </div>
  );
}

export function MailListFilter({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label
      className={`${searchStyle} flex-1 cursor-text focus-within:ring-2 focus-within:ring-ring`}
    >
      <Search className="fill-muted-foreground size-4 shrink-0" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent outline-none"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
