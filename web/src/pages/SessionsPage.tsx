import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, MonitorPlay, Square } from 'lucide-react';
import { api, type Session } from '../lib/api.ts';
import { Badge, Button, Checkbox, CopyButton, Empty, ErrorBox, ErrorState, LoadingRows, Status, TagChip, timeAgo, useTitle } from '../components/ui.tsx';

const END_REASON: Record<string, string> = {
  stopped: 'Cerrado',
  exited: 'Se cerró solo',
  profile_missing: 'Perfil eliminado',
};

export function SessionsPage() {
  const qc = useQueryClient();
  useTitle('Navegadores abiertos');
  const [showEnded, setShowEnded] = useState(false);
  const sessions = useQuery({
    queryKey: ['sessions', showEnded],
    queryFn: () => api.get<Session[]>(`/sessions?status=${showEnded ? 'all' : 'active'}`),
    refetchInterval: 5000,
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.post(`/sessions/${id}/stop`),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['sessions'] }),
  });

  const items = sessions.data ?? [];
  const example = items.find((s) => s.status === 'running');
  const origin = window.location.origin;

  return (
    <div className="grid gap-6">
      <div className="flex justify-end">
        <Checkbox label="Mostrar también los cerrados" checked={showEnded} onChange={setShowEnded} />
      </div>
      <ErrorBox error={stop.error} />

      {sessions.isLoading ? (
        <LoadingRows rows={3} label="Cargando navegadores…" />
      ) : sessions.error && !sessions.data ? (
        <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
      ) : items.length === 0 ? (
        <Empty icon={MonitorPlay} title="No hay navegadores abiertos">
          Abre un perfil desde Perfiles o lanza un lote.
        </Empty>
      ) : (
        <>
        {/* Móvil: tarjetas */}
        <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface md:hidden" aria-label="Navegadores">
          {items.map((s) => (
            <li key={s.session_id} className={s.status === 'ended' ? 'px-4 py-3 opacity-60' : 'px-4 py-3'}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium text-fg">{s.profile_name}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-fg-subtle">
                    {s.status === 'ended' ? (
                      <Status tone="neutral">{END_REASON[s.end_reason ?? ''] ?? s.end_reason ?? 'Cerrado'}</Status>
                    ) : (
                      <Status tone="accent">{s.status === 'stopping' ? 'Cerrando…' : 'Abierto'}</Status>
                    )}
                    {timeAgo(s.started_at)}
                  </div>
                </div>
                {s.status !== 'ended' && (
                  <Button size="sm" icon={Square} onClick={() => stop.mutate(s.session_id)}>
                    Cerrar
                  </Button>
                )}
              </div>
              <div className="mt-2 flex items-center gap-1">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">{s.cdp.ws_url}</code>
                <CopyButton text={s.cdp.ws_url} label="Copiar CDP" />
              </div>
            </li>
          ))}
        </ul>

        {/* Escritorio: tabla */}
        <div className="hidden overflow-x-auto rounded-lg border border-line bg-surface md:block">
          <table className="w-full text-sm">
            <thead className="border-b border-line text-left text-xs text-fg-subtle">
              <tr>
                <th className="px-4 py-3 font-medium">Perfil</th>
                <th className="px-3 py-3 font-medium">Estado</th>
                <th className="px-3 py-3 font-medium">Conexión para automatizar (CDP)</th>
                <th className="px-4 py-3">
                  <span className="sr-only">Acciones</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {items.map((s) => (
                <tr key={s.session_id} className={s.status === 'ended' ? 'opacity-60' : ''}>
                  <td className="px-4 py-3">
                    <div className="font-medium text-fg">{s.profile_name}</div>
                    {s.tags.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {s.tags.map((t) => (
                          <TagChip key={t} name={t} />
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    {s.status === 'ended' ? (
                      <Status tone="neutral">{END_REASON[s.end_reason ?? ''] ?? s.end_reason ?? 'Cerrado'}</Status>
                    ) : (
                      <Status tone="accent">{s.status === 'stopping' ? 'Cerrando…' : 'Abierto'}</Status>
                    )}
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-fg-subtle">
                      {timeAgo(s.started_at)}
                      {s.headless && <Badge>sin ventana</Badge>}
                      {s.batch_id && <Badge>lote</Badge>}
                    </div>
                  </td>
                  <td className="max-w-md px-3 py-3">
                    <div className="flex items-center gap-1">
                      <code className="truncate font-mono text-xs text-fg-muted" title={s.cdp.ws_url}>
                        {s.cdp.ws_url}
                      </code>
                      <CopyButton text={s.cdp.ws_url} />
                    </div>
                    <div className="text-xs text-fg-subtle">
                      Puerto directo :{s.cdp.direct.port} · {s.gateway_connections} {s.gateway_connections === 1 ? 'conexión' : 'conexiones'}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {s.status !== 'ended' && (
                      <Button size="sm" icon={Square} onClick={() => stop.mutate(s.session_id)}>
                        Cerrar
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}

      <details className="group rounded-lg border border-line bg-surface">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-4 text-sm font-medium text-fg-muted hover:text-fg">
          <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden />
          Conectar desde código (Playwright, Puppeteer)
        </summary>
        <div className="grid gap-4 border-t border-line p-5">
          <p className="text-sm text-fg-muted">
            Tus scripts pueden pedir la lista de navegadores abiertos a <code className="text-fg">GET /api/v1/sessions</code> y conectarse a cada uno.
          </p>
          <div className="grid gap-4 lg:grid-cols-2">
            <Snippet
              title="Playwright (Node)"
              code={`import { chromium } from 'playwright';

const sessions = await fetch('${origin}/api/v1/sessions?q=qa').then(r => r.json());
for (const s of sessions) {
  const browser = await chromium.connectOverCDP(s.cdp.ws_url);
  const page = browser.contexts()[0].pages()[0] ?? await browser.contexts()[0].newPage();
  console.log(s.profile_name, await page.title());
}`}
            />
            <Snippet
              title="Puppeteer / Python"
              code={`// Puppeteer
const browser = await puppeteer.connect({ browserWSEndpoint: '${example?.cdp.ws_url ?? 'ws://127.0.0.1:8790/cdp/<session_id>'}' });

# Python (playwright)
browser = await p.chromium.connect_over_cdp("${example?.cdp.http_url ?? 'http://127.0.0.1:8790/cdp/<session_id>'}")`}
            />
          </div>
        </div>
      </details>
    </div>
  );
}

function Snippet({ title, code }: { title: string; code: string }) {
  return (
    <div className="rounded-md border border-line bg-canvas">
      <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
        <span className="text-xs font-medium text-fg-muted">{title}</span>
        <CopyButton text={code} />
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-fg-muted">{code}</pre>
    </div>
  );
}
