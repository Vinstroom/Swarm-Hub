import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type BotLog, type Profile } from '../lib/api.ts';
import { Button, Checkbox, Empty, ErrorBox, Modal, cx, timeAgo } from './ui.tsx';

const URL_BADGE_PALETTE = [
  'bg-emerald-950/80 text-emerald-300 ring-emerald-700/60',
  'bg-sky-950/80 text-sky-300 ring-sky-700/60',
  'bg-violet-950/80 text-violet-300 ring-violet-700/60',
  'bg-amber-950/80 text-amber-300 ring-amber-700/60',
  'bg-rose-950/80 text-rose-300 ring-rose-700/60',
  'bg-cyan-950/80 text-cyan-300 ring-cyan-700/60',
  'bg-fuchsia-950/80 text-fuchsia-300 ring-fuchsia-700/60',
  'bg-lime-950/80 text-lime-300 ring-lime-700/60',
];

function shortUrlLabel(raw: string): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === '/' ? '' : u.pathname;
    return `${u.hostname.replace(/^www\./, '')}${path}`;
  } catch {
    return raw;
  }
}

export function ProfileLogsModal({ profile, onClose }: { profile: Profile; onClose: () => void }) {
  const qc = useQueryClient();
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null);
  const [groupByUrl, setGroupByUrl] = useState(true);

  const logsQ = useQuery({
    queryKey: ['profile-logs', profile.id],
    queryFn: () => api.get<BotLog[]>(`/profiles/${profile.id}/logs?limit=500`),
    refetchInterval: 4000,
  });

  const clear = useMutation({
    mutationFn: () => api.del(`/profiles/${profile.id}/logs`),
    onSuccess: () => {
      setSelectedUrl(null);
      void qc.invalidateQueries({ queryKey: ['profile-logs', profile.id] });
      void qc.invalidateQueries({ queryKey: ['profiles'] });
    },
  });

  const logs = logsQ.data ?? [];

  const { groups, colorByUrl } = useMemo(() => {
    const map = new Map<string, BotLog[]>();
    for (const l of logs) {
      const key = l.stream_url || l.stream_id || 'Sin URL';
      let bucket = map.get(key);
      if (!bucket) map.set(key, (bucket = []));
      bucket.push(l);
    }
    const entries = [...map.entries()].map(([url, items]) => ({ url, items }));
    const colors = new Map<string, string>();
    entries.forEach((g, idx) => {
      colors.set(g.url, URL_BADGE_PALETTE[idx % URL_BADGE_PALETTE.length]);
    });
    return { groups: entries, colorByUrl: colors };
  }, [logs]);

  const activeUrl = selectedUrl && groups.some((g) => g.url === selectedUrl) ? selectedUrl : null;
  const visibleLogs = activeUrl ? logs.filter((l) => (l.stream_url || l.stream_id || 'Sin URL') === activeUrl) : logs;
  const visibleGroups = activeUrl ? groups.filter((g) => g.url === activeUrl) : groups;

  const renderLogCard = (l: BotLog, showUrlBadge: boolean) => {
    const urlKey = l.stream_url || l.stream_id || 'Sin URL';
    const badgeCls = colorByUrl.get(urlKey) ?? URL_BADGE_PALETTE[0];
    return (
      <div key={l.id} className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
          <div className="flex min-w-0 items-center gap-2">
            {showUrlBadge && (
              <span
                className={cx('inline-flex max-w-[260px] items-center truncate rounded-full px-2 py-0.5 font-mono text-[11px] ring-1', badgeCls)}
                title={urlKey}
              >
                {shortUrlLabel(urlKey)}
              </span>
            )}
          </div>
          <span>
            {new Date(l.created_at).toLocaleTimeString()} · {timeAgo(l.created_at)}
            {l.model ? ` · ${l.model}` : ''}
          </span>
        </div>
        {l.trigger_text && (
          <div className="mb-1.5 rounded border-l-2 border-zinc-700 pl-2 text-xs text-zinc-400">
            <span className="text-zinc-500">Escuchó:</span> «{l.trigger_text}»
          </div>
        )}
        <div className="text-sm font-medium text-emerald-300">{l.text}</div>
      </div>
    );
  };

  return (
    <Modal
      wide
      title={`Logs de lo que hubiera dicho · ${profile.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" disabled={logs.length === 0 || clear.isPending} onClick={() => clear.mutate()}>
            Limpiar logs
          </Button>
          <Button variant="primary" onClick={onClose}>
            Cerrar
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
          <span className="font-medium text-zinc-300">System Prompt:</span>{' '}
          <span className="whitespace-pre-wrap">{profile.persona_config || '— sin System Prompt —'}</span>
        </div>

        {groups.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedUrl(null)}
                className={cx(
                  'rounded-full px-2.5 py-0.5 text-xs ring-1 transition',
                  activeUrl === null
                    ? 'bg-zinc-200 font-medium text-zinc-900 ring-zinc-300'
                    : 'bg-zinc-900 text-zinc-400 ring-zinc-700 hover:text-zinc-200',
                )}
              >
                Todas ({logs.length})
              </button>
              {groups.map((g) => {
                const cls = colorByUrl.get(g.url) ?? URL_BADGE_PALETTE[0];
                const isSelected = activeUrl === g.url;
                return (
                  <button
                    key={g.url}
                    type="button"
                    title={g.url}
                    onClick={() => setSelectedUrl(isSelected ? null : g.url)}
                    className={cx(
                      'inline-flex max-w-[260px] items-center gap-1.5 truncate rounded-full px-2.5 py-0.5 font-mono text-[11px] ring-1 transition',
                      cls,
                      isSelected ? 'ring-2 ring-white/80 brightness-125' : 'opacity-85 hover:opacity-100',
                    )}
                  >
                    <span className="truncate">{shortUrlLabel(g.url)}</span>
                    <span className="opacity-80">({g.items.length})</span>
                  </button>
                );
              })}
            </div>
            <Checkbox label="Agrupar por URL" checked={groupByUrl} onChange={setGroupByUrl} />
          </div>
        )}

        <ErrorBox error={logsQ.error ?? clear.error} />

        {logs.length === 0 && !logsQ.isLoading ? (
          <Empty>
            Todavía no hay mensajes registrados. Lanza un lote con «Escuchar audio y generar logs» apuntando a una radio o stream.
          </Empty>
        ) : groupByUrl ? (
          <div className="grid max-h-[55vh] gap-4 overflow-y-auto pr-1">
            {visibleGroups.map((g) => {
              const cls = colorByUrl.get(g.url) ?? URL_BADGE_PALETTE[0];
              return (
                <div key={g.url} className="grid gap-2 rounded-xl border border-zinc-800/80 bg-zinc-950/35 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
                    <span className={cx('inline-flex max-w-full items-center truncate rounded-full px-2.5 py-0.5 font-mono text-xs ring-1', cls)} title={g.url}>
                      {g.url}
                    </span>
                    <span className="text-[11px] text-zinc-500">
                      {g.items.length} {g.items.length === 1 ? 'mensaje' : 'mensajes'}
                    </span>
                  </div>
                  <div className="grid gap-2">{g.items.map((l) => renderLogCard(l, false))}</div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid max-h-[55vh] gap-2 overflow-y-auto pr-1">
            {visibleLogs.map((l) => renderLogCard(l, true))}
          </div>
        )}
      </div>
    </Modal>
  );
}
