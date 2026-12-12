'use client';

import { X } from 'lucide-react';
import { MailIcon } from '@/components/icons/mail-icons';
import { useState, useRef, useMemo, useImperativeHandle, useId, type Ref } from 'react';
import { useController, type Control } from 'react-hook-form';
import { useTRPC } from '@/providers/query-provider';
import { useQuery } from '@tanstack/react-query';
import { useDebounce } from '@/hooks/use-debounce';
import { cn } from '@/lib/utils';
import { recipientAddresses } from '@/lib/recipient-addresses';
import { m } from '@/paraglide/messages';
import { Avatar, AvatarFallback } from './avatar';

interface RecipientSuggestion {
  email: string;
  name?: string | null;
  displayText: string;
}

const isValidRecipientSuggestion = (item: unknown): item is RecipientSuggestion => {
  if (typeof item !== 'object' || item === null) return false;
  
  const obj = item as Record<string, unknown>;
  
  if (!('email' in obj) || !('displayText' in obj)) return false;
  
  const email = obj.email;
  const displayText = obj.displayText;
  const name = obj.name;
  
  if (typeof email !== 'string' || typeof displayText !== 'string') {
    return false;
  }
  
  if (name !== undefined && name !== null && typeof name !== 'string') {
    return false;
  }
  
  return true;
};

const validateSuggestions = (data: unknown): RecipientSuggestion[] => {
  if (!Array.isArray(data)) {
    if (data !== undefined && data !== null) {
      console.warn('Expected array for recipient suggestions, got:', typeof data);
    }
    return [];
  }
  
  const valid = data.filter(isValidRecipientSuggestion);
  const invalid = data.length - valid.length;
  
  if (invalid > 0) {
    console.warn(`Filtered out ${invalid} invalid recipient suggestions`);
  }
  
  return valid;
};

export interface RecipientField {
  commit: () => boolean;
}

interface RecipientAutosuggestProps {
  ref?: Ref<RecipientField>;
  control: Control<any>;
  name: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}

