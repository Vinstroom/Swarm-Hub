import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Profile, type SavedFilter, type Tag } from '../lib/api.ts';
import { CloneDialog } from '../components/CloneDialog.tsx';
import { ProfileEditor, useProxies } from '../components/ProfileEditor.tsx';
import { ProfileLogsModal } from '../components/ProfileLogsModal.tsx';
import { Badge, Button, Empty, ErrorBox, Input, TagChip, cx, timeAgo, useDebounced } from '../components/ui.tsx';

const SYNC_BADGE: Record<Profile['sync_state'], { tone: 'green' | 'amber' | 'red' | 'neutral'; label: string }> = {
  synced: { tone: 'green', label: 'sincronizado' },
  pending_create: { tone: 'amber', label: 'creando…' },
  pending_update: { tone: 'amber', label: 'actualizando…' },
  pending_delete: { tone: 'amber', label: 'borrando…' },
  error: { tone: 'red', label: 'error' },
  orphaned: { tone: 'red', label: 'huérfano' },
};

export function ProfilesPage({ onLaunchSelection }: { onLaunchSelection: (filter: unknown, label: string) => void }) {
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounced(query, 250);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Profile | null | 'new'>(null);
  const [cloning, setCloning] = useState<Profile | null>(null);
  const [logsFor, setLogsFor] = useState<Profile | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const profilesQ = useQuery({
    queryKey: ['profiles', debouncedQuery],
    queryFn: () => api.get<{ total: number; items: Profile[] }>(`/profiles?q=${encodeURIComponent(debouncedQuery)}`),
    placeholderData: keepPreviousData,
    retry: (n, err) => !(err instanceof ApiError && err.status === 400) && n < 2,
  });
  const tagsQ = useQuery({ queryKey: ['tags'], queryFn: () => api.get<Tag[]>('/tags') });
  const filtersQ = useQuery({ queryKey: ['filters'], queryFn: () => api.get<SavedFilter[]>('/filters') });
  const { data: proxies = [] } = useProxies();
  const proxyName = useMemo(() => new Map(proxies.map((p) => [p.id, p.name])), [proxies]);
  const tagColor = useMemo(() => new Map((tagsQ.data ?? []).map((t) => [t.name.toLowerCase(), t.color])), [tagsQ.data]);

  const items = profilesQ.data?.items ?? [];
  const filterError = profilesQ.error instanceof ApiError && profilesQ.error.status === 400 ? profilesQ.error.message : null;
  const visibleSelected = items.filter((p) => selected.has(p.id));
  const allVisibleSelected = items.length > 0 && visibleSelected.length === items.length;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['profiles'] });
    void qc.invalidateQueries({ queryKey: ['tags'] });
    void qc.invalidateQueries({ queryKey: ['sessions'] });
  };
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setActionError(null),
    onError: setActionError,
    onSettled: refresh,
  });

  const appendToQuery = (term: string) => setQuery((q) => (q.trim() ? `${q.trim()} ${term}` : term));

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const bulkTag = (mode: 'add' | 'remove') => {
    const raw = window.prompt(mode === 'add' ? 'Tags a añadir (separados por espacio)' : 'Tags a quitar (separados por espacio)');
    const tags = raw?.split(/[\s,]+/).filter(Boolean);
    if (!tags?.length) return;
    run.mutate(() =>
      api.post('/profiles/bulk', { ids: [...selected], [mode === 'add' ? 'add_tags' : 'remove_tags']: tags }),
    );
  };

  return (
    <div className="flex gap-5">
      {/* --- Sidebar: tags y filtros guardados --- */}
      <aside className="hidden w-56 shrink-0 lg:block">
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Tags</h3>
        <p className="mb-2 text-[11px] text-zinc-600">Clic: incluir · Alt+clic: excluir</p>
        <div className="flex max-h-[45vh] flex-col gap-0.5 overflow-y-auto pr-1">
          {(tagsQ.data ?? []).map((t) => (
            <button
              key={t.id}
              onClick={(e) => appendToQuery(e.altKey ? `-${t.name}` : t.name)}
              className="flex items-center justify-between rounded px-2 py-1 text-left font-mono text-xs text-zinc-300 hover:bg-zinc-800"
            >
              <span className="flex items-center gap-1.5 truncate">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: t.color ?? '#71717a' }} />
                {t.name}
              </span>
              <span className="text-zinc-600">{t.profile_count}</span>
            </button>
          ))}
          {tagsQ.data?.length === 0 && <span className="px-2 text-xs text-zinc-600">Sin tags todavía</span>}
        </div>

        <h3 className="mt-5 mb-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Filtros guardados</h3>
        <div className="flex flex-col gap-0.5">
          {(filtersQ.data ?? []).map((f) => (
            <div key={f.id} className="group flex items-center justify-between rounded px-2 py-1 hover:bg-zinc-800">
              <button className="truncate text-left text-xs text-zinc-300" title={f.query} onClick={() => setQuery(f.query)}>
                {f.name}
              </button>
              <button
                className="hidden text-xs text-zinc-600 group-hover:block hover:text-red-400"
                onClick={() => run.mutate(() => api.del(`/filters/${f.id}`).then(() => qc.invalidateQueries({ queryKey: ['filters'] })))}
              >
                ✕
              </button>
            </div>
          ))}
          <Button
            size="sm"
            variant="ghost"
            className="justify-start"
            disabled={!query.trim() || !!filterError}
            onClick={() => {
              const name = window.prompt('Nombre del filtro', query);
              if (name) run.mutate(() => api.post('/filters', { name, query }).then(() => qc.invalidateQueries({ queryKey: ['filters'] })));
            }}
          >
            + Guardar filtro actual
          </Button>
        </div>
      </aside>

      {/* --- Contenido --- */}
      <section className="min-w-0 flex-1">
        <div className="mb-3 flex flex-wrap items-start gap-2">
          <div className="min-w-64 flex-1">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder='Filtrar: qa geo:es (android OR ios) -banned "checkout" is:running'
              className={cx('font-mono text-xs', filterError && 'border-red-700 focus:border-red-500')}
            />
            <div className="mt-1 h-4 text-[11px]">
              {filterError ? (
                <span className="text-red-400">{filterError}</span>
              ) : (
                <span className="text-zinc-600">
                  {profilesQ.data ? `${profilesQ.data.total} perfiles` : '…'} · AND implícito · OR · -excluir · ns:* · "texto en persona" · is:running|stopped|error
                </span>
              )}
            </div>
          </div>
          <Button variant="primary" onClick={() => setEditing('new')}>
            + Nuevo perfil
          </Button>
        </div>

        {selected.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/30 px-3 py-2 text-sm">
            <span className="mr-2 text-emerald-300">{selected.size} seleccionados</span>
            <Button size="sm" onClick={() => bulkTag('add')}>
              + Tag
            </Button>
            <Button size="sm" onClick={() => bulkTag('remove')}>
              − Tag
            </Button>
            <Button size="sm" variant="primary" onClick={() => onLaunchSelection({ ids: [...selected] }, `${selected.size} perfiles seleccionados`)}>
              Lanzar en lote…
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                if (window.confirm(`¿Eliminar ${selected.size} perfiles? Donut los moverá a su papelera.`)) {
                  run.mutate(() => api.post('/profiles/bulk', { ids: [...selected], delete: true }).then(() => setSelected(new Set())));
                }
              }}
            >
              Eliminar
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Limpiar
            </Button>
          </div>
        )}

        <div className="mb-3">
          <ErrorBox error={actionError} />
        </div>

        {items.length === 0 && !profilesQ.isLoading ? (
          <Empty>
            {query ? 'Ningún perfil coincide con el filtro.' : 'Todavía no hay perfiles. Crea uno o abre Donut para importar los existentes.'}
          </Empty>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-zinc-800">
            <table className="w-full text-sm">
              <thead className="bg-zinc-900 text-left text-xs text-zinc-500">
                <tr>
                  <th className="w-8 px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label="Seleccionar todos"
                      className="accent-emerald-500"
                      checked={allVisibleSelected}
                      onChange={() =>
                        setSelected((s) => {
                          const n = new Set(s);
                          for (const p of items) {
                            if (allVisibleSelected) n.delete(p.id);
                            else n.add(p.id);
                          }
                          return n;
                        })
                      }
                    />
                  </th>
                  <th className="px-3 py-2 font-medium">Perfil</th>
                  <th className="px-3 py-2 font-medium">Tags</th>
                  <th className="px-3 py-2 font-medium">SO · Proxy</th>
                  <th className="px-3 py-2 font-medium">Estado</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {items.map((p) => {
                  const sync = SYNC_BADGE[p.sync_state];
                  const open = !!p.session;
                  return (
                    <tr key={p.id} className={cx('hover:bg-zinc-900/60', selected.has(p.id) && 'bg-emerald-950/20')}>
                      <td className="px-3 py-2">
                        <input type="checkbox" aria-label={`Seleccionar ${p.name}`} className="accent-emerald-500" checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                      </td>
                      <td className="px-3 py-2">
                        <button className="text-left font-medium text-zinc-100 hover:text-emerald-300" onClick={() => setEditing(p)}>
                          {p.name}
                        </button>
                        <div className="max-w-xs truncate text-xs text-zinc-500" title={p.persona_config}>
                          {p.description || p.persona_config.split('\n')[0] || '—'}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex max-w-sm flex-wrap gap-1">
                          {p.tags.map((t) => (
                            <TagChip key={t} name={t} color={tagColor.get(t.toLowerCase())} onClick={(e) => appendToQuery(e.altKey ? `-${t}` : t)} />
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-xs text-zinc-400">
                        <div>{p.engine.os ?? '—'}</div>
                        <div className="truncate text-zinc-500">{p.engine.proxy_id ? (proxyName.get(p.engine.proxy_id) ?? p.engine.proxy_id) : 'sin proxy'}</div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge tone={sync.tone} title={p.sync_error ?? undefined}>
                            {sync.label}
                            {p.sync_error && p.sync_state !== 'error' ? ' ⚠' : ''}
                          </Badge>
                          {open ? (
                            <Badge tone="blue">abierto :{p.session!.cdp_port}</Badge>
                          ) : p.engine.running_in_donut ? (
                            <Badge tone="violet" title="Abierto desde Donut. Pulsa Abrir para registrarlo en el Hub.">
                              abierto en Donut
                            </Badge>
                          ) : null}
                        </div>
                        <div className="mt-0.5 text-[11px] text-zinc-600">{p.last_launched_at ? `usado ${timeAgo(p.last_launched_at)}` : ''}</div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex justify-end gap-1">
                          {open ? (
                            <Button size="sm" onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/stop`))}>
                              ■ Cerrar
                            </Button>
                          ) : (
                            <Button size="sm" disabled={!p.donut_id} onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/launch`, {}))}>
                              ▶ Abrir
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => setLogsFor(p)}>
                            Logs{p.log_count ? ` (${p.log_count})` : ''}
                          </Button>
                          <Button size="sm" variant="ghost" disabled={!p.donut_id} onClick={() => setCloning(p)}>
                            Clonar
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="hover:text-red-400"
                            onClick={() => {
                              if (window.confirm(`¿Eliminar "${p.name}"? Donut lo moverá a su papelera.`)) run.mutate(() => api.del(`/profiles/${p.id}`));
                            }}
                          >
                            Eliminar
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editing && (
        <ProfileEditor
          profile={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onOpenLogs={(p) => setLogsFor(p)}
        />
      )}
      {cloning && <CloneDialog profile={cloning} onClose={() => setCloning(null)} />}
      {logsFor && <ProfileLogsModal profile={logsFor} onClose={() => setLogsFor(null)} />}
    </div>
  );
}
