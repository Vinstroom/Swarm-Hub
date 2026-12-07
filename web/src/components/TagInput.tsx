import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type Tag } from '../lib/api.ts';
import { TagChip, cx } from './ui.tsx';

/** Chips de tags con autocompletado. Enter, coma o espacio confirman. */
export function TagInput({ value, onChange, placeholder }: { value: string[]; onChange: (tags: string[]) => void; placeholder?: string }) {
  const [draft, setDraft] = useState('');
  const listId = useId();
  const { data: tags = [] } = useQuery({ queryKey: ['tags'], queryFn: () => api.get<Tag[]>('/tags') });
  const colors = new Map(tags.map((t) => [t.name.toLowerCase(), t.color]));

  const commit = (raw: string) => {
    const parts = raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const lower = new Set(value.map((v) => v.toLowerCase()));
    const canonical = (p: string) => tags.find((t) => t.name.toLowerCase() === p.toLowerCase())?.name ?? p;
    onChange([...value, ...parts.filter((p) => !lower.has(p.toLowerCase())).map(canonical)]);
    setDraft('');
  };

  return (
    <div
      className={cx(
        'flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-1.5 py-1 focus-within:border-emerald-500',
      )}
    >
      {value.map((t) => (
        <TagChip key={t} name={t} color={colors.get(t.toLowerCase())} onRemove={() => onChange(value.filter((x) => x !== t))} />
      ))}
      <input
        list={listId}
        value={draft}
        placeholder={value.length ? '' : (placeholder ?? 'qa, geo:es, android…')}
        onChange={(e) => {
          const v = e.target.value;
          if (/[\s,]$/.test(v)) commit(v);
          else setDraft(v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit(draft);
          } else if (e.key === 'Backspace' && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={() => commit(draft)}
        className="min-w-24 flex-1 bg-transparent px-1 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
      />
      <datalist id={listId}>
        {tags.map((t) => (
          <option key={t.id} value={t.name} />
        ))}
      </datalist>
    </div>
  );
}
