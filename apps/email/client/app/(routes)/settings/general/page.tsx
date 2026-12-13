import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useForm, type ControllerRenderProps } from 'react-hook-form';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SettingsCard } from '@/components/settings/settings-card';
import { useEmailAliases } from '@/hooks/use-email-aliases';
import { InfoIcon } from 'lucide-react';
import { MailIcon } from '@/components/icons/mail-icons';
import { getLocale, setLocale } from '@/paraglide/runtime';
import { useState, useEffect, useMemo, memo } from 'react';
import { userSettingsSchema } from '@zero/server/schemas';
import { locales } from '@/project.inlang/settings.json';
import { ScrollArea } from '@/components/ui/scroll-area';
import { zodResolver } from '@hookform/resolvers/zod';
import { useTRPC } from '@/providers/query-provider';
import { getBrowserTimezone } from '@/lib/timezones';

import { useSettings } from '@/hooks/use-settings';
import { locales as localesData } from '@/locales';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
// import { useRevalidator } from 'react-router';
import { m } from '@/paraglide/messages';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import * as z from 'zod';
import { useCallback } from 'react';

const TimezoneSelect = memo(
  ({ field }: { field: ControllerRenderProps<z.infer<typeof userSettingsSchema>, 'timezone'> }) => {
    const [open, setOpen] = useState(false);
    const [timezoneSearch, setTimezoneSearch] = useState('');

    const timezones = useMemo(() => Intl.supportedValuesOf('timeZone'), []);

    const filteredTimezones = useMemo(() => {
      if (!timezoneSearch) return timezones;
      return timezones.filter((timezone) =>
        timezone.toLowerCase().includes(timezoneSearch.toLowerCase()),
      );
    }, [timezones, timezoneSearch]);

    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <FormControl>
            <Button
              variant="outline"
              role="combobox"
              aria-expanded={open}
              className="flex h-9! w-full items-center justify-start rounded-md hover:bg-transparent"
            >
              <MailIcon name="clock" />
              <span className="truncate">{field.value}</span>
            </Button>
          </FormControl>
        </PopoverTrigger>
        <PopoverContent className="w-[min(300px,calc(100vw-2rem))] p-0" align="start">
          <div className="px-3 py-2">
            <input
              className="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring flex h-9 w-full rounded-md border px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium focus-visible:outline-none focus-visible:ring-1 disabled:cursor-not-allowed disabled:opacity-50"
              placeholder={m['pages.settings.general.selectTimezone']()}
              value={timezoneSearch}
              onChange={(e) => setTimezoneSearch(e.target.value)}
            />
          </div>
          <ScrollArea className="h-[300px]">
            <div className="p-1">
              {filteredTimezones.length === 0 && (
                <div className="text-muted-foreground p-2 text-center text-sm">
                  {m['pages.settings.general.noResultsFound']()}
                </div>
              )}
              {filteredTimezones.map((timezone) => (
                <button
                  type="button"
                  key={timezone}
                  className={cn(
                    'relative flex w-full cursor-pointer select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none',
                    field.value === timezone
                      ? 'bg-accent text-accent-foreground'
                      : 'hover:bg-accent hover:text-accent-foreground',
                  )}
                  onClick={() => {
                    field.onChange(timezone);
                    setOpen(false);
                  }}
                >
                  {timezone}
                </button>
              ))}
            </div>
          </ScrollArea>
        </PopoverContent>
      </Popover>
    );
  },
);

TimezoneSelect.displayName = 'TimezoneSelect';

