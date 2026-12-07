import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Route, Routes, useNavigate, useParams } from 'react-router';
import { ArrowLeft, AudioLines, ChevronRight, ExternalLink, MonitorPlay, Play, Square, Trash2, TriangleAlert } from 'lucide-react';
import { api, ApiError, type Broadcast, type Channel, type SwarmStatus } from '../lib/api.ts';
import { dayLabel, durationLabel, plural, timeLabel } from '../lib/format.ts';
import { ChannelStatus, LANGUAGES, PLATFORM_LABEL, PlatformIcon } from '../components/channel.tsx';
import { useDialogs } from '../components/dialogs.tsx';
import { ProfilePicker } from '../components/ProfilePicker.tsx';
import { Button, Card, Checkbox, Empty, ErrorBox, ErrorState, Field, Input, LoadingPage, LoadingRows, Modal, Select, Status, cx, useTitle } from '../components/ui.tsx';

const LISTEN_STATE: Record<string, string> = {
  live: 'Recibiendo audio',
  connecting: 'Conectando con el stream…',
  backoff: 'Reintentando conexión…',
  stopped: 'Parado',
};

export function useChannel(id: string) {
  return useQuery({
    queryKey: ['channel', id],
    queryFn: () => api.get<Channel>(`/channels/${id}`),
    refetchInterval: (q) => (q.state.data?.listen_state === 'listening' ? 5000 : 30_000),
    retry: (n, err) => !(err instanceof ApiError && err.status === 404) && n < 2,
  });
}

