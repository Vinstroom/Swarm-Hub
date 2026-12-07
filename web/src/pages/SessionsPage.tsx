import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Session } from '../lib/api.ts';
import { Badge, Button, Checkbox, CopyButton, Empty, ErrorBox, TagChip, timeAgo } from '../components/ui.tsx';

export function SessionsPage() {
  const qc = useQueryClient();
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
      <div className="flex items-center justify-between">
        <p className="text-sm text-zinc-400">
          Cada instancia abierta expone su CDP a través del gateway del Hub. Otros servicios locales lo leen en{' '}
          <code className="rounded bg-zinc-800 px-1 text-xs text-zinc-200">GET /api/v1/sessions</code>.
        </p>
        <Checkbox label="Mostrar terminadas" checked={showEnded} onChange={setShowEnded} />
      </div>
      <ErrorBox error={stop.error} />

      {items.length === 0 ? (
        <Empty>No hay instancias abiertas.</Empty>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-zinc-800">
          <table className="w-full text-sm">
            <thead className="bg-zinc-900 text-left text-xs text-zinc-500">
              <tr>
                <th className="px-3 py-2 font-medium">Perfil</th>
                <th className="px-3 py-2 font-medium">CDP (gateway)</th>
                <th className="px-3 py-2 font-medium">Directo</th>
                <th className="px-3 py-2 font-medium">Estado</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {items.map((s) => (
                <tr key={s.session_id} className={s.status === 'ended' ? 'opacity-50' : ''}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-zinc-100">{s.profile_name}</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {s.tags.map((t) => (
                        <TagChip key={t} name={t} />
                      ))}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-1">
                      <code className="truncate font-mono text-xs text-emerald-300">{s.cdp.ws_url}</code>
                      <CopyButton text={s.cdp.ws_url} />
                    </div>
                    <div className="text-[11px] text-zinc-600">
                      {s.browser ?? '—'} · {s.gateway_connections} conexiones
                    </div>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs text-zinc-400">:{s.cdp.direct.port}</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      <Badge tone={s.status === 'running' ? 'blue' : 'neutral'}>{s.status === 'ended' ? (s.end_reason ?? 'terminada') : s.status}</Badge>
                      {s.headless && <Badge>headless</Badge>}
                      {s.batch_id && <Badge tone="violet">lote</Badge>}
                    </div>
                    <div className="mt-0.5 text-[11px] text-zinc-600">{timeAgo(s.started_at)}</div>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {s.status !== 'ended' && (
                      <Button size="sm" onClick={() => stop.mutate(s.session_id)}>
                        ■ Cerrar
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <section className="grid gap-3 lg:grid-cols-2">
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
      </section>
    </div>
  );
}

function Snippet({ title, code }: { title: string; code: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5">
        <span className="text-xs font-medium text-zinc-400">{title}</span>
        <CopyButton text={code} />
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[11px] leading-relaxed text-zinc-300">{code}</pre>
    </div>
  );
}
