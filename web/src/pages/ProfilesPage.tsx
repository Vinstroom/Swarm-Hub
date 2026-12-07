import { useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { BookmarkPlus, CopyPlus, MessageSquareText, Pencil, Play, Plus, Rocket, Search, Square, Tag as TagIcon, Trash2, Users, X } from 'lucide-react';
import { api, ApiError, type Profile, type SavedFilter, type Tag } from '../lib/api.ts';
import { CloneDialog } from '../components/CloneDialog.tsx';
import { useDialogs } from '../components/dialogs.tsx';
import { ProfileEditor, useProxies } from '../components/ProfileEditor.tsx';
import { OS_LABEL, ProfileState } from '../components/profile.tsx';
import { plural } from '../lib/format.ts';
import { Button, Empty, ErrorBox, ErrorState, IconButton, Input, LoadingRows, Menu, PageHeader, TagChip, cx, timeAgo, useDebounced, useTitle } from '../components/ui.tsx';

export function ProfilesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { confirm, prompt } = useDialogs();
  useTitle('Perfiles');
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounced(query, 250);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [cloning, setCloning] = useState<Profile | null>(null);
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

  const bulkTag = async (mode: 'add' | 'remove') => {
    const raw = await prompt({
      title: mode === 'add' ? `Añadir tags a ${selected.size} perfiles` : `Quitar tags de ${selected.size} perfiles`,
      label: 'Tags',
      hint: 'Separados por espacio o coma.',
      placeholder: 'qa geo:es',
      confirmLabel: mode === 'add' ? 'Añadir' : 'Quitar',
    });
    const tags = raw?.split(/[\s,]+/).filter(Boolean);
    if (!tags?.length) return;
    run.mutate(() => api.post('/profiles/bulk', { ids: [...selected], [mode === 'add' ? 'add_tags' : 'remove_tags']: tags }));
  };

  const removeProfiles = async (ids: string[], label: string) => {
    const ok = await confirm({
      title: `Eliminar ${label}`,
      message: 'Donut los moverá a su papelera. Los mensajes registrados por la IA también se borran.',
      confirmLabel: 'Eliminar',
      danger: true,
    });
    if (!ok) return;
    run.mutate(() =>
      ids.length === 1
        ? api.del(`/profiles/${ids[0]}`)
        : api.post('/profiles/bulk', { ids, delete: true }).then(() => setSelected(new Set())),
    );
  };

  const rowActions = (p: Profile) => (
    <div className="flex items-center justify-end gap-1">
      {p.session ? (
        <Button size="sm" icon={Square} onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/stop`))}>
          Cerrar
        </Button>
      ) : (
        <Button
          size="sm"
          icon={Play}
          disabled={!p.donut_id}
          title={!p.donut_id ? 'Todavía no está creado en Donut' : undefined}
          onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/launch`, {}))}
        >
          Abrir
        </Button>
      )}
      <Menu
        label={`Más acciones para ${p.name}`}
        items={[
          { label: 'Ver mensajes de la IA', icon: MessageSquareText, onSelect: () => navigate(`/perfiles/${p.id}`) },
          { label: 'Editar personalidad', icon: Pencil, onSelect: () => navigate(`/perfiles/${p.id}/personalidad`) },
          { label: 'Clonar', icon: CopyPlus, disabled: !p.donut_id, onSelect: () => setCloning(p) },
          { label: 'Eliminar', icon: Trash2, danger: true, onSelect: () => void removeProfiles([p.id], `«${p.name}»`) },
        ]}
      />
    </div>
  );

  const launchSelection = () =>
    navigate('/navegadores', {
      state: { preset: { filter: { ids: [...selected] }, label: `${selected.size} perfiles seleccionados en Perfiles` } },
    });

  return (
    <>
      <PageHeader
        title="Perfiles"
        description="Cada perfil es un navegador aislado de Donut con su propia personalidad para la IA."
        actions={
          <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
            Nuevo perfil
          </Button>
        }
      />

      <div className="flex gap-8">
        {/* --- Tags y filtros guardados --- */}
        <aside className="hidden w-52 shrink-0 lg:block">
          <h2 className="mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">Tags</h2>
          <div className="flex max-h-[45vh] flex-col gap-0.5 overflow-y-auto pr-1">
            {(tagsQ.data ?? []).map((t) => (
              <button
                key={t.id}
                onClick={(e) => appendToQuery(e.altKey ? `-${t.name}` : t.name)}
                title="Clic para filtrar · Alt+clic para excluir"
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg-muted hover:bg-raised hover:text-fg"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: t.color ?? 'var(--color-fg-subtle)' }} />
                  <span className="truncate">{t.name}</span>
                </span>
                <span className="text-xs text-fg-subtle">{t.profile_count}</span>
              </button>
            ))}
            {tagsQ.data?.length === 0 && <span className="px-2 text-sm text-fg-subtle">Sin tags todavía</span>}
          </div>

          <h2 className="mt-6 mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">Búsquedas guardadas</h2>
          <div className="flex flex-col gap-0.5">
            {(filtersQ.data ?? []).map((f) => (
              <div key={f.id} className="group flex items-center justify-between rounded-md hover:bg-raised">
                <button className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-sm text-fg-muted hover:text-fg" title={f.query} onClick={() => setQuery(f.query)}>
                  {f.name}
                </button>
                <IconButton
                  icon={X}
                  label={`Borrar búsqueda «${f.name}»`}
                  className="invisible h-7 w-7 group-hover:visible"
                  onClick={() => run.mutate(() => api.del(`/filters/${f.id}`).then(() => qc.invalidateQueries({ queryKey: ['filters'] })))}
                />
              </div>
            ))}
            <Button
              size="sm"
              variant="ghost"
              icon={BookmarkPlus}
              className="mt-1 justify-start"
              disabled={!query.trim() || !!filterError}
              onClick={async () => {
                const name = await prompt({ title: 'Guardar búsqueda', label: 'Nombre', defaultValue: query, confirmLabel: 'Guardar' });
                if (name) run.mutate(() => api.post('/filters', { name, query }).then(() => qc.invalidateQueries({ queryKey: ['filters'] })));
              }}
            >
              Guardar búsqueda actual
            </Button>
          </div>
        </aside>

        {/* --- Lista --- */}
        <section className="min-w-0 flex-1">
          <div className="mb-4">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar por nombre, tag o texto de la personalidad"
                aria-label="Buscar perfiles"
                className={cx('pl-9', filterError && 'border-danger focus:border-danger')}
              />
            </div>
            <p className="mt-1.5 text-xs">
              {filterError ? (
                <span className="text-danger">{filterError}</span>
              ) : (
                <span className="text-fg-subtle">
                  {profilesQ.data ? plural(profilesQ.data.total, 'perfil', 'perfiles') : profilesQ.error ? '' : 'Cargando…'}
                  <span className="hidden sm:inline">
                    {' '}
                    · Filtros: <code className="text-fg-muted">geo:es</code>, <code className="text-fg-muted">-baneado</code>, <code className="text-fg-muted">android OR ios</code>,{' '}
                    <code className="text-fg-muted">is:running</code>
                  </span>
                </span>
              )}
            </p>
          </div>

          {selected.size > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-accent/40 bg-accent-soft px-4 py-2.5">
              <span className="mr-2 text-sm font-medium text-fg">{selected.size} seleccionados</span>
              <Button size="sm" icon={Rocket} variant="primary" onClick={launchSelection}>
                Abrir en lote
              </Button>
              <Button size="sm" icon={TagIcon} onClick={() => void bulkTag('add')}>
                Añadir tags
              </Button>
              <Button size="sm" onClick={() => void bulkTag('remove')}>
                Quitar tags
              </Button>
              <Button size="sm" variant="danger" icon={Trash2} onClick={() => void removeProfiles([...selected], `${selected.size} perfiles`)}>
                Eliminar
              </Button>
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelected(new Set())}>
                Quitar selección
              </Button>
            </div>
          )}

          {actionError != null && (
            <div className="mb-4">
              <ErrorBox error={actionError} />
            </div>
          )}

          {profilesQ.isLoading ? (
            <LoadingRows rows={5} label="Cargando perfiles…" />
          ) : profilesQ.error && !filterError && !profilesQ.data ? (
            <ErrorState error={profilesQ.error} onRetry={() => void profilesQ.refetch()} title="No se pudieron cargar los perfiles" />
          ) : items.length === 0 ? (
            query ? (
              <Empty icon={Search} title="Ningún perfil coincide">
                Prueba con otra búsqueda o quita algún filtro.
              </Empty>
            ) : (
              <Empty
                icon={Users}
                title="Todavía no hay perfiles"
                action={
                  <Button variant="primary" icon={Plus} onClick={() => setCreating(true)}>
                    Nuevo perfil
                  </Button>
                }
              >
                Crea uno aquí o abre Donut: los perfiles que ya tengas allí se importan solos.
              </Empty>
            )
          ) : (
            <>
            {/* Móvil: tarjetas */}
            <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface md:hidden" aria-label="Perfiles">
              {items.map((p) => (
                <li key={p.id} className={cx('flex gap-3 px-4 py-3', selected.has(p.id) && 'bg-accent-soft/60')}>
                  <input
                    type="checkbox"
                    aria-label={`Seleccionar ${p.name}`}
                    className="mt-1 h-4 w-4 shrink-0 accent-accent"
                    checked={selected.has(p.id)}
                    onChange={() => toggle(p.id)}
                  />
                  <div className="min-w-0 flex-1">
                    <Link to={`/perfiles/${p.id}`} className="font-medium text-fg hover:text-accent">
                      {p.name}
                    </Link>
                    <p className="truncate text-xs text-fg-subtle">{p.description || p.persona_config.split('\n')[0] || 'Sin personalidad definida'}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <ProfileState p={p} />
                      {p.log_count ? <span className="text-xs text-fg-subtle">{plural(p.log_count, 'mensaje IA', 'mensajes IA')}</span> : null}
                    </div>
                  </div>
                  <div className="shrink-0 self-center">{rowActions(p)}</div>
                </li>
              ))}
            </ul>

            {/* Escritorio: tabla */}
            <div className="hidden overflow-x-auto rounded-lg border border-line bg-surface md:block">
              <table className="w-full text-sm">
                <thead className="border-b border-line text-left text-xs text-fg-subtle">
                  <tr>
                    <th className="w-10 py-3 pl-4">
                      <input
                        type="checkbox"
                        aria-label="Seleccionar todos"
                        className="h-4 w-4 accent-accent"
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
                    <th className="px-3 py-3 font-medium">Perfil</th>
                    <th className="px-3 py-3 font-medium">Tags</th>
                    <th className="px-3 py-3 font-medium">Estado</th>
                    <th className="hidden px-3 py-3 font-medium xl:table-cell">Navegador</th>
                    <th className="px-3 py-3 text-right font-medium whitespace-nowrap">Mensajes IA</th>
                    <th className="py-3 pr-4">
                      <span className="sr-only">Acciones</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {items.map((p) => {
                    return (
                      <tr key={p.id} className={cx('hover:bg-raised/40', selected.has(p.id) && 'bg-accent-soft/60')}>
                        <td className="py-3 pl-4">
                          <input
                            type="checkbox"
                            aria-label={`Seleccionar ${p.name}`}
                            className="h-4 w-4 accent-accent"
                            checked={selected.has(p.id)}
                            onChange={() => toggle(p.id)}
                          />
                        </td>
                        <td className="max-w-xs px-3 py-3">
                          <Link to={`/perfiles/${p.id}`} className="font-medium text-fg hover:text-accent">
                            {p.name}
                          </Link>
                          <div className="truncate text-xs text-fg-subtle" title={p.persona_config}>
                            {p.description || p.persona_config.split('\n')[0] || 'Sin personalidad definida'}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex max-w-xs flex-wrap gap-1">
                            {p.tags.map((t) => (
                              <TagChip key={t} name={t} color={tagColor.get(t.toLowerCase())} onClick={(e) => appendToQuery(e.altKey ? `-${t}` : t)} />
                            ))}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <ProfileState p={p} />
                          {p.last_launched_at && <div className="mt-0.5 text-xs text-fg-subtle">Usado {timeAgo(p.last_launched_at)}</div>}
                        </td>
                        <td className="hidden px-3 py-3 text-xs text-fg-muted xl:table-cell">
                          <div>{p.engine.os ? OS_LABEL[p.engine.os] : '—'}</div>
                          <div className="truncate text-fg-subtle">
                            {p.engine.proxy_id ? (proxyName.get(p.engine.proxy_id) ?? p.engine.proxy_id) : 'Sin proxy'}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right">
                          {p.log_count ? (
                            <Link to={`/perfiles/${p.id}`} className="text-sm text-fg-muted hover:text-accent">
                              {p.log_count.toLocaleString('es')}
                            </Link>
                          ) : (
                            <span className="text-fg-subtle">—</span>
                          )}
                        </td>
                        <td className="py-3 pr-4">{rowActions(p)}                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
        </section>
      </div>

      {creating && <ProfileEditor profile={null} onClose={() => setCreating(false)} onSaved={(p) => navigate(`/perfiles/${p.id}/personalidad`)} />}
      {cloning && <CloneDialog profile={cloning} onClose={() => setCloning(null)} />}
    </>
  );
}
