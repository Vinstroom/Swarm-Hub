import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Batch, type Profile, type SwarmStatus } from '../lib/api.ts';
import { Badge, Button, Checkbox, Empty, ErrorBox, Field, Input, Select, TagChip, cx, timeAgo, useDebounced } from '../components/ui.tsx';

export interface LaunchPreset {
  filter: unknown;
  label: string;
}

const STATUS_TONE: Record<Batch['status'], 'neutral' | 'green' | 'amber' | 'blue' | 'red'> = {
  pending: 'neutral',
  running: 'blue',
  paused: 'amber',
  completed: 'green',
  cancelled: 'red',
};
const STATUS_LABEL: Record<Batch['status'], string> = {
  pending: 'pendiente',
  running: 'en marcha',
  paused: 'en pausa',
  completed: 'completado',
  cancelled: 'cancelado',
};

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
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [headless, setHeadless] = useState(false);
  const [onExisting, setOnExisting] = useState<'attach' | 'skip' | 'restart'>('attach');
  const [swarmEnabled, setSwarmEnabled] = useState(true);
  const [swarmMode, setSwarmMode] = useState<'logs_only' | 'browser_and_logs'>('logs_only');
  const [streamUrl, setStreamUrl] = useState('');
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
  const logsOnly = swarmEnabled && swarmMode === 'logs_only';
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
    const valid = new Set(allProfiles.filter((p) => logsOnly || !!p.donut_id).map((p) => p.id));
    return [...selectedIds].filter((id) => valid.has(id));
  }, [allProfiles, selectedIds, logsOnly]);

  const filter = preset ? preset.filter : pickMode === 'list' ? { ids: eligibleSelectedIds } : query;
  const debouncedFilter = useDebounced(filter, 200);

  const preview = useQuery({
    queryKey: ['batch-preview', debouncedFilter],
    queryFn: () => api.post<{ count: number }>('/batches/preview', { filter: debouncedFilter }),
    enabled: pickMode === 'query' || !!preset,
    retry: false,
  });
  const swarmStatus = useQuery({
    queryKey: ['swarm-status'],
    queryFn: () => api.get<SwarmStatus>('/swarm/status'),
    refetchInterval: 5000,
  });
  const batches = useQuery({ queryKey: ['batches'], queryFn: () => api.get<Batch[]>('/batches'), refetchInterval: 5000 });

  const create = useMutation({
    mutationFn: () =>
      api.post<Batch>('/batches', {
        name: name.trim() || undefined,
        filter,
        target_url: url.trim() || null,
        headless,
        on_existing: onExisting,
        ...nums,
        ...(swarmEnabled
          ? {
              swarm: {
                enabled: true,
                mode: swarmMode,
                stream_url: streamUrl.trim() || null,
              },
            }
          : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['batches'] });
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
    <div className="grid gap-6 xl:grid-cols-[minmax(0,440px)_1fr]">
      <section className="h-fit rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        <h2 className="mb-4 text-sm font-semibold text-zinc-100">Nuevo lote</h2>
        <div className="grid gap-3">
          {preset ? (
            <div className="flex items-center justify-between rounded-md border border-emerald-900/60 bg-emerald-950/30 px-3 py-2 text-sm text-emerald-300">
              {preset.label}
              <Button size="sm" variant="ghost" onClick={clearPreset}>
                Cambiar selección
              </Button>
            </div>
          ) : (
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-400">Perfiles a lanzar</span>
                <div className="inline-flex rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setPickMode('list')}
                    className={cx('rounded px-2 py-0.5', pickMode === 'list' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300')}
                  >
                    Elegir de la lista
                  </button>
                  <button
                    type="button"
                    onClick={() => setPickMode('query')}
                    className={cx('rounded px-2 py-0.5', pickMode === 'query' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300')}
                  >
                    Filtro por tags
                  </button>
                </div>
              </div>

              {pickMode === 'list' ? (
                <div className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5">
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Buscar por nombre, tag o System Prompt…"
                      className="text-xs"
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      type="button"
                      onClick={() => setSelectedIds(new Set(visibleProfiles.filter((p) => logsOnly || !!p.donut_id).map((p) => p.id)))}
                    >
                      Todos
                    </Button>
                    <Button size="sm" variant="ghost" type="button" onClick={() => setSelectedIds(new Set())}>
                      Ninguno
                    </Button>
                  </div>

                  <div className="grid max-h-52 gap-1 overflow-y-auto pr-1">
                    {visibleProfiles.length === 0 ? (
                      <div className="py-4 text-center text-xs text-zinc-500">
                        {allProfiles.length === 0 ? 'Todavía no hay perfiles creados.' : 'Ningún perfil coincide con la búsqueda.'}
                      </div>
                    ) : (
                      visibleProfiles.map((p) => {
                        const disabled = !logsOnly && !p.donut_id;
                        const checked = selectedIds.has(p.id);
                        return (
                          <label
                            key={p.id}
                            className={cx(
                              'flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs transition',
                              checked ? 'border-emerald-800/70 bg-emerald-950/25' : 'border-transparent hover:bg-zinc-900',
                              disabled && 'cursor-not-allowed opacity-45',
                            )}
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5 accent-emerald-500"
                              disabled={disabled}
                              checked={checked}
                              onChange={() => toggleId(p.id)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-zinc-100">{p.name}</span>
                                {p.tags.map((t) => (
                                  <TagChip key={t} name={t} />
                                ))}
                                {disabled && <span className="text-[10px] text-amber-400">(sin sincronizar)</span>}
                              </div>
                              <div className="truncate text-[11px] text-zinc-500" title={p.persona_config}>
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
                <Field label="Filtro textual" error={previewError}>
                  <Input value={query} onChange={(e) => setQuery(e.target.value)} className="font-mono text-xs" placeholder="qa geo:es -banned" />
                </Field>
              )}
            </div>
          )}
          <div className="text-xs text-zinc-400">
            <span className="font-semibold text-zinc-100">{selectedCount}</span>{' '}
            {selectedCount === 1 ? 'perfil seleccionado' : 'perfiles seleccionados'}
          </div>
          <Field label="URL de destino (radio, stream o web)" hint="Es la URL que escucharán los bots (y que abrirán si lanzas navegadores).">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… (radio .mp3/.m3u8, YouTube, Twitch, web)" />
          </Field>
          <Field label="Nombre del lote (opcional)">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>

          <div className="grid gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Checkbox label="Escuchar audio y guardar logs en cada perfil" checked={swarmEnabled} onChange={setSwarmEnabled} />
              {swarmStatus.data && (
                <div className="flex gap-1.5 text-[11px]">
                  <Badge tone={swarmStatus.data.listen.ok ? 'green' : 'red'}>
                    Listen {swarmStatus.data.listen.ok ? 'ok' : 'off'}
                  </Badge>
                  <Badge tone={swarmStatus.data.agents.ok ? 'green' : 'red'}>
                    Agents {swarmStatus.data.agents.ok ? 'ok' : 'off'}
                  </Badge>
                </div>
              )}
            </div>
            {swarmEnabled && (
              <>
                <Field label="Modo">
                  <Select value={swarmMode} onChange={(e) => setSwarmMode(e.target.value as typeof swarmMode)}>
                    <option value="logs_only">Solo escuchar y guardar logs (sin abrir navegadores)</option>
                    <option value="browser_and_logs">Abrir navegadores + escuchar y guardar logs</option>
                  </Select>
                </Field>
                <Field label="URL de audio alternativa (opcional)" hint="Si la dejas vacía, escucha la URL de destino de arriba.">
                  <Input value={streamUrl} onChange={(e) => setStreamUrl(e.target.value)} placeholder="https://…" />
                </Field>
              </>
            )}
          </div>

          {(!swarmEnabled || swarmMode === 'browser_and_logs') && (
            <>
              <div className="mt-1 grid grid-cols-2 gap-3">
                {num('stagger_ms', 'Delay entre lanzamientos (ms)', undefined, 500)}
                {num('jitter_ms', 'Jitter ± (ms)', undefined, 250)}
                {num('max_concurrency', 'Máx. abiertas (lote)')}
                {num('max_starting', 'Arranques simultáneos')}
                {num('cpu_ceiling_pct', 'Techo de CPU (%)')}
                {num('mem_floor_mb', 'RAM libre mínima (MB)', undefined, 256)}
                {num('est_mem_per_instance_mb', 'RAM estimada/instancia', undefined, 50)}
                {num('ready_timeout_ms', 'Timeout CDP (ms)', undefined, 1000)}
                {num('max_attempts', 'Intentos por perfil')}
                <Field label="Si ya está abierto">
                  <Select value={onExisting} onChange={(e) => setOnExisting(e.target.value as typeof onExisting)}>
                    <option value="attach">Reutilizar</option>
                    <option value="skip">Saltar</option>
                    <option value="restart">Reiniciar</option>
                  </Select>
                </Field>
              </div>
              <Checkbox label="Headless (sin ventana)" checked={headless} onChange={setHeadless} />
            </>
          )}

          <ErrorBox error={create.error} />
          <Button variant="primary" disabled={!selectedCount || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? 'Creando…' : `Lanzar ${selectedCount || ''} ${selectedCount === 1 ? 'perfil' : 'perfiles'}`}
          </Button>
        </div>
      </section>

      <section className="min-w-0">
        <h2 className="mb-3 text-sm font-semibold text-zinc-100">Lotes</h2>
        {batches.data?.length === 0 && <Empty>Sin lotes todavía.</Empty>}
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
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <button className="min-w-0 flex-1 text-left" onClick={() => setOpen((o) => !o)}>
          <div className="flex items-center gap-2">
            <span className="truncate font-medium text-zinc-100">{b.name || `Lote ${b.id.slice(0, 8)}`}</span>
            <Badge tone={STATUS_TONE[b.status]}>{STATUS_LABEL[b.status]}</Badge>
            {b.swarm && (
              <Badge
                tone={
                  b.swarm.status !== 'active'
                    ? 'neutral'
                    : (b.swarm.listen_bytes ?? 0) > 0
                      ? 'green'
                      : b.swarm.listen_state === 'backoff'
                        ? 'red'
                        : 'amber'
                }
              >
                {b.swarm.mode === 'logs_only' ? 'solo logs' : 'navegador + logs'}
                {b.swarm.status === 'active' && b.swarm.listen_state
                  ? ` · ${(b.swarm.listen_bytes ?? 0) > 0 ? `${Math.round((b.swarm.listen_bytes ?? 0) / 1024)} KB · ${b.swarm.listen_finals ?? 0} frases` : b.swarm.listen_state}`
                  : ''}
              </Badge>
            )}
          </div>
          <div className="mt-0.5 truncate text-xs text-zinc-500">
            {b.swarm?.stream_url ?? b.target_url ?? 'URLs de inicio'}
            {b.swarm?.mode === 'logs_only' ? '' : ` · ${b.stagger_ms} ms ± ${b.jitter_ms} · máx ${b.max_concurrency}`} · {timeAgo(b.created_at)}
          </div>
        </button>
        <div className="flex gap-1">
          {b.status === 'running' && (
            <Button size="sm" onClick={() => act.mutate('pause')}>
              Pausar
            </Button>
          )}
          {b.status === 'paused' && (
            <Button size="sm" onClick={() => act.mutate('resume')}>
              Reanudar
            </Button>
          )}
          {live && (
            <Button size="sm" variant="ghost" onClick={() => act.mutate('cancel')}>
              Cancelar
            </Button>
          )}
          {((c.running ?? 0) > 0 || b.swarm?.status === 'active') && (
            <Button size="sm" variant="danger" onClick={() => act.mutate('stop-all')}>
              {b.swarm?.mode === 'logs_only' || (c.running ?? 0) === 0 ? 'Detener escucha' : 'Cerrar todas'}
            </Button>
          )}
          {!live && b.swarm?.status !== 'active' && (
            <Button size="sm" variant="ghost" className="hover:text-red-400" onClick={() => act.mutate('delete')}>
              Borrar
            </Button>
          )}
        </div>
      </div>

      {b.swarm?.status === 'active' && (b.swarm.listen_bytes ?? 0) === 0 && b.swarm.listen_error && (
        <div className="mx-4 mb-2 rounded-md border border-red-900/60 bg-red-950/35 px-3 py-2 text-xs text-red-300">
          <b>Listen sin audio:</b> no pudo leer esta URL directamente (si es una web con reproductor JS en vez de stream directo <code>.mp3/.aac/.m3u8</code>, YouTube, Twitch o Kick).
          <div className="mt-0.5 truncate font-mono text-[11px] text-red-400/80" title={b.swarm.listen_error}>
            {b.swarm.listen_error}
          </div>
        </div>
      )}

      <div className="px-4 pb-3">
        <div className="flex h-2 overflow-hidden rounded-full bg-zinc-800">
          {seg(c.running, 'bg-sky-500', 'abiertas')}
          {seg(c.launching, 'animate-pulse bg-sky-300', 'arrancando')}
          {seg(c.stopped, 'bg-zinc-500', 'cerradas')}
          {seg(c.skipped, 'bg-amber-500', 'saltadas')}
          {seg(c.failed, 'bg-red-500', 'fallidas')}
          {seg(c.cancelled, 'bg-zinc-700', 'canceladas')}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-x-3 text-[11px] text-zinc-500">
          <span>{b.total} total</span>
          {Object.entries(c).map(([k, n]) => (
            <span key={k}>
              {k}: {n}
            </span>
          ))}
          {b.wait_reason && <span className="text-amber-400">⏳ {b.wait_reason}</span>}
        </div>
        <ErrorBox error={act.error} />
      </div>

      {open && detail.data?.jobs && (
        <div className="max-h-72 overflow-y-auto border-t border-zinc-800">
          <table className="w-full text-xs">
            <tbody className="divide-y divide-zinc-800/60">
              {detail.data.jobs.map((j) => (
                <tr key={j.id}>
                  <td className="w-10 px-4 py-1.5 text-zinc-600">{j.seq}</td>
                  <td className="px-2 py-1.5 text-zinc-200">{j.profile_name}</td>
                  <td className="px-2 py-1.5">
                    <span
                      className={cx(
                        j.status === 'running' && 'text-sky-400',
                        j.status === 'failed' && 'text-red-400',
                        j.status === 'skipped' && 'text-amber-400',
                        j.status === 'launching' && 'animate-pulse text-sky-300',
                        ['queued', 'stopped', 'cancelled'].includes(j.status) && 'text-zinc-500',
                      )}
                    >
                      {j.status}
                    </span>
                    {j.attempt > 1 && <span className="ml-1 text-zinc-600">(intento {j.attempt})</span>}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-zinc-500">{j.cdp_port && j.status === 'running' ? `:${j.cdp_port}` : ''}</td>
                  <td className="max-w-xs truncate px-4 py-1.5 text-red-400/80" title={j.error ?? ''}>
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
