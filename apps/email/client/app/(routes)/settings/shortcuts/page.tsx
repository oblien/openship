import { SettingsCard } from '@/components/settings/settings-card';
import { formatDisplayKeys } from '@/lib/hotkeys/use-hotkey-utils';
import { useShortcutCache } from '@/lib/hotkeys/use-hotkey-utils';
import { useCategorySettings } from '@/hooks/use-categories';
import { type Shortcut } from '@/config/shortcuts';
import { m } from '@/paraglide/messages';
import { type ReactNode } from 'react';

type ShortcutMessage = Extract<keyof typeof m, `pages.settings.shortcuts.actions.${string}`>;

export default function ShortcutsPage() {
  const { shortcuts } = useShortcutCache();
  const categorySettings = useCategorySettings();

  return (
    <div className="grid gap-6">
      <SettingsCard
        title={m['pages.settings.shortcuts.title']()}
        description={m['pages.settings.shortcuts.description']()}
      >
        <div className="grid max-w-3xl gap-6">
          {Object.entries(
            shortcuts.reduce<Record<string, Shortcut[]>>((acc, shortcut) => {
              const scope = shortcut.scope;
              if (!acc[scope]) acc[scope] = [];
              acc[scope].push(shortcut);
              return acc;
            }, {}),
          ).map(([scope, scopedShortcuts]) => (
            <div key={scope}>
              <h3 className="mb-4 text-lg font-semibold capitalize">
                {scope.split('-').join(' ')}
              </h3>
              <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
                {scopedShortcuts.map((shortcut, index) => {
                  const categoryActionIndex: Record<string, number> = {
                    showImportant: 0,
                    showAllMail: 1,
                    showPersonal: 2,
                    showUpdates: 3,
                    showPromotions: 4,
                    showUnread: 5,
                  };

                  const message =
                    m[`pages.settings.shortcuts.actions.${shortcut.action}` as ShortcutMessage];
                  let label: string = message?.() ?? shortcut.action;

                  if (shortcut.action in categoryActionIndex && categorySettings.length) {
                    const idx = categoryActionIndex[shortcut.action];
                    const cat = categorySettings[idx];
                    if (cat) label = `Show ${cat.name}`;
                  }

                  return (
                    <ShortcutItem key={`${scope}-${index}`} keys={shortcut.keys}>
                      {label}
                    </ShortcutItem>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </SettingsCard>
    </div>
  );
}

function ShortcutItem({ children, keys }: { children: ReactNode; keys: string[] }) {
  const displayKeys = formatDisplayKeys(keys);
  return (
    <div className="text-foreground bg-muted/40 flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-[13px]">
      <span className="font-medium">{children}</span>
      <div className="flex flex-wrap justify-end gap-1">
        {displayKeys.map((key) => (
          <kbd
            key={key}
            className="border-muted-foreground/10 bg-accent h-6 rounded-[6px] border px-1.5 font-mono text-xs leading-6"
          >
            {key}
          </kbd>
        ))}
      </div>
    </div>
  );
}