export function ChannelDetailPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const channelQ = useChannel(id);
  const { confirm } = useDialogs();
  const [starting, setStarting] = useState(false);
  const c = channelQ.data;
  useTitle(c?.name);

  const stop = useMutation({
    mutationFn: () => api.post<Channel>(`/channels/${id}/stop`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['channel', id] });
      void qc.invalidateQueries({ queryKey: ['channels'] });
      void qc.invalidateQueries({ queryKey: ['broadcasts', id] });
    },
  });

  if (channelQ.error instanceof ApiError && channelQ.error.status === 404) {
    return (
      <Empty icon={AudioLines} title="Este canal no existe" action={<Link to="/canales" className="text-sm text-accent hover:underline">Volver a Canales</Link>}>
        Puede que lo hayas eliminado.
      </Empty>
    );
  }
  if (!c) {
    return channelQ.isLoading ? (
      <LoadingPage label="Cargando canal…" />
    ) : (
      <ErrorState error={channelQ.error} onRetry={() => void channelQ.refetch()} title="No se pudo cargar el canal" />
    );
  }

  const listening = c.listen_state === 'listening';
  const noAudio = listening && c.listen && c.listen.bytes === 0 && c.listen.error;
  const isHttp = /^https?:\/\//i.test(c.url);

  const tab = (to: string, label: string, end = false) => (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cx('-mb-px border-b-2 px-1 pb-2.5 text-sm font-medium transition-colors', isActive ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg')
      }
    >
      {label}
    </NavLink>
  );

  return (
    <>
      <Link to="/canales" className="mb-4 inline-flex items-center gap-1.5 text-sm text-fg-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden />
        Canales
      </Link>

      <header className="mb-6 flex flex-wrap items-start gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-raised text-fg-muted">
          <PlatformIcon platform={c.platform} className="h-6 w-6" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="truncate text-xl font-semibold tracking-tight text-fg">{c.name}</h1>
            <ChannelStatus channel={c} />
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-fg-subtle">
            <span className="shrink-0">{PLATFORM_LABEL[c.platform]}</span>
            <span aria-hidden>·</span>
            {isHttp ? (
              <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 hover:text-fg" title="Abrir en el navegador">
                <span className="truncate">{c.url.replace(/^https?:\/\/(www\.)?/, '')}</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
              </a>
            ) : (
              <span className="truncate">{c.url}</span>
            )}
          </div>
        </div>
        {listening ? (
          <Button
            icon={Square}
            disabled={stop.isPending}
            onClick={async () => {
              const open = c.browsers?.open ?? 0;
              if (
                open > 0 &&
                !(await confirm({
                  title: 'Detener escucha',
                  message: open === 1 ? 'También se cerrará el navegador que se abrió con este canal.' : `También se cerrarán los ${open} navegadores que se abrieron con este canal.`,
                  confirmLabel: 'Detener y cerrar',
                }))
              )
                return;
              stop.mutate();
            }}
          >
            {stop.isPending ? 'Deteniendo…' : 'Detener escucha'}
          </Button>
        ) : (
          <Button variant="primary" icon={Play} onClick={() => setStarting(true)}>
            Empezar a escuchar
          </Button>
        )}
      </header>

      <div className="mb-6 grid gap-3">
        <ErrorBox error={stop.error} />
        {listening && !noAudio && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 rounded-lg border border-line bg-surface px-4 py-3 text-sm">
            <Status tone="live" pulse>
              {c.listen?.state ? (LISTEN_STATE[c.listen.state] ?? c.listen.state) : 'Escuchando'}
            </Status>
            <span className="text-fg-muted">
              {c.profile_ids.length ? `Con ${plural(c.profile_ids.length, 'perfil', 'perfiles')}` : 'Solo transcripción, sin perfiles'}
            </span>
            {c.listen && <span className="text-fg-subtle">{plural(c.listen.finals, 'frase transcrita', 'frases transcritas')} en esta sesión</span>}
            {c.browsers && (
              <Link to="/navegadores/abiertos" className="ml-auto inline-flex items-center gap-1.5 text-fg-muted hover:text-fg">
                <MonitorPlay className="h-4 w-4" aria-hidden />
                {c.browsers.open} de {plural(c.browsers.total, 'navegador abierto', 'navegadores abiertos')}
              </Link>
            )}
          </div>
        )}
        {noAudio && (
          <div role="alert" className="flex gap-3 rounded-lg border border-warn/30 bg-warn-soft px-4 py-3 text-sm">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />
            <div className="min-w-0">
              <p className="font-medium text-warn">No llega audio de este canal</p>
              <p className="mt-0.5 text-fg-muted">
                Listen no consigue leer el stream. Comprueba que el canal está en directo. Si es una web con reproductor propio, usa la URL directa del audio (.mp3, .aac o .m3u8).
              </p>
              <p className="mt-1 truncate font-mono text-xs text-fg-subtle" title={c.listen?.error ?? ''}>
                {c.listen?.error}
              </p>
            </div>
          </div>
        )}
        {c.listen_error && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
            {c.listen_state === 'error' ? 'No se pudo empezar a escuchar: ' : ''}
            {c.listen_error}
          </div>
        )}
      </div>

      <nav className="mb-6 flex gap-6 border-b border-line" aria-label="Secciones del canal">
        {tab(`/canales/${id}`, 'Transmisiones', true)}
        {tab(`/canales/${id}/perfiles`, c.profile_ids.length ? `Perfiles (${c.profile_ids.length})` : 'Perfiles')}
        {tab(`/canales/${id}/ajustes`, 'Ajustes')}
      </nav>

      <Routes>
        <Route index element={<BroadcastList channel={c} onStart={() => setStarting(true)} />} />
        <Route path="perfiles" element={<ChannelProfiles channel={c} />} />
        <Route path="ajustes" element={<ChannelSettings channel={c} />} />
      </Routes>

      {starting && <StartListeningDialog channel={c} onClose={() => setStarting(false)} />}
    </>
  );
}

// ---------------------------------------------------------------------------

