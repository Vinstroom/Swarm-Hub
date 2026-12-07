import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, ApiError, type Batch, type Channel, type Profile } from '../lib/api.ts';
import { PLATFORM_LABEL } from '../components/channel.tsx';
import { ChevronRight, Pause, Play, Rocket, Square, Trash2, X } from 'lucide-react';
import { Badge, Button, Checkbox, Empty, ErrorBox, ErrorState, Field, Input, LoadingRows, Segmented, Select, TagChip, cx, timeAgo, useDebounced } from '../components/ui.tsx';

export interface LaunchPreset {
  filter: unknown;
  label: string;
}

const STATUS_TONE: Record<Batch['status'], 'neutral' | 'ok' | 'warn' | 'accent' | 'danger'> = {
  pending: 'neutral',
  running: 'accent',
  paused: 'warn',
  completed: 'ok',
  cancelled: 'danger',
};
const STATUS_LABEL: Record<Batch['status'], string> = {
  pending: 'pendiente',
  running: 'en marcha',
  paused: 'en pausa',
  completed: 'completado',
  cancelled: 'cancelado',
};

const JOB_LABEL: Record<string, string> = {
  queued: 'en cola',
  launching: 'abriendo',
  running: 'abiertos',
  stopped: 'cerrados',
  skipped: 'saltados',
  failed: 'fallidos',
  cancelled: 'cancelados',
};

const JOB_ONE: Record<string, string> = {
  queued: 'en cola',
  launching: 'abriendo',
  running: 'abierto',
  stopped: 'cerrado',
  skipped: 'saltado',
  failed: 'falló',
  cancelled: 'cancelado',
};

const CUSTOM_URL = '__custom';

