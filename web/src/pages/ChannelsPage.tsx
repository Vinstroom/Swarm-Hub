import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { Copy, Pencil, Plus, Radio, Trash2 } from 'lucide-react';
import { api, type Channel } from '../lib/api.ts';
import { durationLabel, plural, timeLabel, whenLabel } from '../lib/format.ts';
import { CONTEXT_EXAMPLE, CONTEXT_MAX_CHARS, ChannelStatus, LANGUAGES, PLATFORM_LABEL, PlatformIcon } from '../components/channel.tsx';
import { useDialogs } from '../components/dialogs.tsx';
import { Button, Empty, ErrorBox, ErrorState, Field, Input, LoadingRows, Menu, Modal, PageHeader, Select, Textarea, useTitle } from '../components/ui.tsx';


export function ChannelsPage() {
  const qc = useQueryClient();
  const { confirm, prompt } = useDialogs();
  const [adding, setAdding] = useState(false);
  useTitle('Canales');
  const channels = useQuery({ queryKey: ['channels'], queryFn: () => api.get<Channel[]>('/channels'), refetchInterval: 10_000 });

  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['channels'] }),
  });

  const list = channels.data ?? [];
  const sorted = [...list].sort(
    (a, b) =>
      Number(b.listen_state === 'listening') - Number(a.listen_state === 'listening') ||
      (b.last_broadcast?.last_activity_at ?? '').localeCompare(a.last_broadcast?.last_activity_at ?? '') ||
      a.name.localeCompare(b.name),
  );

  return (
    <>
      <PageHeader
        title="Canales"
        description="Los streams y radios que escuchan tus perfiles. Cada transmisión queda guardada con su transcripción y lo que dijo la IA."
        actions={
          list.length > 0 && (
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
              Añadir canal
            </Button>
          )
        }
      />

      <div className="mb-4">
        <ErrorBox error={run.error} />
      </div>

      {channels.isLoading ? (
        <LoadingRows rows={3} label="Cargando canales…" />
      ) : channels.error && !channels.data ? (
        <ErrorState error={channels.error} onRetry={() => void channels.refetch()} title="No se pudieron cargar los canales" />
      ) : list.length === 0 ? (
        <Empty
          icon={Radio}
          title="Aún no tienes canales"
          action={
            <Button variant="primary" icon={Plus} onClick={() => setAdding(true)}>
              Añadir canal
            </Button>
          }
        >
          Guarda la URL de un canal de Twitch, YouTube, Kick o una radio. Desde ahí podrás escucharlo y revisar cada transmisión.
        </Empty>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
          {sorted.map((c) => (
            <li key={c.id} className="relative flex items-center gap-4 px-5 py-4 hover:bg-raised/50">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-raised text-fg-muted">
                <PlatformIcon platform={c.platform} className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link to={`/canales/${c.id}`} className="truncate font-medium text-fg after:absolute after:inset-0 hover:text-accent">
                    {c.name}
                  </Link>
                  <ChannelStatus channel={c} />
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-2 text-sm text-fg-subtle">
                  <span className="shrink-0">{PLATFORM_LABEL[c.platform]}</span>
                  <span aria-hidden>·</span>
                  <span className="truncate" title={c.url}>
                    {c.url.replace(/^https?:\/\/(www\.)?/, '')}
                  </span>
                </div>
              </div>
              <div className="hidden w-56 shrink-0 text-right text-sm sm:block">
                {c.last_broadcast ? (
                  <>
                    <div className="text-fg-muted">{c.last_broadcast.live ? `En vivo desde las ${timeLabel(c.last_broadcast.started_at)}` : whenLabel(c.last_broadcast.started_at)}</div>
                    <div className="text-xs text-fg-subtle">
                      {durationLabel(c.last_broadcast.duration_ms)} · {plural(c.broadcast_count, 'transmisión', 'transmisiones')}
                    </div>
                  </>
                ) : (
                  <span className="text-fg-subtle">Sin transmisiones</span>
                )}
              </div>
              <div className="hidden w-24 shrink-0 text-right text-sm text-fg-subtle md:block">{plural(c.profile_ids.length, 'perfil', 'perfiles')}</div>
              <div className="relative z-10">
                <Menu
                  label={`Más acciones para ${c.name}`}
                  items={[
                    {
                      label: 'Renombrar',
                      icon: Pencil,
                      onSelect: async () => {
                        const name = await prompt({ title: 'Renombrar canal', label: 'Nombre', defaultValue: c.name, confirmLabel: 'Guardar' });
                        if (name) run.mutate(() => api.patch(`/channels/${c.id}`, { name }));
                      },
                    },
                    { label: 'Copiar URL', icon: Copy, onSelect: () => void navigator.clipboard.writeText(c.url) },
                    {
                      label: 'Eliminar',
                      icon: Trash2,
                      danger: true,
                      disabled: c.listen_state === 'listening',
                      onSelect: async () => {
                        const ok = await confirm({
                          title: `Eliminar «${c.name}»`,
                          message: 'Se borran sus transmisiones y transcripciones. Los mensajes de la IA se conservan en cada perfil.',
                          confirmLabel: 'Eliminar canal',
                          danger: true,
                        });
                        if (ok) run.mutate(() => api.del(`/channels/${c.id}`));
                      },
                    },
                  ]}
                />
              </div>
            </li>
          ))}
        </ul>
      )}

      {adding && <AddChannelDialog onClose={() => setAdding(false)} />}
    </>
  );
}

function AddChannelDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [language, setLanguage] = useState('');
  const [context, setContext] = useState('');
  const validUrl = /^(https?|rtmps?|srt):\/\/\S+$/i.test(url.trim());

  const create = useMutation({
    mutationFn: () =>
      api.post<Channel>('/channels', {
        url: url.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(language ? { language } : {}),
        ...(context.trim() ? { context: context.trim() } : {}),
      }),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: ['channels'] });
      onClose();
      navigate(`/canales/${c.id}`);
    },
  });

  return (
    <Modal
      title="Añadir canal"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" disabled={!validUrl || create.isPending} onClick={() => create.mutate()}>
            {create.isPending ? 'Guardando…' : 'Guardar canal'}
          </Button>
        </>
      }
    >
      <form
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (validUrl) create.mutate();
        }}
      >
        <Field
          label="URL del canal"
          hint="Página del canal (twitch.tv/…, youtube.com/@…/live, kick.com/…) o stream de audio directo (.mp3, .m3u8, rtmp://)."
          error={url.trim() && !validUrl ? 'Debe empezar por http://, https://, rtmp:// o srt://' : null}
        >
          <Input autoFocus value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.twitch.tv/nombre" />
        </Field>
        <Field label="Nombre" hint="Opcional. Si lo dejas vacío, se usa el nombre del canal de la URL.">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Idioma del audio">
          <Select value={language} onChange={(e) => setLanguage(e.target.value)}>
            {LANGUAGES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Sobre este canal" hint="Opcional. Quién lo lleva, de qué habla, cómo es su comunidad… La IA lo usa como contexto. Puedes añadirlo o cambiarlo después.">
          <Textarea rows={4} maxLength={CONTEXT_MAX_CHARS} value={context} onChange={(e) => setContext(e.target.value)} placeholder={`Por ejemplo: ${CONTEXT_EXAMPLE}`} />
        </Field>
        <ErrorBox error={create.error} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