function BroadcastList({ channel, onStart }: { channel: Channel; onStart: () => void }) {
  const q = useQuery({
    queryKey: ['broadcasts', channel.id],
    queryFn: () => api.get<Broadcast[]>(`/channels/${channel.id}/broadcasts`),
    refetchInterval: channel.listen_state === 'listening' ? 10_000 : false,
  });

  const days = useMemo(() => {
    const out: { day: string; items: Broadcast[] }[] = [];
    for (const b of q.data ?? []) {
      const d = dayLabel(b.started_at);
      const last = out[out.length - 1];
      if (last?.day === d) last.items.push(b);
      else out.push({ day: d, items: [b] });
    }
    return out;
  }, [q.data]);

  if (q.isLoading) return <LoadingRows rows={3} label="Cargando transmisiones…" />;
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="No se pudieron cargar las transmisiones" />;
  if (q.data?.length === 0) {
    return (
      <Empty
        icon={AudioLines}
        title={channel.listen_state === 'listening' ? 'Esperando la primera frase' : 'Todavía no hay transmisiones'}
        action={
          channel.listen_state !== 'listening' && (
            <Button variant="primary" icon={Play} onClick={onStart}>
              Empezar a escuchar
            </Button>
          )
        }
      >
        {channel.listen_state === 'listening'
          ? 'En cuanto Listen transcriba algo aparecerá aquí la transmisión de hoy.'
          : 'Cada vez que escuches este canal se guardará una transmisión con su transcripción y lo que pensó decir cada perfil.'}
      </Empty>
    );
  }

  return (
    <div className="grid gap-8">
      {days.map(({ day, items }) => (
        <section key={day}>
          <h2 className="mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">{day}</h2>
          <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
            {items.map((b) => (
              <li key={b.id}>
                <Link to={`/canales/${channel.id}/transmisiones/${b.id}`} className="flex items-center gap-4 px-5 py-4 hover:bg-raised/50">
                  <div className="w-40 shrink-0">
                    <div className="font-medium text-fg tabular-nums">
                      {timeLabel(b.started_at)} – {b.live ? 'ahora' : timeLabel(b.last_activity_at)}
                    </div>
                    <div className="text-xs text-fg-subtle">{durationLabel(b.duration_ms)}</div>
                  </div>
                  <div className="min-w-0 flex-1">{b.live && <Status tone="live" pulse>En vivo</Status>}</div>
                  <div className="hidden text-right text-sm sm:block">
                    <div className="text-fg-muted">{plural(b.transcript_count ?? 0, 'frase', 'frases')}</div>
                    <div className="text-xs text-fg-subtle">
                      {plural(b.message_count ?? 0, 'mensaje de la IA', 'mensajes de la IA')}
                      {b.discarded_count ? ` · ${b.discarded_count} descartados` : ''}
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

function useInvalidateChannel(id: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['channel', id] });
    void qc.invalidateQueries({ queryKey: ['channels'] });
  };
}

function StartListeningDialog({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const invalidate = useInvalidateChannel(channel.id);
  const [selected, setSelected] = useState(() => new Set(channel.profile_ids));
  const [openBrowsers, setOpenBrowsers] = useState(false);
  const [browsersError, setBrowsersError] = useState<string | null>(null);
  const swarm = useQuery({ queryKey: ['swarm-status'], queryFn: () => api.get<SwarmStatus>('/swarm/status') });
  const start = useMutation({
    mutationFn: () =>
      api.post<Channel & { browsers_error: string | null }>(`/channels/${channel.id}/listen`, {
        profile_ids: [...selected],
        open_browsers: openBrowsers && selected.size > 0,
      }),
    onSuccess: (res) => {
      if (res.browsers_error) setBrowsersError(res.browsers_error);
      else onClose();
    },
    onSettled: invalidate,
  });

  if (browsersError) {
    return (
      <Modal title="Escuchando, pero sin navegadores" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Entendido</Button>}>
        <p className="text-sm text-fg-muted">El canal ya se está escuchando, pero no se pudieron abrir los navegadores:</p>
        <p className="mt-2 text-sm text-warn">{browsersError}</p>
      </Modal>
    );
  }
  const s = swarm.data;
  const listenDown = s && (!s.listen.configured || !s.listen.ok);
  const agentsDown = s && selected.size > 0 && (!s.agents.configured || !s.agents.ok);

  return (
    <Modal
      wide
      title={`Escuchar ${channel.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" icon={Play} disabled={start.isPending} onClick={() => start.mutate()}>
            {start.isPending ? 'Conectando…' : selected.size ? `Escuchar con ${plural(selected.size, 'perfil', 'perfiles')}` : 'Solo transcribir'}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <p className="text-sm text-fg-muted">
          Elige qué perfiles participan. Cada uno reaccionará a lo que se dice con su personalidad, y aquí verás lo que pensó decir. Sin perfiles, solo se
          guarda la transcripción.
        </p>
        <ProfilePicker value={selected} onChange={setSelected} />
        <Checkbox
          label="Abrir también sus navegadores en el canal"
          hint={
            selected.size
              ? 'Se abren de forma escalonada en Donut, en la URL del canal. Al detener la escucha se cierran.'
              : 'Elige al menos un perfil para abrir navegadores.'
          }
          checked={openBrowsers && selected.size > 0}
          onChange={setOpenBrowsers}
        />
        {listenDown && (
          <p className="text-sm text-warn">Swarm Listen no responde: no se podrá transcribir hasta que esté en marcha.</p>
        )}
        {!listenDown && agentsDown && (
          <p className="text-sm text-warn">Swarm Agents no responde: se transcribirá, pero los perfiles no generarán mensajes.</p>
        )}
        <ErrorBox error={start.error} />
      </div>
    </Modal>
  );
}

function ChannelProfiles({ channel }: { channel: Channel }) {
  const invalidate = useInvalidateChannel(channel.id);
  const [selected, setSelected] = useState(() => new Set(channel.profile_ids));
  const saved = useMemo(() => new Set(channel.profile_ids), [channel.profile_ids]);
  const dirty = selected.size !== saved.size || [...selected].some((id) => !saved.has(id));

  useEffect(() => {
    if (!dirty) setSelected(new Set(channel.profile_ids));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.profile_ids]);

  const save = useMutation({
    mutationFn: () => api.put<Channel>(`/channels/${channel.id}/profiles`, { profile_ids: [...selected] }),
    onSettled: invalidate,
  });

  return (
    <div className="grid max-w-3xl gap-4">
      <p className="text-sm text-fg-muted">
        Los perfiles que participan cuando escuchas este canal.
        {channel.listen_state === 'listening' ? ' Está escuchando ahora: los cambios se aplican al guardar.' : ''}
      </p>
      <ProfilePicker value={selected} onChange={setSelected} maxHeight="max-h-[50vh]" />
      <div className="flex items-center gap-3">
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'Guardando…' : 'Guardar perfiles'}
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => setSelected(new Set(channel.profile_ids))}>
            Descartar cambios
          </Button>
        )}
        {save.isSuccess && !dirty && <Status tone="ok">Guardado</Status>}
      </div>
      <ErrorBox error={save.error} />
    </div>
  );
}

function ChannelSettings({ channel }: { channel: Channel }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const invalidate = useInvalidateChannel(channel.id);
  const { confirm } = useDialogs();
  const [name, setName] = useState(channel.name);
  const [url, setUrl] = useState(channel.url);
  const [language, setLanguage] = useState(channel.language ?? '');
  const listening = channel.listen_state === 'listening';
  const dirty = name.trim() !== channel.name || url.trim() !== channel.url || language !== (channel.language ?? '');

  const save = useMutation({
    mutationFn: () =>
      api.patch<Channel>(`/channels/${channel.id}`, {
        name: name.trim(),
        language: language || null,
        ...(url.trim() !== channel.url ? { url: url.trim() } : {}),
      }),
    onSettled: invalidate,
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/channels/${channel.id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['channels'] });
      navigate('/canales');
    },
  });

  return (
    <div className="grid max-w-2xl gap-6">
      <Card title="Datos del canal">
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (dirty && name.trim()) save.mutate();
          }}
        >
          <Field label="Nombre">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="URL" hint={listening ? 'Detén la escucha para cambiar la URL.' : 'Al cambiarla, las transmisiones anteriores se conservan.'}>
            <Input value={url} disabled={listening} onChange={(e) => setUrl(e.target.value)} />
          </Field>
          <Field label="Idioma del audio" hint="Se aplica la próxima vez que empieces a escuchar.">
            <Select value={language} onChange={(e) => setLanguage(e.target.value)}>
              {LANGUAGES.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" disabled={!dirty || !name.trim() || save.isPending}>
              {save.isPending ? 'Guardando…' : 'Guardar cambios'}
            </Button>
            {save.isSuccess && !dirty && <Status tone="ok">Guardado</Status>}
          </div>
          <ErrorBox error={save.error} />
        </form>
      </Card>

      <Card title="Eliminar canal" description="Se borran sus transmisiones y transcripciones. Los mensajes de la IA se conservan en cada perfil.">
        <Button
          variant="danger"
          icon={Trash2}
          disabled={listening || remove.isPending}
          title={listening ? 'Detén la escucha antes de eliminarlo' : undefined}
          onClick={async () => {
            if (await confirm({ title: `Eliminar «${channel.name}»`, message: 'Esta acción no se puede deshacer.', confirmLabel: 'Eliminar canal', danger: true }))
              remove.mutate();
          }}
        >
          Eliminar canal
        </Button>
        <ErrorBox error={remove.error} />
      </Card>
    </div>
  );
}
