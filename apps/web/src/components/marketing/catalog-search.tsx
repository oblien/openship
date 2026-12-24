"use client";

import { useRef } from "react";
import { Icon } from "@repo/ui/icons";
import { useCopy } from "@/i18n/use-copy";

export function CatalogSearch({
  label,
  placeholder = label,
  value,
  onChange,
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (query: string) => void;
}) {
  const copy = useCopy();
  const input = useRef<HTMLInputElement>(null);

  return (
    <div className="catalog-search">
      <Icon name="search" size={17} aria-hidden="true" />
      <input
        ref={input}
        aria-label={label}
        type="search"
        maxLength={200}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {value && (
        <button
          type="button"
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
          aria-label={copy("Clear search")}
        >
          <Icon name="close" size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
