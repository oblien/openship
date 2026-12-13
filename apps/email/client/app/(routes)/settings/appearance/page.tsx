import { MailIcon } from '@/components/icons/mail-icons';
import { SettingsCard } from '@/components/settings/settings-card';
import { useTRPC } from '@/providers/query-provider';
import { useMutation } from '@tanstack/react-query';
import { useSettings } from '@/hooks/use-settings';
import { Button } from '@/components/ui/button';
import { m } from '@/paraglide/messages';
import { useTheme } from 'next-themes';
import { toast } from 'sonner';

type Theme = 'dark' | 'light' | 'system';

export default function AppearancePage() {
  const { data, refetch } = useSettings();
  const { theme, systemTheme, resolvedTheme, setTheme } = useTheme();
  const trpc = useTRPC();
  const save = useMutation(trpc.settings.save.mutationOptions());
  const selectedTheme = (theme || 'system') as Theme;
  const savedTheme = data?.settings.colorTheme || 'system';

  async function handleThemeChange(newTheme: Theme) {
    let nextResolvedTheme = newTheme;

    if (newTheme === 'system' && systemTheme) {
      nextResolvedTheme = systemTheme;
    }

    const update = () => setTheme(newTheme);
    if (
      document.startViewTransition &&
      nextResolvedTheme !== resolvedTheme &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      document.documentElement.style.viewTransitionName = 'theme-transition';
      await document.startViewTransition(update).finished;
      document.documentElement.style.viewTransitionName = '';
    } else {
      update();
    }
  }

  function saveTheme() {
    toast.promise(save.mutateAsync({ colorTheme: selectedTheme }), {
      success: m['common.settings.saved'](),
      error: m['common.settings.failedToSave'](),
      finally: () => void refetch(),
    });
  }

  if (!data?.settings) return null;

  return (
    <div className="grid gap-6">
      <SettingsCard
        title={m['pages.settings.appearance.title']()}
        description={m['pages.settings.appearance.description']()}
        footer={
          <Button onClick={saveTheme} disabled={save.isPending || savedTheme === selectedTheme}>
            {save.isPending ? m['common.actions.saving']() : m['common.actions.saveChanges']()}
          </Button>
        }
      >
        <fieldset>
          <legend className="mb-4 text-sm font-medium">
            {m['pages.settings.appearance.theme']()}
          </legend>
          <div className="grid grid-cols-3 gap-2 @lg:gap-4">
            {(['light', 'dark', 'system'] as const).map((value) => {
              const selected = selectedTheme === value;
              return (
                <button
                  key={value}
                  type="button"
                  disabled={save.isPending}
                  onClick={() => void handleThemeChange(value)}
                  aria-pressed={selected}
                  className="cursor-pointer space-y-3 rounded-2xl bg-muted/40 p-2 text-start hover:bg-muted aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-foreground/60 @lg:p-4"
                >
                  <span
                    aria-hidden
                    className="relative block aspect-[1.7] overflow-hidden rounded-lg"
                  >
                    {(['light', 'dark'] as const).map(
                      (mode) =>
                        (mode === value || value === 'system') && (
                          <span
                            key={mode}
                            style={{
                              clipPath:
                                value === 'system'
                                  ? mode === 'light'
                                    ? 'inset(0 50% 0 0)'
                                    : 'inset(0 0 0 50%)'
                                  : undefined,
                            }}
                            className={
                              'absolute inset-0 flex gap-[5%] p-[8%] ' +
                              (mode === 'light'
                                ? 'bg-white text-zinc-800'
                                : 'bg-zinc-950 text-white')
                            }
                          >
                            <span className="w-1/4 rounded bg-current opacity-10" />
                            <span className="flex flex-1 flex-col gap-[12%] pt-[4%]">
                              <span className="h-[12%] w-3/5 rounded-full bg-current opacity-60" />
                              <span className="h-[9%] rounded-full bg-current opacity-15" />
                              <span className="h-[9%] w-4/5 rounded-full bg-current opacity-15" />
                            </span>
                          </span>
                        ),
                    )}
                  </span>
                  <span className="flex items-center justify-between text-xs @lg:text-sm">
                    {m[`common.themes.${value}`]()}
                    {selected && <MailIcon name="check" />}
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>
      </SettingsCard>
    </div>
  );
}