export function RecipientAutosuggest({
  ref,
  control,
  name,
  placeholder = 'Enter email',
  className,
  disabled = false,
}: RecipientAutosuggestProps) {

  const {
    field: { value, onChange: onRecipientsChange, onBlur },
  } = useController({
    control,
    name,
    defaultValue: [],
  });

  const recipients: string[] = value ?? [];
  const [inputValue, setInputValue] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const suggestionId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [isComposing, setIsComposing] = useState(false);
  
  const inputDomRef = useRef<HTMLInputElement>(null);

  const debouncedSetQuery = useDebounce((query: string) => {
    setDebouncedQuery(query);
  }, 300);

  const [debouncedQuery, setDebouncedQuery] = useState('');

  const trpc = useTRPC();
  const { data: allSuggestions = [], isLoading } = useQuery({
    ...trpc.mail.suggestRecipients.queryOptions({
      query: debouncedQuery,
      limit: 10,
    }),
    enabled: debouncedQuery.trim().length > 0 && !isComposing,
  });

  const filteredSuggestions = useMemo(() => {
    const validatedSuggestions = validateSuggestions(allSuggestions);
    return validatedSuggestions.filter((suggestion) => 
      !recipients.includes(suggestion.email)
    );
  }, [allSuggestions, recipients]);

  function finish() {
    setInputValue('');
    setEditing(null);
    setInvalid(false);
    setIsOpen(false);
    setSelectedIndex(-1);
    debouncedSetQuery('');
  }

  function commit(text = inputValue) {
    if (isComposing) return false;
    if (text.trim() || editing !== null) {
      const addresses = recipientAddresses(text);
      if (text.trim() && !addresses.length) {
        setInvalid(true);
        setIsOpen(false);
        return false;
      }
      // Replace an edited chip in its original position. Keep the original until
      // the replacement is valid so Escape can restore it.
      const next = editing === null ? [...recipients, ...addresses]
        : recipients.flatMap(address => address === editing ? addresses : [address]);
      onRecipientsChange([...new Set(next)]);
    }
    finish();
    return true;
  }

  useImperativeHandle(ref, () => ({
    commit: () => {
      const valid = commit();
      if (!valid) inputDomRef.current?.focus();
      return valid;
    },
  }));

  function startEditing(email: string) {
    if (inputValue.trim() && !commit()) {
      inputDomRef.current?.focus();
      return;
    }
    setEditing(email);
    setInputValue(email);
    setInvalid(false);
    setIsOpen(false);
    inputDomRef.current?.focus();
    requestAnimationFrame(() => inputDomRef.current?.select());
  }

  function removeRecipient(index: number) {
    onRecipientsChange(recipients.filter((_, i) => i !== index));
  }

  function handleInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const text = e.target.value;
    setInputValue(text);
    setInvalid(false);
    setSelectedIndex(-1);
    debouncedSetQuery(text);
    setIsOpen(text.trim().length > 0);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (isComposing || e.nativeEvent.isComposing) return;

    switch (e.key) {
      case 'Enter':
        e.preventDefault();
        commit(isOpen ? filteredSuggestions[selectedIndex]?.email ?? inputValue : inputValue);
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        if (!isOpen || !filteredSuggestions.length) break;
        e.preventDefault();
        setSelectedIndex(e.key === 'ArrowDown'
          ? (selectedIndex + 1) % filteredSuggestions.length
          : selectedIndex <= 0 ? filteredSuggestions.length - 1 : selectedIndex - 1);
        break;
      case 'Escape':
        if (editing !== null || invalid) finish();
        setIsOpen(false);
        setSelectedIndex(-1);
        break;
      case 'Backspace':
        if (!inputValue && editing === null && recipients.length) removeRecipient(recipients.length - 1);
        break;
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text');
    const input = e.currentTarget;
    // Partial addresses use the browser’s normal paste at the caret.
    if (inputValue && (input.selectionStart !== 0 || input.selectionEnd !== inputValue.length)) return;
    if (!recipientAddresses(text).length) return;
    e.preventDefault();
    commit(text);
  }

  return (
    <div className={cn('relative w-full', className)}>
      <div className="flex flex-wrap items-center gap-2 min-h-[32px]">
        {recipients.map((email, index) => email !== editing && (
          <div
            key={`recipient-${email}-${index}`}
            className="flex items-center gap-1 rounded-full border px-2 py-0.5"
          >
            <button type="button" disabled={disabled} onClick={() => startEditing(email)}
              aria-label={`Edit ${email}`} title={`Edit ${email}`}
              className="flex items-center gap-1 rounded-full py-0.5 text-sm text-black hover:underline dark:text-white">
              <Avatar className="h-5 w-5">
                <AvatarFallback className="bg-offsetLight text-muted-foreground rounded-full text-xs font-bold dark:bg-[#373737] dark:text-[#9B9B9B]">
                  {email.charAt(0).toUpperCase()}
                </AvatarFallback>
              </Avatar>
              {email}
              <MailIcon name="pen" className="size-4 text-muted-foreground" />
            </button>
            <button
              type="button"
              aria-label={`${m['common.actions.remove']()} ${email}`}
              onClick={() => removeRecipient(index)}
              className="text-white/50 hover:text-white/90"
              disabled={disabled}
            >
              <X className="mt-0.5 h-3.5 w-3.5 fill-black dark:fill-[#9A9A9A]" />
            </button>
          </div>
        ))}
        <input
          ref={inputDomRef}
          type="text"
          inputMode="email"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          aria-label={editing ? `Edit ${editing}` : placeholder}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? suggestionId + '-error' : undefined}
          data-recipient-editing={editing !== null || isOpen || invalid ? '' : undefined}
          value={inputValue}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onBlur={() => {
            setIsOpen(false);
            commit();
            onBlur();
          }}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          placeholder={recipients.length === 0 ? placeholder : ''}
          className="h-6 min-w-24 flex-1 bg-transparent text-sm font-normal leading-normal text-black placeholder:text-[#797979] focus:outline-none dark:text-white"
          disabled={disabled}
        />
      </div>

      {invalid && <p id={suggestionId + '-error'} role="status" className="text-xs text-destructive">{m['pages.createEmail.invalidEmail']()}</p>}
      {isOpen && (filteredSuggestions.length > 0 || isLoading) && (
        <div
          className="absolute top-full left-0 right-0 z-50 mt-1 max-h-60 overflow-auto rounded-md border bg-popover p-1 shadow-md animate-in fade-in-0 zoom-in-95"
          id={suggestionId}
          role="listbox"
        >
          {isLoading && (
            <div className="px-2 py-1.5 text-sm text-muted-foreground">
              Loading suggestions...
            </div>
          )}
          {!isLoading && filteredSuggestions.length === 0 && debouncedQuery.trim().length > 0 && (
            <div className="px-2 py-1.5 text-sm text-muted-foreground">No suggestions</div>
          )}
          {filteredSuggestions.map((suggestion: RecipientSuggestion, index: number) => (
            <button
              key={suggestion.email}
              type="button"
              tabIndex={-1}
              onMouseDown={event => event.preventDefault()}
              onClick={() => commit(suggestion.email)}
              className={cn(
                'w-full flex items-center gap-2 px-2 py-1.5 text-left text-sm rounded-sm transition-colors',
                index === selectedIndex
                  ? 'bg-accent text-accent-foreground'
                  : 'hover:bg-accent hover:text-accent-foreground'
              )}
            >
              <Avatar className="h-6 w-6">
                <AvatarFallback className="text-xs font-bold">
                  {suggestion.email.charAt(0).toUpperCase()}
                </AvatarFallback>
              </Avatar>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium truncate">
                  {suggestion.name || suggestion.email}
                </div>
                {suggestion.name && (
                  <div className="text-xs text-muted-foreground truncate">
                    {suggestion.email}
                  </div>
                )}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