/** dd/mm/aaaa, igual que el nombre que genera el servidor. */
function todayLabel(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

const DEFAULTS = {
  stagger_ms: 4000,
  jitter_ms: 1000,
  max_concurrency: 8,
  max_starting: 1,
  cpu_ceiling_pct: 85,
  mem_floor_mb: 1024,
  est_mem_per_instance_mb: 400,
  ready_timeout_ms: 45000,
  max_attempts: 2,
};

export function LauncherPage({ preset, clearPreset }: { preset: LaunchPreset | null; clearPreset: () => void }) {
  const qc = useQueryClient();
  const [pickMode, setPickMode] = useState<'list' | 'query'>('list');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const ids = (preset?.filter as { ids?: string[] } | undefined)?.ids;
    return new Set(Array.isArray(ids) ? ids : []);
  });
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  // '' = cada perfil abre sus URLs de inicio · CUSTOM_URL = otra URL escrita a mano · otro valor = id de un canal guardado
  const [target, setTarget] = useState('');
  const [result, setResult] = useState<{ channel: { id: string; name: string }; error: string | null; count: number } | null>(null);
  const [url, setUrl] = useState('');
  const [headless, setHeadless] = useState(false);
  const [onExisting, setOnExisting] = useState<'attach' | 'skip' | 'restart'>('attach');
  const [nums, setNums] = useState(DEFAULTS);

  useEffect(() => {
    if (!preset) return;
    const ids = (preset.filter as { ids?: string[] } | undefined)?.ids;
    if (Array.isArray(ids)) {
      setPickMode('list');
      setSelectedIds(new Set(ids));
      clearPreset();
    } else {
      setPickMode('query');
    }
  }, [preset, clearPreset]);

  const profilesQ = useQuery({
    queryKey: ['profiles', 'picker'],
    queryFn: () => api.get<{ total: number; items: Profile[] }>('/profiles?limit=500'),
    refetchInterval: 5000,
  });

  const allProfiles = profilesQ.data?.items ?? [];
  const visibleProfiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allProfiles;
    return allProfiles.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.persona_config.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [allProfiles, search]);

  const eligibleSelectedIds = useMemo(() => {
    const valid = new Set(allProfiles.filter((p) => !!p.donut_id).map((p) => p.id));
    return [...selectedIds].filter((id) => valid.has(id));
  }, [allProfiles, selectedIds]);

  const filter = preset ? preset.filter : pickMode === 'list' ? { ids: eligibleSelectedIds } : query;
  const debouncedFilter = useDebounced(filter, 200);

  const preview = useQuery({
    queryKey: ['batch-preview', debouncedFilter],
    queryFn: () => api.post<{ count: number }>('/batches/preview', { filter: debouncedFilter }),
    enabled: pickMode === 'query' || !!preset,
    retry: false,
  });
  const batches = useQuery({ queryKey: ['batches'], queryFn: () => api.get<Batch[]>('/batches'), refetchInterval: 5000 });

  const channelsQ = useQuery({ queryKey: ['channels'], queryFn: () => api.get<Channel[]>('/channels') });
  // Solo los canales con una página web se pueden abrir en un navegador (no rtmp:// ni srt://).
  const openable = useMemo(() => (channelsQ.data ?? []).filter((c) => /^https?:\/\//i.test(c.url)), [channelsQ.data]);
  const chosen = openable.find((c) => c.id === target) ?? null;
  const urlInvalid = target === CUSTOM_URL && url.trim() !== '' && !/^https?:\/\/\S+$/i.test(url.trim());
  const willListen = !!chosen || (target === CUSTOM_URL && url.trim() !== '' && !urlInvalid);

  const create = useMutation({
    mutationFn: () =>
      api.post<Batch>('/batches', {
        filter,
        ...(chosen ? { channel_id: chosen.id } : { target_url: target === CUSTOM_URL ? url.trim() || null : null }),
        headless,
        on_existing: onExisting,
        ...nums,
      }),
    onMutate: () => setResult(null),
    onSuccess: (batch) => {
      void qc.invalidateQueries({ queryKey: ['batches'] });
      void qc.invalidateQueries({ queryKey: ['channels'] });
      void qc.invalidateQueries({ queryKey: ['channel'] });
      if (batch.listen_channel) setResult({ channel: batch.listen_channel, error: batch.listen_error ?? null, count: selectedCount });
      clearPreset();
    },
  });

  const num = (key: keyof typeof DEFAULTS, label: string, hint?: string, step = 1) => (
    <Field label={label} hint={hint}>
      <Input type="number" min={0} step={step} value={nums[key]} onChange={(e) => setNums((n) => ({ ...n, [key]: Number(e.target.value) }))} />
    </Field>
  );

  const previewError = preview.error instanceof ApiError ? preview.error.message : null;
  const selectedCount = preset ? (preview.data?.count ?? 0) : pickMode === 'list' ? eligibleSelectedIds.length : (preview.data?.count ?? 0);

  const toggleId = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="grid gap-8 xl:grid-cols-[minmax(0,460px)_1fr]">
      <section className="h-fit rounded-lg border border-line bg-surface p-5">
        <h2 className="mb-5 text-base font-semibold text-fg">Nuevo lote</h2>
        <div className="grid gap-4">
          {preset ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-accent/40 bg-accent-soft px-3 py-2 text-sm text-fg">
              {preset.label}
              <Button size="sm" variant="ghost" icon={X} onClick={clearPreset}>
                Cambiar
              </Button>
            </div>
          ) : (
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-fg">Perfiles</span>
                <Segmented
                  value={pickMode}
                  onChange={setPickMode}
                  options={[
                    { value: 'list', label: 'Elegir de la lista' },
                    { value: 'query', label: 'Por tags' },
                  ]}
                />
              </div>

              {pickMode === 'list' ? (
                <div className="grid gap-2 rounded-lg border border-line bg-canvas p-2.5">
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Buscar perfiles"
                      className="text-xs"
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      onClick={() => setSelectedIds(new Set(visibleProfiles.filter((p) => !!p.donut_id).map((p) => p.id)))}
                    >
                      Todos
                    </Button>
                    <Button size="sm" variant="ghost" type="button" onClick={() => setSelectedIds(new Set())}>
                      Ninguno
                    </Button>
                  </div>

                  <div className="grid max-h-52 gap-1 overflow-y-auto pr-1">
                    {profilesQ.isLoading ? (
                      <div className="py-4 text-center text-xs text-fg-subtle">Cargando perfiles…</div>
                    ) : visibleProfiles.length === 0 ? (
                      <div className="py-4 text-center text-xs text-fg-subtle">
                        {allProfiles.length === 0 ? 'Todavía no hay perfiles creados.' : 'Ningún perfil coincide con la búsqueda.'}
                      </div>
                    ) : (
                      visibleProfiles.map((p) => {
                        const disabled = !p.donut_id;
                        const checked = selectedIds.has(p.id);
                        return (
                          <label
                            key={p.id}
                            className={cx(
                              'flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs transition',
                              checked ? 'border-accent/40 bg-accent-soft' : 'border-transparent hover:bg-raised',
                              disabled && 'cursor-not-allowed opacity-45',
                            )}
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5 accent-accent"
                              disabled={disabled}
                              checked={checked}
                              onChange={() => toggleId(p.id)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-fg">{p.name}</span>
                                {p.tags.map((t) => (
                                  <TagChip key={t} name={t} />
                                ))}
                                {disabled && <span className="text-xs text-warn">(sin sincronizar)</span>}
                              </div>
                              <div className="truncate text-xs text-fg-subtle" title={p.persona_config}>
                                {p.persona_config.trim() ? p.persona_config.split('\n')[0] : 'Sin System Prompt'}
                              </div>
                            </div>
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : (
                <Field label="Búsqueda" hint="Misma sintaxis que en Perfiles: qa geo:es -baneado" error={previewError}>
                  <Input value={query} onChange={(e) => setQuery(e.target.value)} className="font-mono text-xs" placeholder="qa geo:es -banned" />
                </Field>
              )}
            </div>
          )}
          <p className="-mt-1 text-sm text-fg-muted">
            <span className="font-semibold text-fg">{selectedCount}</span> {selectedCount === 1 ? 'perfil seleccionado' : 'perfiles seleccionados'}
          </p>
          <Field
            label="Canal que abrirán"
            hint={
              chosen ? (
                <>
                  Abre <span className="text-fg-muted">{chosen.url}</span>. El lote se llamará «{chosen.name} · {todayLabel()} · código» y los
                  perfiles escucharán el canal automáticamente.
                </>
              ) : target === CUSTOM_URL ? (
                <>La URL se guardará como canal y los perfiles la escucharán automáticamente.</>
              ) : openable.length === 0 && !channelsQ.isLoading ? (
                <>
                  Aún no tienes canales con página web.{' '}
                  <Link to="/canales" className="text-accent hover:underline">
                    Añade uno en Canales
                  </Link>{' '}
                  para elegirlo aquí.
                </>
              ) : (
                'Cada perfil abre sus propias URLs de inicio. Si alguna es de un canal guardado, también se escucha.'
              )
            }
          >
            <Select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Ninguno: cada perfil abre sus URLs de inicio</option>
              {openable.length > 0 && (
                <optgroup label="Canales guardados">
                  {openable.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {PLATFORM_LABEL[c.platform]}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value={CUSTOM_URL}>Otra URL…</option>
            </Select>
          </Field>
          {target === CUSTOM_URL && (
            <Field label="URL" error={url.trim() && !/^https?:\/\/\S+$/i.test(url.trim()) ? 'Debe empezar por http:// o https://' : null}>
              <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
            </Field>
          )}

          <div className="grid grid-cols-2 gap-4">
            <Field label="Si ya está abierto">
              <Select value={onExisting} onChange={(e) => setOnExisting(e.target.value as typeof onExisting)}>
                <option value="attach">Reutilizarlo</option>
                <option value="skip">Saltarlo</option>
                <option value="restart">Reiniciarlo</option>
              </Select>
            </Field>
            <div className="flex items-end pb-2">
              <Checkbox label="Sin ventana (headless)" checked={headless} onChange={setHeadless} />
            </div>
          </div>
          <details className="group rounded-md border border-line">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-medium text-fg-muted hover:text-fg">
              <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden />
              Opciones avanzadas
              <span className="ml-auto text-xs font-normal text-fg-subtle">
                cada {nums.stagger_ms / 1000} s · máx. {nums.max_concurrency} a la vez
              </span>
            </summary>
            <div className="grid grid-cols-2 gap-4 border-t border-line p-3">
              {num('stagger_ms', 'Espera entre aperturas (ms)', undefined, 500)}
              {num('jitter_ms', 'Variación aleatoria ± (ms)', undefined, 250)}
              {num('max_concurrency', 'Máx. abiertos del lote')}
              {num('max_starting', 'Arranques simultáneos')}
              {num('cpu_ceiling_pct', 'Pausar si la CPU supera (%)')}
              {num('mem_floor_mb', 'Pausar si quedan menos de (MB)', undefined, 256)}
              {num('est_mem_per_instance_mb', 'RAM estimada por navegador (MB)', undefined, 50)}
              {num('ready_timeout_ms', 'Tiempo máx. de arranque (ms)', undefined, 1000)}
              {num('max_attempts', 'Intentos por perfil')}
            </div>
          </details>

          <ErrorBox error={create.error} />
          <Button variant="primary" icon={Rocket} disabled={!selectedCount || create.isPending || urlInvalid} onClick={() => create.mutate()}>
            {create.isPending
              ? 'Creando…'
              : `${willListen ? 'Abrir y escuchar con' : 'Abrir'} ${selectedCount || ''} ${selectedCount === 1 ? 'perfil' : 'perfiles'}`}
          </Button>
          {result && !create.isPending && (
            <div
              role="status"
              className={cx(
                'rounded-md border px-3 py-2 text-sm',
                result.error ? 'border-warn/30 bg-warn-soft text-warn' : 'border-line bg-raised text-fg-muted',
              )}
            >
              {result.error ? (
                <>
                  Se abrieron los navegadores, pero la escucha de «{result.channel.name}» no pudo empezar: {result.error}. El Hub lo reintentará solo.
                </>
              ) : (
                <>
                  Escuchando «{result.channel.name}» con {result.count} {result.count === 1 ? 'perfil' : 'perfiles'}.{' '}
                  <Link to={`/canales/${result.channel.id}`} className="text-accent hover:underline">
                    Ver el canal
                  </Link>
                </>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="min-w-0">
        <h2 className="mb-4 text-base font-semibold text-fg">Lotes recientes</h2>
        {batches.isLoading && <LoadingRows rows={2} label="Cargando lotes…" />}
        {batches.error && !batches.data && <ErrorState error={batches.error} onRetry={() => void batches.refetch()} />}
        {batches.data?.length === 0 && (
          <Empty icon={Rocket} title="Sin lotes todavía">
            Elige perfiles y ábrelos de forma escalonada.
          </Empty>
        )}
        <div className="grid gap-3">
          {(batches.data ?? []).map((b) => (
            <BatchCard key={b.id} batch={b} />
          ))}
        </div>
      </section>
    </div>
  );
}

function BatchCard({ batch: b }: { batch: Batch }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(b.status === 'running');
  const detail = useQuery({
    queryKey: ['batch', b.id],
    queryFn: () => api.get<Batch>(`/batches/${b.id}`),
    enabled: open,
  });
  const act = useMutation({
    mutationFn: (path: string) => (path === 'delete' ? api.del(`/batches/${b.id}`) : api.post(`/batches/${b.id}/${path}`)),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['batches'] });
      void qc.invalidateQueries({ queryKey: ['batch', b.id] });
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    },
  });

  const c = b.counts;
  const seg = (n: number | undefined, cls: string, title: string) =>
    n ? <div title={`${title}: ${n}`} className={cls} style={{ width: `${(100 * n) / b.total}%` }} /> : null;
  const live = b.status === 'running' || b.status === 'paused';

  return (
    <div className="rounded-lg border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <button className="min-w-0 flex-1 text-left" onClick={() => setOpen((o) => !o)}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium break-words text-fg">{b.name || `Lote ${b.id.slice(0, 8)}`}</span>
            <Badge tone={STATUS_TONE[b.status]}>{STATUS_LABEL[b.status]}</Badge>
            {b.swarm && <Badge title="Lote creado con escucha (ahora se hace desde Canales)">con escucha</Badge>}
          </div>
          <div className="mt-0.5 truncate text-xs text-fg-subtle">
            {b.target_url ?? b.swarm?.stream_url ?? 'URLs de inicio de cada perfil'} · {timeAgo(b.created_at)}
          </div>
        </button>
        <div className="flex gap-1">
          {b.status === 'running' && (
            <Button size="sm" icon={Pause} onClick={() => act.mutate('pause')}>
              Pausar
            </Button>
          )}
          {b.status === 'paused' && (
            <Button size="sm" icon={Play} onClick={() => act.mutate('resume')}>
              Reanudar
            </Button>
          )}
          {live && (
            <Button size="sm" variant="ghost" onClick={() => act.mutate('cancel')}>
              Cancelar
            </Button>
          )}
          {((c.running ?? 0) > 0 || b.swarm?.status === 'active') && (
            <Button size="sm" variant="danger" icon={Square} onClick={() => act.mutate('stop-all')}>
              {b.swarm?.mode === 'logs_only' || (c.running ?? 0) === 0 ? 'Detener escucha' : 'Cerrar todas'}
            </Button>
          )}
          {!live && b.swarm?.status !== 'active' && (
            <Button size="sm" variant="ghost" icon={Trash2} className="hover:text-danger" onClick={() => act.mutate('delete')}>
              Borrar
            </Button>
          )}
        </div>
      </div>


      <div className="px-4 pb-3">
        <div className="flex h-2 overflow-hidden rounded-full bg-raised">
          {seg(c.running, 'bg-accent', 'abiertas')}
          {seg(c.launching, 'animate-pulse bg-accent/60', 'arrancando')}
          {seg(c.stopped, 'bg-fg-subtle', 'cerradas')}
          {seg(c.skipped, 'bg-warn', 'saltadas')}
          {seg(c.failed, 'bg-danger', 'fallidas')}
          {seg(c.cancelled, 'bg-line-strong', 'canceladas')}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-fg-subtle">
          <span>{b.total} total</span>
          {Object.entries(c).map(([k, n]) => (
            <span key={k}>
              {n} {JOB_LABEL[k] ?? k}
            </span>
          ))}
          {b.wait_reason && <span className="text-warn">En espera: {b.wait_reason}</span>}
        </div>
        <ErrorBox error={act.error} />
      </div>

      {open && detail.data?.jobs && (
        <div className="max-h-72 overflow-y-auto border-t border-line">
          <table className="w-full text-xs">
            <tbody className="divide-y divide-line">
              {detail.data.jobs.map((j) => (
                <tr key={j.id}>
                  <td className="w-10 px-4 py-1.5 text-fg-subtle">{j.seq}</td>
                  <td className="px-2 py-1.5 text-fg">{j.profile_name}</td>
                  <td className="px-2 py-1.5">
                    <span
                      className={cx(
                        j.status === 'running' && 'text-accent',
                        j.status === 'failed' && 'text-danger',
                        j.status === 'skipped' && 'text-warn',
                        j.status === 'launching' && 'animate-pulse text-accent',
                        ['queued', 'stopped', 'cancelled'].includes(j.status) && 'text-fg-subtle',
                      )}
                    >
                      {JOB_ONE[j.status] ?? j.status}
                    </span>
                    {j.attempt > 1 && <span className="ml-1 text-fg-subtle">(intento {j.attempt})</span>}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-fg-subtle">{j.cdp_port && j.status === 'running' ? `:${j.cdp_port}` : ''}</td>
                  <td className="max-w-xs truncate px-4 py-1.5 text-danger" title={j.error ?? ''}>
                    {j.error}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
