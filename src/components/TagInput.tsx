import React, { useMemo, useRef, useState, useEffect } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { TagItem } from '../types';

interface TagInputProps {
  value: string;
  onChange: (value: string) => void;
  suggestions: TagItem[];
  placeholder?: string;
}

const DEFAULT_COLOR = '#60a5fa';

export function tagNamesFromInput(value: string): string[] {
  return value
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

export const TagInput: React.FC<TagInputProps> = ({
  value,
  onChange,
  suggestions,
  placeholder = 'Select tags',
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(() => new Set(tagNamesFromInput(value)), [value]);
  const selectedList = useMemo(() => tagNamesFromInput(value), [value]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return suggestions;
    return suggestions.filter(
      (tag) =>
        tag.name.toLowerCase().includes(needle) ||
        tag.description?.toLowerCase().includes(needle),
    );
  }, [suggestions, query]);

  const toggle = (name: string) => {
    const next = tagNamesFromInput(value);
    const index = next.findIndex((entry) => entry.toLowerCase() === name.toLowerCase());
    if (index >= 0) next.splice(index, 1);
    else next.push(name);
    onChange(next.join(', '));
  };

  const removeTag = (name: string) => {
    const next = tagNamesFromInput(value).filter((entry) => entry !== name.toLowerCase());
    onChange(next.join(', '));
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 bg-[#131317] border border-[#343444] rounded-lg px-3 py-2 text-xs text-white hover:border-neutral-500 focus:outline-none focus:border-blue-500 transition-colors"
      >
        <span className="flex flex-wrap items-center gap-1 min-w-0">
          {selectedList.length === 0 ? (
            <span className="text-neutral-600">{placeholder}</span>
          ) : (
            selectedList.map((name) => {
              const tag = suggestions.find((s) => s.name.toLowerCase() === name);
              const color = tag?.color || DEFAULT_COLOR;
              return (
                <span
                  key={name}
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-600/20 border border-blue-500/40 text-[10px] text-blue-200"
                >
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: color }}
                  />
                  #{name}
                  <span
                    role="button"
                    tabIndex={0}
                    aria-label={`Remove ${name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      removeTag(name);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.stopPropagation();
                        removeTag(name);
                      }
                    }}
                    className="ml-0.5 text-blue-300 hover:text-white cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </span>
                </span>
              );
            })
          )}
        </span>
        <span className="flex items-center gap-1.5 shrink-0 text-neutral-500">
          {selectedList.length > 0 && (
            <span className="font-mono text-[10px]">{selectedList.length}</span>
          )}
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>

      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-lg border border-[#343444] bg-[#16161c] shadow-xl shadow-black/40 overflow-hidden">
          <div className="flex items-center gap-2 border-b border-[#2a2a35] px-3 py-2">
            <Search className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search tags..."
              autoFocus
              className="flex-1 bg-transparent text-xs text-white placeholder-neutral-600 focus:outline-none"
            />
          </div>
          <div className="max-h-48 overflow-y-auto divide-y divide-[#22222c]" role="listbox" aria-multiselectable="true">
            {filtered.length === 0 ? (
              <div className="px-3 py-4 text-center text-[11px] text-neutral-500">
                No tags match.
              </div>
            ) : (
              filtered.map((tag) => {
                const active = selected.has(tag.name.toLowerCase());
                const color = tag.color || DEFAULT_COLOR;
                return (
                  <button
                    key={tag.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onClick={() => toggle(tag.name)}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors ${
                      active ? 'bg-blue-600/10 text-blue-200' : 'text-neutral-300 hover:bg-white/[0.03]'
                    }`}
                  >
                    <span
                      className={`w-3.5 h-3.5 rounded border shrink-0 flex items-center justify-center ${
                        active ? 'bg-blue-600 border-blue-500' : 'border-[#3a3a48]'
                      }`}
                    >
                      {active && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                    </span>
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: color }}
                    />
                    <span className="min-w-0 flex-1 truncate">#{tag.name}</span>
                    {tag.description && (
                      <span className="text-[10px] text-neutral-600 truncate max-w-[40%]">
                        {tag.description}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};