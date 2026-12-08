import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router';
import { ArrowDown, ArrowLeft, ChevronLeft, ChevronRight, Copy, Download, MessageSquareText, Search } from 'lucide-react';
import { api, type Broadcast, type MessageItem, type Timeline, type TimelineItem } from '../lib/api.ts';
import { dayLabel, durationLabel, plural, timeLabel, tokenLabel } from '../lib/format.ts';
import { useChannel } from './ChannelDetailPage.tsx';
import { Button, Checkbox, Empty, ErrorState, Input, LoadingPage, Segmented, Status, cx, useTitle } from '../components/ui.tsx';

type View = 'all' | 'transcript' | 'messages';

const clock = (iso: string) => new Date(iso).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function normalize(s: string) {
  return s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

/** Resalta las coincidencias de la búsqueda (sin distinguir mayúsculas ni tildes). */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = normalize(query.trim());
  if (!q) return <>{text}</>;
  const hay = normalize(text);
  const parts: ReactNode[] = [];
  let i = 0;
  for (let at = hay.indexOf(q); at !== -1; at = hay.indexOf(q, i)) {
    if (at > i) parts.push(text.slice(i, at));
    parts.push(
      <mark key={at} className="rounded-sm bg-warn/30 text-fg">
        {text.slice(at, at + q.length)}
      </mark>,
    );
    i = at + q.length;
  }
  parts.push(text.slice(i));
  return <>{parts}</>;
}

function deliveryLabel(it: MessageItem): string {
  if (it.status === 'discarded') return 'pensó decir, pero se descartó por repetido';
  if (it.reason === 'chat_sent') return 'enviado al chat';
  if (it.reason === 'chat_pending') return 'esperando para enviar al chat';
  if (it.reason === 'chat_failed') return 'no se pudo enviar al chat';
  return 'pensó decir';
}

function toText(items: TimelineItem[]): string {
  return items
    .map((it) =>
      it.kind === 'transcript'
        ? `[${clock(it.at)}] ${it.text}`
        : `[${clock(it.at)}] (IA, ${deliveryLabel(it)}) ${it.profile_name ?? 'Perfil'}: ${it.text}`,
    )
    .join('\n');
}

