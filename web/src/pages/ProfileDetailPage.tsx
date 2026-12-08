import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Route, Routes, useNavigate, useParams } from 'react-router';
import { ArrowLeft, ArrowUpRight, CopyPlus, MessageSquareText, Play, Square, Trash2, Users } from 'lucide-react';
import { api, ApiError, type BotLog, type Channel, type Os, type PersonaFormat, type Profile, type ProfileUsage } from '../lib/api.ts';
import { dayLabel, plural, timeLabel, tokenCount, tokenLabel, whenLabel } from '../lib/format.ts';
import { PlatformIcon } from '../components/channel.tsx';
import { CloneDialog } from '../components/CloneDialog.tsx';
import { useDialogs } from '../components/dialogs.tsx';
import { OS_OPTIONS, useProxies } from '../components/ProfileEditor.tsx';
import { OS_LABEL, ProfileState } from '../components/profile.tsx';
import { TagInput } from '../components/TagInput.tsx';
import { Button, Card, Checkbox, Empty, ErrorBox, ErrorState, Field, Input, LoadingPage, LoadingRows, Menu, Select, Status, StatusDot, TagChip, Textarea, cx, useTitle } from '../components/ui.tsx';

function useProfile(id: string) {
  return useQuery({
    queryKey: ['profile', id],
    queryFn: () => api.get<Profile>(`/profiles/${id}`),
    retry: (n, err) => !(err instanceof ApiError && err.status === 404) && n < 2,
  });
}

function useInvalidateProfile(id: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['profile', id] });
    void qc.invalidateQueries({ queryKey: ['profiles'] });
    void qc.invalidateQueries({ queryKey: ['tags'] });
  };
}