export default function GeneralPage() {
  const [isSaving, setIsSaving] = useState(false);
  const locale = getLocale();

  const { data, refetch: refetchSettings } = useSettings();
  const { data: aliases } = useEmailAliases();
  const sender = aliases?.find((alias) => alias.primary);
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { mutateAsync: saveUserSettings } = useMutation(trpc.settings.save.mutationOptions());
  //   const { mutateAsync: setLocaleCookie } = useMutation(
  //     trpc.cookiePreferences.setLocaleCookie.mutationOptions(),
  //   );
  //   const { revalidate } = useRevalidator();

  const form = useForm<z.infer<typeof userSettingsSchema>>({
    resolver: zodResolver(userSettingsSchema),
    defaultValues: {
      language: locale,
      timezone: getBrowserTimezone(),
      dynamicContent: false,
      customPrompt: '',
      zeroSignature: true,
      defaultEmailAlias: '',
      senderDisplayName: '',
      animations: false,
    },
  });

  useEffect(() => {
    if (data?.settings) {
      form.reset(data.settings);
      setLocale(data.settings.language as any);
    }
  }, [form, data?.settings]);

  useEffect(() => {
    if (
      data?.settings &&
      sender &&
      !data.settings.defaultEmailAlias &&
      !form.getValues('defaultEmailAlias')
    ) {
      form.setValue('defaultEmailAlias', sender.email);
    }
  }, [sender, data?.settings, form]);

  async function onSubmit(values: z.infer<typeof userSettingsSchema>) {
    setIsSaving(true);
    const saved = data?.settings ? { ...data.settings } : undefined;
    const patch: Partial<typeof values> = { ...values };
    if (!form.getFieldState('senderDisplayName').isDirty) {
      delete patch.senderDisplayName;
    }

    try {
      queryClient.setQueryData(trpc.settings.get.queryKey(), (updater) => {
        if (!updater) return;
        return { settings: { ...updater.settings, ...patch } };
      });
      await saveUserSettings(patch);
      await Promise.all([
        refetchSettings(),
        queryClient.invalidateQueries({ queryKey: trpc.mail.getEmailAliases.queryKey() }),
      ]);

      toast.success(m['common.settings.saved']());
    } catch (error) {
      console.error(error);
      toast.error(m['common.settings.failedToSave']());
      queryClient.setQueryData(trpc.settings.get.queryKey(), (updater) => {
        if (!updater) return;
        return saved ? { settings: { ...updater.settings, ...saved } } : updater;
      });
    } finally {
      setIsSaving(false);
    }
  }

  const renderLanguageField = useCallback(
    ({ field }: { field: any }) => (
      <FormItem className="min-w-0">
        <FormLabel className="block text-sm font-medium leading-5">
          {m['pages.settings.general.language']()}
        </FormLabel>
        <Select onValueChange={field.onChange} value={field.value}>
          <FormControl>
            <SelectTrigger className="flex w-full flex-row justify-start gap-2 hover:bg-transparent">
              <MailIcon name="globe" />
              <SelectValue placeholder={m['pages.settings.general.selectLanguage']()} />
            </SelectTrigger>
          </FormControl>
          <SelectContent>
            {locales.map((locale) => (
              <SelectItem key={locale} value={locale}>
                {localesData[locale as keyof typeof localesData]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormItem>
    ),
    [],
  );

  const renderTimezoneField = useCallback(
    ({ field }: { field: any }) => (
      <FormItem className="min-w-0">
        <FormLabel className="block text-sm font-medium leading-5">
          {m['pages.settings.general.timezone']()}
        </FormLabel>
        <TimezoneSelect field={field} />
      </FormItem>
    ),
    [],
  );

  const renderDefaultEmailAliasField = useCallback(
    ({ field }: { field: any }) => (
      <FormItem className="min-w-0">
        <FormLabel className="flex items-center gap-1 font-medium leading-5">
          {m['pages.settings.general.defaultEmailAlias']()}{' '}
          <Tooltip>
            <TooltipTrigger asChild>
              <InfoIcon className="h-[1em] w-[1em]" />
            </TooltipTrigger>
            <TooltipContent>{m['pages.settings.general.defaultEmailDescription']()}</TooltipContent>
          </Tooltip>
        </FormLabel>
        <Select onValueChange={field.onChange} value={field.value || sender?.email || ''}>
          <FormControl>
            <SelectTrigger className="flex w-full flex-row justify-start gap-2 hover:bg-transparent">
              <MailIcon name="mail" />
              <SelectValue placeholder={m['pages.settings.general.selectDefaultEmail']()} />
            </SelectTrigger>
          </FormControl>
          <SelectContent>
            {aliases?.map((alias) => (
              <SelectItem key={alias.email} value={alias.email}>
                <div className="flex flex-row items-center gap-1">
                  <span className="text-sm">
                    {alias.name ? `${alias.name} <${alias.email}>` : alias.email}
                  </span>
                  {alias.primary && (
                    <span className="text-muted-foreground text-xs">(Primary)</span>
                  )}
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormItem>
    ),
    [aliases, sender?.email],
  );

  const preferences = [
    [
      'autoRead',
      m['pages.settings.general.autoRead'](),
      m['pages.settings.general.autoReadDescription'](),
    ],
    [
      'undoSendEnabled',
      m['pages.settings.general.undoSendEnabled'](),
      m['pages.settings.general.undoSendEnabledDescription'](),
    ],
    [
      'animations',
      m['pages.settings.general.animations'](),
      m['pages.settings.general.animationsDescription'](),
    ],
  ] as const;

  return (
    <div className="min-w-0">
      <SettingsCard
        title={m['pages.settings.general.title']()}
        description={m['pages.settings.general.description']()}
        footer={
          <Button type="submit" form="general-form" disabled={isSaving || !form.formState.isDirty}>
            {isSaving ? m['common.actions.saving']() : m['common.actions.saveChanges']()}
          </Button>
        }
      >
        <Form {...form}>
          <form id="general-form" onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
            {sender && (
              <FormField
                control={form.control}
                name="senderDisplayName"
                render={({ field }) => (
                  <FormItem className="min-w-0">
                    <FormLabel className="block leading-5">
                      {m['pages.settings.general.senderDisplayName']()}
                    </FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        value={field.value ?? ''}
                        disabled={!data?.settings}
                        maxLength={128}
                        placeholder={sender.email}
                      />
                    </FormControl>
                    <FormDescription className="text-[13px] leading-relaxed">
                      {m['pages.settings.general.senderDisplayNameHint']()}
                    </FormDescription>
                    <div className="flex items-center gap-3 pt-2">
                      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-[#d6e1fb] text-[#375489]">
                        <MailIcon name="mail" className="size-5" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate font-medium">
                          {field.value?.trim() || sender.email}
                        </p>
                        {field.value?.trim() && (
                          <p className="truncate text-xs text-muted-foreground">{sender.email}</p>
                        )}
                      </div>
                    </div>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            <div
              className={cn(
                'grid gap-4 @lg:grid-cols-2',
                aliases && aliases.length > 1 && '@2xl:grid-cols-[1fr_1fr_1.4fr]',
              )}
            >
              <FormField control={form.control} name="language" render={renderLanguageField} />
              <FormField control={form.control} name="timezone" render={renderTimezoneField} />
              {aliases && aliases.length > 1 && (
                <FormField
                  control={form.control}
                  name="defaultEmailAlias"
                  render={renderDefaultEmailAliasField}
                />
              )}
            </div>

            <div className="divide-y divide-border/60 border-t border-border/60">
              {preferences.map(([name, label, help]) => (
                <FormField
                  key={name}
                  control={form.control}
                  name={name}
                  render={({ field }) => (
                    <FormItem className="flex items-center justify-between gap-6 space-y-0 py-4 last:pb-0">
                      <div className="space-y-1">
                        <FormLabel className="block leading-5">{label}</FormLabel>
                        <FormDescription className="text-[13px] leading-relaxed">
                          {help}
                        </FormDescription>
                      </div>
                      <FormControl>
                        <Switch checked={field.value} onCheckedChange={field.onChange} />
                      </FormControl>
                    </FormItem>
                  )}
                />
              ))}
            </div>
          </form>
        </Form>
      </SettingsCard>
    </div>
  );
}