export function BroadcastPage() {
  const { id = '', bid = '' } = useParams();
  const [params] = useSearchParams();
  const focusAt = params.get('t');
  const channel = useChannel(id);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('all');
  const [showDiscarded, setShowDiscarded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [focusId, setFocusId] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const tl = useQuery({
    queryKey: ['timeline', id, bid],
    queryFn: () => api.get<Timeline>(`/channels/${id}/broadcasts/${bid}`),
    refetchInterval: (q) => (q.state.data?.broadcast.live ? 5000 : false),
  });
  const siblings = useQuery({
    queryKey: ['broadcasts', id],
    queryFn: () => api.get<Broadcast[]>(`/channels/${id}/broadcasts`),
  });

  const b = tl.data?.broadcast;
  useTitle(b ? `${channel.data?.name ?? 'Canal'} · ${dayLabel(b.started_at)} ${timeLabel(b.started_at)}` : null);
  const all = tl.data?.items ?? [];
  const counts = useMemo(
    () => ({
      transcript: all.filter((i) => i.kind === 'transcript').length,
      messages: all.filter((i) => i.kind === 'message' && i.status === 'emitted').length,
      discarded: all.filter((i) => i.kind === 'message' && i.status === 'discarded').length,
    }),
    [all],
  );

  const items = useMemo(() => {
    const q = normalize(query.trim());
    return all.filter((it) => {
      if (view === 'transcript' && it.kind !== 'transcript') return false;
      if (view === 'messages' && it.kind !== 'message') return false;
      if (it.kind === 'message' && it.status === 'discarded' && !showDiscarded) return false;
      return !q || normalize(it.text).includes(q);
    });
  }, [all, view, showDiscarded, query]);

  // Seguir el directo: si estabas al final, baja con el texto nuevo.
  useEffect(() => {
    const onScroll = () => setAtBottom(window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const follow = useRef(true);
  follow.current = atBottom;
  useLayoutEffect(() => {
    if (b?.live && follow.current && !focusAt && !query) endRef.current?.scrollIntoView({ block: 'end' });
  }, [items.length, b?.live, focusAt, query]);

  // Saltar a un instante concreto (?t=ISO), p. ej. desde los mensajes de un perfil.
  useEffect(() => {
    if (!focusAt || all.length === 0) return;
    const target = all.find((i) => i.at >= focusAt) ?? all[all.length - 1];
    setFocusId(target.id);
    requestAnimationFrame(() => document.getElementById(`it-${target.id}`)?.scrollIntoView({ block: 'center' }));
    const t = setTimeout(() => setFocusId(null), 4000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusAt, all.length > 0]);

  const list = siblings.data ?? [];
  const idx = list.findIndex((x) => x.id === bid);
  const newer = idx > 0 ? list[idx - 1] : null;
  const older = idx >= 0 && idx < list.length - 1 ? list[idx + 1] : null;

  const download = () => {
    const name = `${channel.data?.name ?? 'canal'}-${b ? new Date(b.started_at).toISOString().slice(0, 16).replace(':', 'h') : bid}.txt`;
    const url = URL.createObjectURL(new Blob([toText(items)], { type: 'text/plain;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name.replace(/[^\w.\-áéíóúñ]+/gi, '_') });
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <Link to={`/canales/${id}`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-fg-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden />
        {channel.data?.name ?? 'Canal'}
      </Link>

      {tl.isLoading ? (
        <LoadingPage label="Cargando transcripción…" />
      ) : !b ? (
        <ErrorState error={tl.error} onRetry={() => void tl.refetch()} title="No se pudo cargar la transmisión" />
      ) : (
        <>
          <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-xl font-semibold tracking-tight text-fg tabular-nums">
                  {dayLabel(b.started_at)}, {timeLabel(b.started_at)} – {b.live ? 'ahora' : timeLabel(b.last_activity_at)}
                </h1>
                {b.live && (
                  <Status tone="live" pulse>
                    En vivo
                  </Status>
                )}
              </div>
              <p className="mt-1 text-sm text-fg-muted">
                {durationLabel(b.duration_ms)} · {plural(counts.transcript, 'frase', 'frases')} · {plural(counts.messages, 'mensaje de la IA', 'mensajes de la IA')}
                {counts.discarded ? ` · ${counts.discarded} descartados` : ''}
              </p>
              {(b.profile_count ?? 0) > 0 && (
                <p className="mt-0.5 text-sm text-fg-muted">
                  {plural(b.profile_count ?? 0, 'perfil participó', 'perfiles participaron')}
                  {b.total_tokens ? ` · ${tokenLabel(b.total_tokens)} en total` : ''}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1">
              {older ? (
                <Link to={`/canales/${id}/transmisiones/${older.id}`} className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-sm text-fg-muted hover:bg-raised hover:text-fg">
                  <ChevronLeft className="h-4 w-4" aria-hidden />
                  Anterior
                </Link>
              ) : null}
              {newer ? (
                <Link to={`/canales/${id}/transmisiones/${newer.id}`} className="inline-flex h-8 items-center gap-1 rounded-md px-2.5 text-sm text-fg-muted hover:bg-raised hover:text-fg">
                  Siguiente
                  <ChevronRight className="h-4 w-4" aria-hidden />
                </Link>
              ) : null}
            </div>
          </header>

          <div className="sticky top-12 z-20 md:top-0 -mx-4 mb-4 flex flex-wrap items-center gap-3 border-b border-line bg-canvas/95 px-4 py-3 backdrop-blur md:-mx-8 md:px-8">
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-fg-subtle" aria-hidden />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar en la transmisión" aria-label="Buscar en la transmisión" className="pl-9" />
            </div>
            <Segmented
              value={view}
              onChange={setView}
              options={[
                { value: 'all', label: 'Todo' },
                { value: 'transcript', label: 'Transcripción' },
                { value: 'messages', label: 'Mensajes IA' },
              ]}
            />
            {counts.discarded > 0 && view !== 'transcript' && <Checkbox label="Descartados" checked={showDiscarded} onChange={setShowDiscarded} />}
            <div className="ml-auto flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                icon={Copy}
                disabled={!items.length}
                onClick={async () => {
                  await navigator.clipboard.writeText(toText(items));
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
              >
                {copied ? 'Copiado' : 'Copiar'}
              </Button>
              <Button size="sm" variant="ghost" icon={Download} disabled={!items.length} onClick={download}>
                Descargar .txt
              </Button>
            </div>
          </div>

          {query && (
            <p className="mb-3 text-sm text-fg-muted">
              {items.length ? plural(items.length, 'resultado', 'resultados') : 'Sin resultados'} para «{query.trim()}»
            </p>
          )}

          {all.length === 0 ? (
            <Empty icon={MessageSquareText} title="Sin contenido todavía">
              Esta transmisión aún no tiene frases transcritas.
            </Empty>
          ) : (
            <ol className="grid">
              {items.map((it) =>
                it.kind === 'transcript' ? (
                  <li
                    key={it.id}
                    id={`it-${it.id}`}
                    className={cx('grid grid-cols-[5.5rem_1fr] gap-3 rounded px-2 py-1.5 transition-colors', focusId === it.id && 'bg-accent-soft')}
                  >
                    <time dateTime={it.at} className="pt-0.5 font-mono text-xs text-fg-subtle tabular-nums">
                      {clock(it.at)}
                    </time>
                    <p className="text-[15px] leading-relaxed text-fg">
                      <Highlight text={it.text} query={query} />
                    </p>
                  </li>
                ) : (
                  <MessageRow key={it.id} it={it} query={query} focused={focusId === it.id} />
                ),
              )}
            </ol>
          )}
          <div ref={endRef} />

          {(tl.data?.usage?.length ?? 0) > 0 && (
            <section className="mt-10">
              <h2 className="mb-2 text-xs font-semibold tracking-wide text-fg-subtle uppercase">Perfiles en esta emisión</h2>
              <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
                {tl.data!.usage.map((u) => (
                  <li key={u.profile_id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-3 text-sm">
                    <Link to={`/perfiles/${u.profile_id}`} className="font-medium text-fg hover:text-accent">
                      {u.profile_name ?? 'Perfil eliminado'}
                    </Link>
                    <span className="text-fg-muted">
                      {plural(u.messages, 'mensaje', 'mensajes')}
                      {u.discarded ? ` · ${u.discarded} descartados` : ''}
                    </span>
                    <span
                      className="ml-auto text-fg-subtle tabular-nums"
                      title={`Prompt: ${u.prompt_tokens.toLocaleString('es')} · Respuesta: ${u.completion_tokens.toLocaleString('es')}`}
                    >
                      {tokenLabel(u.prompt_tokens + u.completion_tokens)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {b.live && !atBottom && (
            <div className="pointer-events-none fixed inset-x-0 bottom-6 z-30 flex justify-center md:pl-60">
              <Button variant="primary" icon={ArrowDown} className="pointer-events-auto shadow-lg shadow-black/40" onClick={() => endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })}>
                Ir al directo
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function MessageRow({ it, query, focused }: { it: MessageItem; query: string; focused: boolean }) {
  const discarded = it.status === 'discarded';
  const failed = it.reason === 'chat_failed';
  return (
    <li id={`it-${it.id}`} className={cx('grid grid-cols-[5.5rem_1fr] gap-3 rounded px-2 py-1.5 transition-colors', focused && 'bg-accent-soft')}>
      <time dateTime={it.at} className="pt-2.5 font-mono text-xs text-fg-subtle tabular-nums">
        {clock(it.at)}
      </time>
      <div className="my-0.5 rounded-md bg-surface px-3 py-2" title={it.trigger_text ? `Reaccionó a: «${it.trigger_text}»` : undefined}>
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
          {it.profile_name ? (
            <Link to={`/perfiles/${it.profile_id}`} className="font-semibold text-fg hover:text-accent">
              {it.profile_name}
            </Link>
          ) : (
            <span className="font-semibold text-fg">Perfil eliminado</span>
          )}
          <span
            className={
              failed ? 'text-danger' : it.reason === 'chat_pending' ? 'text-warn' : it.reason === 'chat_sent' ? 'text-accent' : 'text-fg-subtle'
            }
          >
            {deliveryLabel(it)}
          </span>
        </div>
        <p className={cx('mt-0.5 text-sm', discarded ? 'text-fg-subtle' : 'text-fg')}>
          <Highlight text={it.text} query={query} />
        </p>
        {(discarded || failed) && it.detail && <p className={cx('mt-1 text-xs', failed ? 'text-danger' : 'text-fg-subtle')}>{it.detail}</p>}
      </div>
    </li>
  );
}
