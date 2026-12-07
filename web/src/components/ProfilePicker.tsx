import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { api, type Profile } from '../lib/api.ts';
import { Button, Input, cx } from './ui.tsx';

export function useAllProfiles() {
  return useQuery({
    queryKey: ['profiles', 'all'],
    queryFn: () => api.get<{ total: number; items: Profile[] }>('/profiles?limit=5000'),
    staleTime: 10_000,
  });
}

/** Lista de perfiles con casillas y búsqueda. */
export function ProfilePicker({
  value,
  onChange,
  maxHeight = 'max-h-72',
}: {
  value: Set<string>;
  onChange: (next: Set<string>) => void;
  maxHeight?: string;
}) {
  const profiles = useAllProfiles();
  const [search, setSearch] = useState('');
  const all = profiles.data?.items ?? [];
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (p) => p.name.toLowerCase().includes(q) || p.tags.some((t) => t.toLowerCase().includes(q)) || p.persona_config.toLowerCase().includes(q),
    );
  }, [all, search]);

  const toggle = (id: string) => {
    const next = new Set(value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  };

  return (
    <div className="rounded-md border border-line">
      <div className="flex items-center gap-2 border-b border-line p-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar perfiles" aria-label="Buscar perfiles" className="h-8 pl-8" />
        </div>
        <Button size="sm" variant="ghost" onClick={() => onChange(new Set([...value, ...visible.map((p) => p.id)]))}>
          Todos
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange(new Set([...value].filter((id) => !visible.some((p) => p.id === id))))}>
          Ninguno
        </Button>
      </div>
      <div className={cx('overflow-y-auto p-1', maxHeight)}>
        {profiles.isLoading ? (
          <p className="px-3 py-6 text-center text-sm text-fg-subtle">Cargando perfiles…</p>
        ) : visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-fg-subtle">
            {all.length === 0 ? 'Todavía no hay perfiles. Créalos en Perfiles.' : 'Ningún perfil coincide con la búsqueda.'}
          </p>
        ) : (
          visible.map((p) => (
            <label key={p.id} className="flex cursor-pointer items-start gap-3 rounded px-2.5 py-2 hover:bg-raised">
              <input type="checkbox" className="mt-0.5 h-4 w-4 accent-accent" checked={value.has(p.id)} onChange={() => toggle(p.id)} />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-sm font-medium text-fg">{p.name}</span>
                  {p.tags.length > 0 && <span className="truncate text-xs text-fg-subtle">{p.tags.join(' · ')}</span>}
                </span>
                <span className="block truncate text-xs text-fg-subtle" title={p.persona_config}>
                  {p.persona_config.trim() ? p.persona_config.split('\n')[0] : 'Sin personalidad definida'}
                </span>
              </span>
            </label>
          ))
        )}
      </div>
      <div className="border-t border-line px-3 py-2 text-xs text-fg-muted">
        {value.size === 0 ? 'Ningún perfil seleccionado' : `${value.size} ${value.size === 1 ? 'perfil seleccionado' : 'perfiles seleccionados'}`}
      </div>
    </div>
  );
}