export function ProfileDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { confirm } = useDialogs();
  const invalidate = useInvalidateProfile(id);
  const profileQ = useProfile(id);
  const [cloning, setCloning] = useState(false);
  const p = profileQ.data;
  useTitle(p?.name);

  const run = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onSettled: invalidate });

  if (profileQ.error instanceof ApiError && profileQ.error.status === 404) {
    return (
      <Empty icon={Users} title="Este perfil no existe" action={<Link to="/perfiles" className="text-sm text-accent hover:underline">Volver a Perfiles</Link>}>
        Puede que lo hayas eliminado.
      </Empty>
    );
  }
  if (!p) {
    return profileQ.isLoading ? (
      <LoadingPage label="Cargando perfil…" />
    ) : (
      <ErrorState error={profileQ.error} onRetry={() => void profileQ.refetch()} title="No se pudo cargar el perfil" />
    );
  }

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
      <Link to="/perfiles" className="mb-4 inline-flex items-center gap-1.5 text-sm text-fg-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden />
        Perfiles
      </Link>

      <header className="mb-6 flex flex-wrap items-start gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-raised text-lg font-semibold text-fg-muted" aria-hidden>
          {p.name.trim().charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 className="truncate text-xl font-semibold tracking-tight text-fg">{p.name}</h1>
            <ProfileState p={p} />
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-sm text-fg-subtle">
            {p.engine.os && <span className="mr-1">{OS_LABEL[p.engine.os]}</span>}
            {p.tags.map((t) => (
              <TagChip key={t} name={t} />
            ))}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {p.session ? (
            <Button icon={Square} onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/stop`))}>
              Cerrar navegador
            </Button>
          ) : (
            <Button
              icon={Play}
              disabled={!p.donut_id || run.isPending}
              title={!p.donut_id ? 'Todavía no está creado en Donut' : undefined}
              onClick={() => run.mutate(() => api.post(`/profiles/${p.id}/launch`, {}))}
            >
              Abrir navegador
            </Button>
          )}
          <Menu
            label={`Más acciones para ${p.name}`}
            items={[
              { label: 'Clonar', icon: CopyPlus, disabled: !p.donut_id, onSelect: () => setCloning(true) },
              {
                label: 'Eliminar',
                icon: Trash2,
                danger: true,
                onSelect: async () => {
                  const ok = await confirm({
                    title: `Eliminar «${p.name}»`,
                    message: 'Donut lo moverá a su papelera. Los mensajes registrados por la IA también se borran.',
                    confirmLabel: 'Eliminar',
                    danger: true,
                  });
                  if (ok) run.mutate(() => api.del(`/profiles/${p.id}`).then(() => navigate('/perfiles')));
                },
              },
            ]}
          />
        </div>
      </header>

      {run.error != null && (
        <div className="mb-4">
          <ErrorBox error={run.error} />
        </div>
      )}

      <nav className="mb-6 flex gap-6 border-b border-line" aria-label="Secciones del perfil">
        {tab(`/perfiles/${id}`, p.log_count ? `Actividad (${p.log_count.toLocaleString('es')})` : 'Actividad', true)}
        {tab(`/perfiles/${id}/personalidad`, 'Personalidad')}
        {tab(`/perfiles/${id}/ajustes`, 'Ajustes')}
      </nav>

      <Routes>
        <Route index element={<Activity profile={p} />} />
        <Route path="personalidad" element={<Personality key={p.id} profile={p} />} />
        <Route path="ajustes" element={<ProfileSettings key={p.id} profile={p} />} />
      </Routes>

      {cloning && <CloneDialog profile={p} onClose={() => setCloning(false)} />}
    </>
  );
}

// ---------------------------------------------------------------------------
// Actividad: lo que la IA pensaba decir
// ---------------------------------------------------------------------------

const PERIODS = [
  { value: '1', label: 'Hoy' },
  { value: '7', label: 'Últimos 7 días' },
  { value: '30', label: 'Últimos 30 días' },
  { value: '', label: 'Todo' },
];

function periodStart(days: string): string | null {
  if (!days) return null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (Number(days) - 1));
  return d.toISOString();
}

const LIMIT = 500;

function Activity({ profile }: { profile: Profile }) {
  const qc = useQueryClient();
  const { confirm } = useDialogs();
  const [channelId, setChannelId] = useState('');
  const [period, setPeriod] = useState('7');
  const [showDiscarded, setShowDiscarded] = useState(false);

  const channels = useQuery({ queryKey: ['channels'], queryFn: () => api.get<Channel[]>('/channels') });
  const participates = (channels.data ?? []).filter((c) => c.profile_ids.includes(profile.id));

  const from = periodStart(period);
  const qs = new URLSearchParams({ limit: String(LIMIT) });
  if (channelId) qs.set('channel_id', channelId);
  if (from) qs.set('from', from);
  if (showDiscarded) qs.set('include_discarded', '1');

  const logsQ = useQuery({
    queryKey: ['profile-logs', profile.id, qs.toString()],
    queryFn: () => api.get<BotLog[]>(`/profiles/${profile.id}/logs?${qs}`),
    refetchInterval: 10_000,
  });

  // Mismos filtros que los mensajes: gasto total del periodo aunque haya más de 500 mensajes.
  const usageQs = new URLSearchParams();
  if (channelId) usageQs.set('channel_id', channelId);
  if (from) usageQs.set('from', from);
  const usageQ = useQuery({
    queryKey: ['profile-usage', profile.id, usageQs.toString()],
    queryFn: () => api.get<ProfileUsage>(`/profiles/${profile.id}/usage?${usageQs}`),
    refetchInterval: 10_000,
  });

  const clear = useMutation({
    mutationFn: () => api.del(`/profiles/${profile.id}/logs`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['profile-logs', profile.id] });
      void qc.invalidateQueries({ queryKey: ['profile', profile.id] });
      void qc.invalidateQueries({ queryKey: ['profiles'] });
    },
  });

  const logs = logsQ.data ?? [];

  // Agrupar por transmisión (más reciente primero) y, dentro, en orden cronológico.
  const groups = useMemo(() => {
    const map = new Map<string, BotLog[]>();
    for (const l of logs) {
      const key = l.broadcast_id ?? `${l.channel_id ?? l.stream_url ?? 'sin-canal'}:${dayLabel(l.created_at)}`;
      map.set(key, [...(map.get(key) ?? []), l]);
    }
    return [...map.entries()].map(([key, items]) => ({
      key,
      items: items.reverse(),
      tokens: items.reduce((acc, l) => acc + l.prompt_tokens + l.completion_tokens, 0),
    }));
  }, [logs]);

  return (
    <div className="grid gap-6">
      {participates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-fg-muted">Participa en</span>
          {participates.map((c) => (
            <Link
              key={c.id}
              to={`/canales/${c.id}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-fg hover:border-line-strong"
            >
              <PlatformIcon platform={c.platform} className="h-3.5 w-3.5 text-fg-muted" />
              {c.name}
              {c.listen_state === 'listening' && (
                <>
                  <StatusDot tone="live" pulse />
                  <span className="sr-only">(escuchando ahora)</span>
                </>
              )}
            </Link>
          ))}
        </div>
      ) : (
        channels.isSuccess && (
          <p className="text-sm text-fg-muted">
            No está asignado a ningún canal. Asígnalo desde la pestaña Perfiles de un{' '}
            <Link to="/canales" className="text-accent hover:underline">
              canal
            </Link>
            .
          </p>
        )
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Select value={channelId} onChange={(e) => setChannelId(e.target.value)} className="w-56" aria-label="Canal">
          <option value="">Todos los canales</option>
          {(channels.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <Select value={period} onChange={(e) => setPeriod(e.target.value)} className="w-48" aria-label="Periodo">
          {PERIODS.map((x) => (
            <option key={x.value} value={x.value}>
              {x.label}
            </option>
          ))}
        </Select>
        <Checkbox label="Mostrar descartados" checked={showDiscarded} onChange={setShowDiscarded} />
        <Button
          variant="ghost"
          size="sm"
          icon={Trash2}
          className="ml-auto"
          disabled={!profile.log_count || clear.isPending}
          onClick={async () => {
            if (await confirm({ title: 'Borrar historial', message: `Se borrarán todos los mensajes registrados de ${profile.name}, en todos los canales.`, confirmLabel: 'Borrar', danger: true }))
              clear.mutate();
          }}
        >
          Borrar historial
        </Button>
      </div>

      <ErrorBox error={clear.error} />

      {usageQ.data && (usageQ.data.total.messages > 0 || usageQ.data.total.total_tokens > 0) && (
        <p className="text-sm text-fg-muted">
          {PERIODS.find((x) => x.value === period)?.label ?? 'Periodo'}:{' '}
          <span className="text-fg">{plural(usageQ.data.total.messages, 'mensaje generado', 'mensajes generados')}</span>
          {' · '}
          <span className="text-fg">{tokenLabel(usageQ.data.total.total_tokens)}</span>
          {usageQ.data.total.discarded ? ` (+${plural(usageQ.data.total.discarded, 'descartado', 'descartados')})` : ''}
        </p>
      )}

      {logsQ.isLoading ? (
        <LoadingRows rows={3} label="Cargando mensajes…" />
      ) : logsQ.error && !logsQ.data ? (
        <ErrorState error={logsQ.error} onRetry={() => void logsQ.refetch()} title="No se pudieron cargar los mensajes" />
      ) : logs.length === 0 ? (
        profile.log_count || showDiscarded || channelId || period ? (
          <Empty icon={MessageSquareText} title="Nada en este periodo">
            Prueba con otro canal o amplía el periodo.
          </Empty>
        ) : (
          <Empty icon={MessageSquareText} title="Todavía no ha dicho nada">
            Cuando este perfil escuche un canal, aquí verás los mensajes que generó, si se enviaron al chat y qué frase los provocó.
          </Empty>
        )
      ) : (
        <div className="grid gap-8">
          {groups.map(({ key, items, tokens }) => {
            const first = items[0];
            const head = first.broadcast_started_at ?? first.created_at;
            return (
              <section key={key}>
                <header className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
                    {first.channel_platform && <PlatformIcon platform={first.channel_platform} className="h-4 w-4 text-fg-muted" />}
                    {first.channel_name ?? 'Sin canal'}
                    <span className="font-normal text-fg-subtle">· {whenLabel(head)}</span>
                    {tokens > 0 && (
                      <span className="font-normal text-fg-subtle tabular-nums" title="Tokens gastados en esta transmisión (prompt + respuesta)">
                        · {tokenCount(tokens)} tokens
                      </span>
                    )}
                  </h2>
                  {first.channel_id && first.broadcast_id && (
                    <Link to={`/canales/${first.channel_id}/transmisiones/${first.broadcast_id}`} className="inline-flex items-center gap-0.5 text-xs text-accent hover:underline">
                      Abrir transmisión
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                    </Link>
                  )}
                </header>
                <ol className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
                  {items.map((l) => (
                    <LogEntry key={l.id} l={l} />
                  ))}
                </ol>
              </section>
            );
          })}
          {logs.length >= LIMIT && <p className="text-center text-sm text-fg-subtle">Se muestran los {LIMIT} mensajes más recientes. Acota el periodo o el canal para ver más.</p>}
        </div>
      )}
    </div>
  );
}

function LogEntry({ l }: { l: BotLog }) {
  const discarded = l.status === 'discarded';
  const failed = l.reason === 'chat_failed';
  return (
    <li className="grid gap-1.5 px-5 py-4 sm:grid-cols-[4.5rem_1fr] sm:gap-4">
      <time dateTime={l.created_at} title={new Date(l.created_at).toLocaleString('es')} className="pt-0.5 text-sm text-fg-subtle tabular-nums">
        {timeLabel(l.created_at)}
      </time>
      <div className="grid min-w-0 gap-1.5">
        {l.trigger_text && (
          <p className="text-sm text-fg-muted">
            <span className="text-fg-subtle">Escuchó: </span>«{l.trigger_text}»
          </p>
        )}
        <p className={cx('text-[15px]', discarded ? 'text-fg-subtle line-through decoration-fg-subtle/50' : 'text-fg')}>{l.text}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
          {discarded ? (
            <span className="text-warn">
              Descartado{l.reason === 'duplicate' ? ' por repetido' : ''}
              {l.detail ? ` · ${l.detail}` : ''}
            </span>
          ) : l.reason === 'chat_sent' ? (
            <span className="text-accent">Enviado al chat</span>
          ) : l.reason === 'chat_pending' ? (
            <span className="text-warn">Esperando para enviar al chat</span>
          ) : failed ? (
            <span className="text-danger">No se pudo enviar al chat{l.detail ? ` · ${l.detail}` : ''}</span>
          ) : (
            <span>Pensaba decirlo{l.delay_ms ? ` a los ${Math.round(l.delay_ms / 1000)} s` : ''}</span>
          )}
          {l.model && <span className="font-mono">{l.model}</span>}
          {l.prompt_tokens + l.completion_tokens > 0 && (
            <span className="tabular-nums" title={`Prompt: ${l.prompt_tokens.toLocaleString('es')} · Respuesta: ${l.completion_tokens.toLocaleString('es')}`}>
              {tokenCount(l.prompt_tokens + l.completion_tokens)} tokens
            </span>
          )}
          {l.channel_id && l.broadcast_id && (
            <Link
              to={`/canales/${l.channel_id}/transmisiones/${l.broadcast_id}?t=${encodeURIComponent(l.created_at)}`}
              className="inline-flex items-center gap-0.5 text-accent hover:underline"
            >
              Ver en la transcripción
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
            </Link>
          )}
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Personalidad
// ---------------------------------------------------------------------------

function Personality({ profile }: { profile: Profile }) {
  const invalidate = useInvalidateProfile(profile.id);
  const [format, setFormat] = useState<PersonaFormat>(profile.persona_format);
  const [persona, setPersona] = useState(profile.persona_config);
  const dirty = persona !== profile.persona_config || format !== profile.persona_format;

  // Si cambia desde fuera (otra pestaña, Donut) y no hay cambios locales, actualiza.
  useEffect(() => {
    if (!dirty) {
      setPersona(profile.persona_config);
      setFormat(profile.persona_format);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.persona_config, profile.persona_format]);

  const jsonError = useMemo(() => {
    if (format !== 'json' || !persona.trim()) return null;
    try {
      JSON.parse(persona);
      return null;
    } catch (e) {
      return `JSON inválido: ${(e as Error).message}`;
    }
  }, [format, persona]);

  const save = useMutation({
    mutationFn: () => api.patch<Profile>(`/profiles/${profile.id}`, { persona_config: persona, persona_format: format, row_version: profile.row_version }),
    onSettled: invalidate,
  });

  return (
    <div className="grid max-w-4xl gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-2xl text-sm text-fg-muted">
          Es el system prompt del perfil: se envía tal cual a la IA cada vez que reacciona a un canal. Si quieres el prefijo «Bot - », inclúyelo aquí.
        </p>
        <Select value={format} onChange={(e) => setFormat(e.target.value as PersonaFormat)} className="w-32" aria-label="Formato">
          <option value="text">Texto</option>
          <option value="markdown">Markdown</option>
          <option value="json">JSON</option>
          <option value="yaml">YAML</option>
        </Select>
      </div>
      <Textarea
        rows={18}
        value={persona}
        onChange={(e) => setPersona(e.target.value)}
        spellCheck={false}
        aria-label="Personalidad"
        className="font-mono text-[13px] leading-relaxed"
        placeholder={'Bot - Lucía, 34 años, de Madrid.\nCompradora frecuente, curiosa, escribe frases cortas.'}
      />
      {jsonError && <p className="text-sm text-danger">{jsonError}</p>}
      <div className="flex items-center gap-3">
        <Button variant="primary" disabled={!dirty || !!jsonError || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? 'Guardando…' : 'Guardar personalidad'}
        </Button>
        {dirty && (
          <Button
            variant="ghost"
            onClick={() => {
              setPersona(profile.persona_config);
              setFormat(profile.persona_format);
            }}
          >
            Descartar cambios
          </Button>
        )}
        {save.isSuccess && !dirty && <Status tone="ok">Guardado</Status>}
        <span className="ml-auto text-xs text-fg-subtle">Solo se guarda en el Hub; Donut no la ve.</span>
      </div>
      <ErrorBox error={save.error} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ajustes: datos y navegador
// ---------------------------------------------------------------------------

function ProfileSettings({ profile }: { profile: Profile }) {
  const invalidate = useInvalidateProfile(profile.id);
  const { data: proxies = [], error: proxiesError } = useProxies();
  const osLocked = !!profile.donut_id;
  const initial = useMemo(
    () => ({
      name: profile.name,
      description: profile.description ?? '',
      tags: profile.tags,
      os: (profile.engine.os ?? 'windows') as Os,
      proxyId: profile.engine.proxy_id ?? '',
      startUrls: profile.engine.start_urls.join('\n'),
    }),
    [profile],
  );
  const [form, setForm] = useState(initial);
  const [base, setBase] = useState(initial);
  // Cambios externos (otra pestaña, Donut): se adoptan si no hay ediciones locales.
  useEffect(() => {
    if (JSON.stringify(form) === JSON.stringify(base)) setForm(initial);
    setBase(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial]);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);

  const save = useMutation({
    mutationFn: () =>
      api.patch<Profile>(`/profiles/${profile.id}`, {
        name: form.name.trim(),
        description: form.description.trim() || null,
        tags: form.tags,
        engine: {
          ...(osLocked ? {} : { os: form.os }),
          proxy_id: form.proxyId || null,
          start_urls: form.startUrls.split('\n').map((s) => s.trim()).filter(Boolean),
        },
        row_version: profile.row_version,
      }),
    onSettled: invalidate,
  });

  return (
    <form
      className="grid max-w-3xl gap-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && form.name.trim()) save.mutate();
      }}
    >
      <Card title="Datos">
        <div className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Nombre">
              <Input value={form.name} onChange={(e) => set('name', e.target.value)} />
            </Field>
            <Field label="Descripción" hint="Opcional. Se muestra en la lista de perfiles.">
              <Input value={form.description} onChange={(e) => set('description', e.target.value)} />
            </Field>
          </div>
          <Field label="Tags" hint="Sin espacios. Usa grupo:valor para agrupar (geo:es, env:staging).">
            <TagInput value={form.tags} onChange={(t) => set('tags', t)} />
          </Field>
        </div>
      </Card>

      <Card title="Navegador" description="Cómo se abre este perfil en Donut.">
        <div className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Sistema operativo" hint={osLocked ? 'Fijo tras crear el perfil. Clónalo para cambiarlo.' : 'Wayfern genera una identidad coherente con este sistema.'}>
              <Select value={form.os} disabled={osLocked} onChange={(e) => set('os', e.target.value as Os)}>
                {OS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Proxy" hint="Los proxies se gestionan en Donut." error={proxiesError ? 'No se pudo leer la lista de proxies de Donut' : null}>
              <Select value={form.proxyId} onChange={(e) => set('proxyId', e.target.value)}>
                <option value="">Sin proxy (conexión directa)</option>
                {proxies.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                    {x.type ? ` · ${x.type}` : ''}
                  </option>
                ))}
                {form.proxyId && !proxies.some((x) => x.id === form.proxyId) && <option value={form.proxyId}>{form.proxyId}</option>}
              </Select>
            </Field>
          </div>
          <Field label="URLs de inicio" hint="Una por línea. Se abren al lanzar el perfil si el lote no indica otra.">
            <Textarea rows={3} value={form.startUrls} onChange={(e) => set('startUrls', e.target.value)} className="font-mono text-[13px]" placeholder="https://…" />
          </Field>
          {profile.last_launched_at && <p className="text-xs text-fg-subtle">Último uso: {whenLabel(profile.last_launched_at)}</p>}
        </div>
      </Card>

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={!dirty || !form.name.trim() || save.isPending}>
          {save.isPending ? 'Guardando…' : 'Guardar cambios'}
        </Button>
        {dirty && (
          <Button variant="ghost" onClick={() => setForm(initial)}>
            Descartar cambios
          </Button>
        )}
        {save.isSuccess && !dirty && <Status tone="ok">Guardado</Status>}
      </div>
      <ErrorBox error={save.error} />
    </form>
  );
}
