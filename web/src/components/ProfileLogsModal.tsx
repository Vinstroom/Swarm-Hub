import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { ArrowUpRight, MessageSquareText, Trash2 } from 'lucide-react';
import { api, type BotLog, type Profile } from '../lib/api.ts';
import { useDialogs } from './dialogs.tsx';
import { whenLabel } from '../lib/format.ts';
import { Button, Checkbox, Empty, ErrorBox, Modal, Select } from './ui.tsx';

function channelLabel(l: BotLog): string {
  if (l.channel_name) return l.channel_name;
  const raw = l.stream_url || l.stream_id;
  if (!raw) return 'Sin canal';
  try {
    const u = new URL(raw);
    return `${u.hostname.replace(/^www\./, '')}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return raw;
  }
}

export function ProfileLogsModal({ profile, onClose }: { profile: Profile; onClose: () => void }) {
  const qc = useQueryClient();
  const { confirm } = useDialogs();
  const [channel, setChannel] = useState('');
  const [showDiscarded, setShowDiscarded] = useState(false);

  const logsQ = useQuery({
    queryKey: ['profile-logs', profile.id, showDiscarded],
    queryFn: () => api.get<BotLog[]>(`/profiles/${profile.id}/logs?limit=500${showDiscarded ? '&include_discarded=1' : ''}`),
    refetchInterval: 5000,
  });

  const clear = useMutation({
    mutationFn: () => api.del(`/profiles/${profile.id}/logs`),
    onSuccess: () => {
      setChannel('');
      void qc.invalidateQueries({ queryKey: ['profile-logs', profile.id] });
      void qc.invalidateQueries({ queryKey: ['profiles'] });
    },
  });

  const logs = logsQ.data ?? [];
  const channels = useMemo(() => [...new Set(logs.map(channelLabel))], [logs]);
  const visible = channel ? logs.filter((l) => channelLabel(l) === channel) : logs;

  const groups = useMemo(() => {
    const map = new Map<string, BotLog[]>();
    for (const l of visible) {
      const k = channelLabel(l);
      map.set(k, [...(map.get(k) ?? []), l]);
    }
    return [...map.entries()];
  }, [visible]);

  return (
    <Modal
      wide
      title={`Lo que ${profile.name} pensaba decir`}
      onClose={onClose}
      footer={
        <>
          <Button
            variant="ghost"
            icon={Trash2}
            className="mr-auto"
            disabled={logs.length === 0 || clear.isPending}
            onClick={async () => {
              if (await confirm({ title: 'Borrar historial', message: `Se borrarán todos los mensajes registrados de ${profile.name}.`, confirmLabel: 'Borrar', danger: true }))
                clear.mutate();
            }}
          >
            Borrar historial
          </Button>
          <Button variant="primary" onClick={onClose}>
            Cerrar
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <div className="flex flex-wrap items-center gap-4">
          <Select value={channel} onChange={(e) => setChannel(e.target.value)} className="w-56" aria-label="Canal">
            <option value="">Todos los canales</option>
            {channels.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
          <Checkbox label="Mostrar descartados" checked={showDiscarded} onChange={setShowDiscarded} />
        </div>

        <ErrorBox error={logsQ.error ?? clear.error} />

        {logs.length === 0 && !logsQ.isLoading ? (
          <Empty icon={MessageSquareText} title="Sin mensajes todavía">
            Cuando este perfil escuche un canal, aquí verás lo que la IA pensó decir y qué frase lo provocó.
          </Empty>
        ) : (
          <div className="grid max-h-[60vh] gap-6 overflow-y-auto pr-1">
            {groups.map(([name, items]) => (
              <section key={name}>
                <h3 className="mb-2 flex items-baseline justify-between text-sm font-semibold text-fg">
                  {name}
                  <span className="text-xs font-normal text-fg-subtle">
                    {items.length} {items.length === 1 ? 'mensaje' : 'mensajes'}
                  </span>
                </h3>
                <ol className="divide-y divide-line rounded-lg border border-line">
                  {items.map((l) => (
                    <li key={l.id} className="grid gap-1.5 px-4 py-3">
                      <div className="flex items-center justify-between gap-3 text-xs text-fg-subtle">
                        <time dateTime={l.created_at} title={new Date(l.created_at).toLocaleString()}>
                          {whenLabel(l.created_at)}
                        </time>
                        <span className="flex min-w-0 items-center gap-3">
                          {l.model && <span className="truncate font-mono">{l.model}</span>}
                          {l.channel_id && l.broadcast_id && (
                            <Link
                              to={`/canales/${l.channel_id}/transmisiones/${l.broadcast_id}?t=${encodeURIComponent(l.created_at)}`}
                              className="inline-flex shrink-0 items-center gap-0.5 text-accent hover:underline"
                            >
                              Ver en la transcripción
                              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                            </Link>
                          )}
                        </span>
                      </div>
                      {l.trigger_text && (
                        <p className="text-sm text-fg-muted">
                          <span className="text-fg-subtle">Escuchó: </span>«{l.trigger_text}»
                        </p>
                      )}
                      <p className={l.status === 'discarded' ? 'text-sm text-fg-subtle line-through decoration-fg-subtle/50' : 'text-sm text-fg'}>
                        {l.text}
                      </p>
                      {l.status === 'discarded' && (
                        <p className="text-xs text-warn">Descartado{l.reason === 'duplicate' ? ' por repetido' : ''}{l.detail ? ` · ${l.detail}` : ''}</p>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
