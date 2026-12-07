import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Batch } from '../lib/api.ts';
import { Badge, Button, Checkbox, Empty, ErrorBox, Field, Input, Select, cx, timeAgo, useDebounced } from '../components/ui.tsx';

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
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [headless, setHeadless] = useState(false);
  const [onExisting, setOnExisting] = useState<'attach' | 'skip' | 'restart'>('attach');
  const [nums, setNums] = useState(DEFAULTS);
  const filter = preset ? preset.filter : query;
  const debouncedFilter = useDebounced(filter, 300);

  const preview = useQuery({
    queryKey: ['batch-preview', debouncedFilter],
    queryFn: () => api.post<{ count: number }>('/batches/preview', { filter: debouncedFilter }),
    retry: false,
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

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,420px)_1fr]">
      <section className="h-fit rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        <h2 className="mb-4 text-sm font-semibold text-zinc-100">Nuevo lote</h2>
        <div className="grid gap-3">
          {preset ? (
            <div className="flex items-center justify-between rounded-md border border-emerald-900/60 bg-emerald-950/30 px-3 py-2 text-sm text-emerald-300">
              {preset.label}
              <Button size="sm" variant="ghost" onClick={clearPreset}>
                Usar filtro
              </Button>
            </div>
          ) : (
            <Field label="Perfiles (filtro por tags)" error={previewError}>
              <Input value={query} onChange={(e) => setQuery(e.target.value)} className="font-mono text-xs" placeholder="qa geo:es -banned" />
            </Field>
          )}
          <div className="text-xs text-zinc-400">
            {preview.data ? (
              <>
                <span className="font-semibold text-zinc-100">{preview.data.count}</span> perfiles sincronizados coinciden
              </>
            ) : (
              '…'
            )}
          </div>
          <Field label="URL de destino" hint="Vacío: usa las URLs de inicio de cada perfil.">
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://staging.example.com/checkout" />
          </Field>
          <Field label="Nombre del lote (opcional)">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>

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

          <ErrorBox error={create.error} />
          <Button variant="primary" disabled={!preview.data?.count || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? 'Creando…' : `Lanzar ${preview.data?.count ?? ''} perfiles`}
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
          </div>
          <div className="mt-0.5 truncate text-xs text-zinc-500">
            {b.target_url ?? 'URLs de inicio'} · {b.stagger_ms} ms ± {b.jitter_ms} · máx {b.max_concurrency} · {timeAgo(b.created_at)}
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
          {(c.running ?? 0) > 0 && (
            <Button size="sm" variant="danger" onClick={() => act.mutate('stop-all')}>
              Cerrar todas
            </Button>
          )}
          {!live && (
            <Button size="sm" variant="ghost" className="hover:text-red-400" onClick={() => act.mutate('delete')}>
              Borrar
            </Button>
          )}
        </div>
      </div>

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
