import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nowIso, tx, type Db } from '../db/db.ts';
import type { EventBus } from '../lib/events.ts';
import { HubError, notFound } from '../lib/util.ts';

/** Sin actividad durante este tiempo, la transmisión se da por terminada y la siguiente frase abre otra. */
export const BROADCAST_GAP_MS = 15 * 60_000;

export type Platform = 'twitch' | 'youtube' | 'kick' | 'tiktok' | 'facebook' | 'x' | 'stream' | 'web';

const StreamUrl = z
  .string()
  .trim()
  .min(1, 'Indica la URL del canal')
  .refine((u) => /^(https?|rtmps?|srt):\/\/\S+$/i.test(u), 'Usa una URL http(s), rtmp(s) o srt');

export const CONTEXT_MAX_CHARS = 4000;

export type Frequency = 'baja' | 'normal' | 'alta';
const FrequencyInput = z.enum(['baja', 'normal', 'alta']);

/**
 * Ritmo de los perfiles que escuchan un canal. `cooldown_*` es el tiempo que espera cada perfil, tras escribir, antes de
 * poder escribir otra vez; `participation_rate` es el % de frases que le "tocan" una vez libre. Lo que cuenta es la
 * espera: un directo transcribe ~12 frases por minuto, así que la probabilidad casi nunca es el límite.
 */
export const FREQUENCY_PRESETS: Record<Frequency, { participation_rate: number; cooldown_min_s: number; cooldown_max_s: number }> = {
  baja: { participation_rate: 5, cooldown_min_s: 900, cooldown_max_s: 2400 },
  normal: { participation_rate: 8, cooldown_min_s: 360, cooldown_max_s: 900 },
  alta: { participation_rate: 12, cooldown_min_s: 180, cooldown_max_s: 480 },
};

/** De más a menos frecuente. Si un perfil escucha varios canales a la vez, manda el más tranquilo. */
export const FREQUENCY_ORDER: Frequency[] = ['alta', 'normal', 'baja'];

export const ChannelCreateInput = z.strictObject({
  name: z.string().trim().max(120).optional(),
  url: StreamUrl,
  language: z.string().trim().min(2).max(10).nullable().optional(),
  context: z.string().trim().max(CONTEXT_MAX_CHARS).optional(),
  frequency: FrequencyInput.optional(),
  profile_ids: z.array(z.string()).max(500).optional(),
});

export const ChannelUpdateInput = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  url: StreamUrl.optional(),
  language: z.string().trim().min(2).max(10).nullable().optional(),
  context: z.string().trim().max(CONTEXT_MAX_CHARS).optional(),
  frequency: FrequencyInput.optional(),
});

export const BroadcastListQuery = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/** Filtros del gasto de tokens de un perfil (agregado por transmisión). */
export const UsageQuery = z.object({
  channel_id: z.string().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export const LogListQuery = z.object({
  channel_id: z.string().optional(),
  broadcast_id: z.string().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  include_discarded: z
    .enum(['0', '1', 'true', 'false'])
    .transform((v) => v === '1' || v === 'true')
    .optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

export interface ChannelRow {
  id: string;
  name: string;
  url: string;
  url_norm: string;
  platform: Platform;
  language: string | null;
  stream_id: string | null;
  listen_state: 'idle' | 'listening' | 'error';
  listen_error: string | null;
  browser_batch_id: string | null;
  context: string;
  frequency: Frequency;
  /** Última reparación automática del vigilante de escucha (null = nunca hizo falta). */
  guard_note: string | null;
  guard_at: string | null;
  created_at: string;
  updated_at: string;
}

interface BroadcastRow {
  id: string;
  channel_id: string;
  started_at: string;
  last_activity_at: string;
  closed: number;
}

export interface TranscriptInput {
  id: string;
  seq?: number | null;
  text: string;
  lang?: string | null;
  wall_start: string;
  wall_end: string;
  confidence?: number | null;
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/** Misma normalización que Swarm Listen: esquema y host en minúsculas, sin barra final, sin utm_* ni fragmento. */
export function normalizeUrl(raw: string): string {
  const url = raw.trim();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const params = [...u.searchParams.entries()].filter(([k]) => !k.toLowerCase().startsWith('utm_'));
  const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${query}`;
}

export function platformFor(raw: string): Platform {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return 'web';
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
  if (host.endsWith('twitch.tv')) return 'twitch';
  if (host.endsWith('youtube.com') || host === 'youtu.be') return 'youtube';
  if (host.endsWith('kick.com')) return 'kick';
  if (host.endsWith('tiktok.com')) return 'tiktok';
  if (host.endsWith('facebook.com') || host === 'fb.watch') return 'facebook';
  if (host === 'x.com' || host.endsWith('twitter.com')) return 'x';
  if (!/^https?:$/.test(u.protocol) || /\.(m3u8|mp3|aac|ogg|opus|pls|m3u|flv|ts)$/i.test(u.pathname)) return 'stream';
  return 'web';
}

export function defaultChannelName(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.replace(/^(www|m)\./, '');
    const first = u.pathname.split('/').filter(Boolean)[0]?.replace(/^@/, '');
    const platform = platformFor(raw);
    if (first && ['twitch', 'kick', 'tiktok', 'x'].includes(platform)) return first;
    if (platform === 'youtube' && u.pathname.includes('@')) return first ?? 'YouTube';
    return host;
  } catch {
    return raw.trim().slice(0, 60);
  }
}

const toIso = (s: string | null | undefined): string => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? nowIso() : new Date(t).toISOString();
};

// ---------------------------------------------------------------------------

export class ChannelService {
  #db: Db;
  #events: EventBus;

  constructor(db: Db, events: EventBus) {
    this.#db = db;
    this.#events = events;
  }

  // ----- CRUD ---------------------------------------------------------------

  row(id: string): ChannelRow {
    const r = this.#db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as unknown as ChannelRow | undefined;
    if (!r) throw notFound('Canal');
    return r;
  }

  byStreamId(streamId: string): ChannelRow | null {
    return (
      (this.#db.prepare('SELECT * FROM channels WHERE stream_id = ? ORDER BY created_at LIMIT 1').get(streamId) as unknown as
        | ChannelRow
        | undefined) ?? null
    );
  }

  byUrl(url: string): ChannelRow | null {
    return (
      (this.#db.prepare('SELECT * FROM channels WHERE url_norm = ?').get(normalizeUrl(url)) as unknown as ChannelRow | undefined) ??
      null
    );
  }

  rows(): ChannelRow[] {
    return this.#db.prepare('SELECT * FROM channels ORDER BY name COLLATE NOCASE').all() as unknown as ChannelRow[];
  }

  listeningRows(): ChannelRow[] {
    return this.#db
      .prepare("SELECT * FROM channels WHERE listen_state = 'listening' AND stream_id IS NOT NULL")
      .all() as unknown as ChannelRow[];
  }

  /** Resumen para listados y detalle. `live` = hay una transmisión abierta. */
  dto(c: ChannelRow) {
    const profileIds = (
      this.#db.prepare('SELECT profile_id FROM channel_profiles WHERE channel_id = ?').all(c.id) as { profile_id: string }[]
    ).map((r) => r.profile_id);
    const last = this.#db
      .prepare('SELECT * FROM channel_broadcasts WHERE channel_id = ? ORDER BY started_at DESC LIMIT 1')
      .get(c.id) as unknown as BroadcastRow | undefined;
    const { n } = this.#db.prepare('SELECT count(*) AS n FROM channel_broadcasts WHERE channel_id = ?').get(c.id) as { n: number };
    return {
      ...c,
      url_norm: undefined,
      profile_ids: profileIds,
      broadcast_count: n,
      last_broadcast: last ? this.#broadcastDto(last) : null,
      browsers: this.#browsers(c),
    };
  }

  create(input: z.infer<typeof ChannelCreateInput>) {
    const url = input.url.trim();
    const norm = normalizeUrl(url);
    if (this.#db.prepare('SELECT 1 FROM channels WHERE url_norm = ?').get(norm)) {
      throw new HubError(409, 'channel_exists', 'Ya tienes un canal con esa URL');
    }
    const id = randomUUID();
    tx(this.#db, () => {
      this.#db
        .prepare('INSERT INTO channels(id, name, url, url_norm, platform, language, context, frequency) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          id,
          input.name?.trim() || defaultChannelName(url),
          url,
          norm,
          platformFor(url),
          input.language ?? null,
          input.context ?? '',
          input.frequency ?? 'normal',
        );
      if (input.profile_ids) this.#writeProfiles(id, input.profile_ids);
    });
    this.#changed(id);
    return this.row(id);
  }

  update(id: string, input: z.infer<typeof ChannelUpdateInput>) {
    const c = this.row(id);
    const sets: string[] = [];
    const params: (string | null)[] = [];
    if (input.name !== undefined) {
      sets.push('name = ?');
      params.push(input.name);
    }
    if (input.language !== undefined) {
      sets.push('language = ?');
      params.push(input.language);
    }
    if (input.context !== undefined) {
      sets.push('context = ?');
      params.push(input.context);
    }
    if (input.frequency !== undefined) {
      sets.push('frequency = ?');
      params.push(input.frequency);
    }
    if (input.url !== undefined && normalizeUrl(input.url) !== c.url_norm) {
      if (c.listen_state === 'listening') {
        throw new HubError(409, 'channel_listening', 'Detén la escucha antes de cambiar la URL');
      }
      const norm = normalizeUrl(input.url);
      if (this.#db.prepare('SELECT 1 FROM channels WHERE url_norm = ? AND id <> ?').get(norm, id)) {
        throw new HubError(409, 'channel_exists', 'Ya tienes un canal con esa URL');
      }
      sets.push('url = ?', 'url_norm = ?', 'platform = ?', 'stream_id = NULL');
      params.push(input.url.trim(), norm, platformFor(input.url));
    }
    if (sets.length) {
      this.#db.prepare(`UPDATE channels SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, nowIso(), id);
      this.#changed(id);
    }
    return this.row(id);
  }

  delete(id: string) {
    const c = this.row(id);
    if (c.listen_state === 'listening') throw new HubError(409, 'channel_listening', 'Detén la escucha antes de borrar el canal');
    this.#db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    this.#changed(id);
  }

  setProfiles(id: string, profileIds: string[]) {
    this.row(id);
    tx(this.#db, () => this.#writeProfiles(id, profileIds));
    this.#changed(id);
  }

  #writeProfiles(id: string, profileIds: string[]) {
    this.#db.prepare('DELETE FROM channel_profiles WHERE channel_id = ?').run(id);
    const ins = this.#db.prepare(
      'INSERT OR IGNORE INTO channel_profiles(channel_id, profile_id) SELECT ?, id FROM profiles WHERE id = ? AND deleted_at IS NULL',
    );
    for (const pid of new Set(profileIds)) ins.run(id, pid);
  }

  /** Navegadores abiertos por el canal (lote asociado), si los hay. */
  #browsers(c: ChannelRow) {
    if (!c.browser_batch_id) return null;
    const b = this.#db.prepare('SELECT id, status FROM launch_batches WHERE id = ?').get(c.browser_batch_id) as
      | { id: string; status: string }
      | undefined;
    if (!b) return null;
    const { open } = this.#db
      .prepare("SELECT count(*) AS open FROM browser_sessions WHERE batch_id = ? AND status IN ('running','stopping')")
      .get(b.id) as { open: number };
    const { total } = this.#db.prepare('SELECT count(*) AS total FROM launch_jobs WHERE batch_id = ?').get(b.id) as { total: number };
    return { batch_id: b.id, batch_status: b.status, open, total };
  }

  profileIdsOf(id: string): string[] {
    return (this.#db.prepare('SELECT profile_id FROM channel_profiles WHERE channel_id = ?').all(id) as { profile_id: string }[]).map(
      (r) => r.profile_id,
    );
  }

  markGuard(id: string, note: string) {
    this.#db.prepare('UPDATE channels SET guard_note = ?, guard_at = ? WHERE id = ?').run(note, nowIso(), id);
    this.#changed(id);
  }

  setBrowserBatch(id: string, batchId: string | null) {
    this.#db.prepare('UPDATE channels SET browser_batch_id = ?, updated_at = ? WHERE id = ?').run(batchId, nowIso(), id);
    this.#changed(id);
  }

  setListenState(id: string, state: ChannelRow['listen_state'], error: string | null = null, streamId?: string) {
    if (streamId !== undefined) {
      this.#db
        .prepare('UPDATE channels SET listen_state = ?, listen_error = ?, stream_id = ?, updated_at = ? WHERE id = ?')
        .run(state, error, streamId, nowIso(), id);
    } else {
      this.#db.prepare('UPDATE channels SET listen_state = ?, listen_error = ?, updated_at = ? WHERE id = ?').run(state, error, nowIso(), id);
    }
    if (state !== 'listening') this.#db.prepare('UPDATE channel_broadcasts SET closed = 1 WHERE channel_id = ? AND closed = 0').run(id);
    this.#changed(id);
  }

  /** Devuelve (creándolo si hace falta) el canal de una URL. Usado por los lotes con escucha y la migración. */
  ensureForUrl(url: string, streamId?: string | null): ChannelRow {
    const existing = this.byUrl(url);
    if (existing) {
      if (streamId && existing.stream_id !== streamId) {
        this.#db.prepare('UPDATE channels SET stream_id = ? WHERE id = ?').run(streamId, existing.id);
        return this.row(existing.id);
      }
      return existing;
    }
    const c = this.create({ url });
    if (streamId) this.#db.prepare('UPDATE channels SET stream_id = ? WHERE id = ?').run(streamId, c.id);
    return this.row(c.id);
  }

  // ----- transmisiones -------------------------------------------------------

  /**
   * Asigna un instante de actividad a una transmisión del canal: la que lo contenga (con margen de 15 min)
   * o una nueva. Solo se reabre/abre como "en vivo" si el canal está escuchando y la actividad es reciente.
   */
  touch(channelId: string, at: string): string {
    const iso = toIso(at);
    const t = Date.parse(iso);
    const lo = new Date(t - BROADCAST_GAP_MS).toISOString();
    const hi = new Date(t + BROADCAST_GAP_MS).toISOString();
    const listening = this.isListening(channelId);
    const recent = Date.now() - t < BROADCAST_GAP_MS;

    const hit = this.#db
      .prepare(
        `SELECT * FROM channel_broadcasts WHERE channel_id = ? AND started_at <= ? AND last_activity_at >= ?
          ORDER BY started_at DESC LIMIT 1`,
      )
      .get(channelId, hi, lo) as unknown as BroadcastRow | undefined;

    if (hit) {
      const reopen = listening && recent && iso > hit.last_activity_at;
      this.#db
        .prepare(
          `UPDATE channel_broadcasts SET started_at = min(started_at, ?), last_activity_at = max(last_activity_at, ?),
             closed = CASE WHEN ? THEN 0 ELSE closed END WHERE id = ?`,
        )
        .run(iso, iso, reopen ? 1 : 0, hit.id);
      return hit.id;
    }

    const id = randomUUID();
    const open = listening && recent;
    this.#db
      .prepare('INSERT INTO channel_broadcasts(id, channel_id, started_at, last_activity_at, closed) VALUES (?, ?, ?, ?, ?)')
      .run(id, channelId, iso, iso, open ? 0 : 1);
    if (open) {
      this.#db
        .prepare('UPDATE channel_broadcasts SET closed = 1 WHERE channel_id = ? AND closed = 0 AND id <> ? AND last_activity_at < ?')
        .run(channelId, id, iso);
    }
    this.#changed(channelId);
    return id;
  }

  /** Escuchando desde el canal o desde un lote con escucha activa sobre el mismo stream. */
  isListening(channelId: string): boolean {
    return !!this.#db
      .prepare(
        `SELECT 1 FROM channels c WHERE c.id = ? AND (c.listen_state = 'listening' OR EXISTS (
           SELECT 1 FROM batch_swarms bs WHERE bs.stream_id = c.stream_id AND bs.status = 'active'))`,
      )
      .get(channelId);
  }

  closeOpenBroadcasts(channelId: string) {
    const r = this.#db.prepare('UPDATE channel_broadcasts SET closed = 1 WHERE channel_id = ? AND closed = 0').run(channelId);
    if (Number(r.changes)) this.#changed(channelId);
  }

  /** Cierra las transmisiones sin actividad reciente. Devuelve los canales afectados. */
  sweep(now = Date.now()): string[] {
    const cutoff = new Date(now - BROADCAST_GAP_MS).toISOString();
    const rows = this.#db
      .prepare('SELECT DISTINCT channel_id FROM channel_broadcasts WHERE closed = 0 AND last_activity_at < ?')
      .all(cutoff) as { channel_id: string }[];
    if (rows.length) {
      this.#db.prepare('UPDATE channel_broadcasts SET closed = 1 WHERE closed = 0 AND last_activity_at < ?').run(cutoff);
      for (const r of rows) this.#changed(r.channel_id);
    }
    return rows.map((r) => r.channel_id);
  }

  #broadcastDto(b: BroadcastRow & { transcript_count?: number; message_count?: number; discarded_count?: number }) {
    const live = !b.closed;
    // Cuántos perfiles participaron en la emisión y cuánto gastaron entre todos (los descartados también costaron).
    const usage = this.#db
      .prepare(
        `SELECT count(DISTINCT l.profile_id) AS profile_count,
                coalesce(sum(l.prompt_tokens), 0) AS prompt_tokens,
                coalesce(sum(l.completion_tokens), 0) AS completion_tokens
           FROM profile_bot_logs l WHERE l.broadcast_id = ?`,
      )
      .get(b.id) as { profile_count: number; prompt_tokens: number; completion_tokens: number };
    return {
      id: b.id,
      channel_id: b.channel_id,
      started_at: b.started_at,
      last_activity_at: b.last_activity_at,
      ended_at: live ? null : b.last_activity_at,
      live,
      duration_ms: Date.parse(b.last_activity_at) - Date.parse(b.started_at),
      profile_count: usage.profile_count,
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
      ...(b.transcript_count !== undefined
        ? { transcript_count: b.transcript_count, message_count: b.message_count, discarded_count: b.discarded_count }
        : {}),
    };
  }

  listBroadcasts(channelId: string, q: z.infer<typeof BroadcastListQuery>) {
    this.row(channelId);
    const rows = this.#db
      .prepare(
        `SELECT b.*,
            (SELECT count(*) FROM channel_transcripts t WHERE t.broadcast_id = b.id) AS transcript_count,
            (SELECT count(*) FROM profile_bot_logs l WHERE l.broadcast_id = b.id AND l.status = 'emitted') AS message_count,
            (SELECT count(*) FROM profile_bot_logs l WHERE l.broadcast_id = b.id AND l.status <> 'emitted') AS discarded_count
           FROM channel_broadcasts b
          WHERE b.channel_id = ? AND (? IS NULL OR b.last_activity_at >= ?) AND (? IS NULL OR b.started_at <= ?)
          ORDER BY b.started_at DESC LIMIT ?`,
      )
      .all(channelId, q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null, q.limit ?? 200) as unknown as (BroadcastRow & {
      transcript_count: number;
      message_count: number;
      discarded_count: number;
    })[];
    return rows.map((r) => this.#broadcastDto(r));
  }

  /** Transcripción + mensajes de los bots de una transmisión, en orden cronológico. */
  timeline(channelId: string, broadcastId: string) {
    const b = this.#db
      .prepare('SELECT * FROM channel_broadcasts WHERE id = ? AND channel_id = ?')
      .get(broadcastId, channelId) as unknown as BroadcastRow | undefined;
    if (!b) throw notFound('Transmisión');
    const transcripts = this.#db
      .prepare('SELECT id, text, lang, wall_start, wall_end, confidence FROM channel_transcripts WHERE broadcast_id = ? ORDER BY wall_start')
      .all(broadcastId) as { id: string; text: string; lang: string | null; wall_start: string; wall_end: string; confidence: number | null }[];
    const logs = this.#db
      .prepare(
        `SELECT l.id, l.profile_id, p.name AS profile_name, l.text, l.trigger_text, l.status, l.reason, l.detail, l.model,
                l.delay_ms, l.prompt_tokens, l.completion_tokens, l.created_at
           FROM profile_bot_logs l LEFT JOIN profiles p ON p.id = l.profile_id
          WHERE l.broadcast_id = ? ORDER BY l.created_at`,
      )
      .all(broadcastId) as Record<string, unknown>[];
    const items = [
      ...transcripts.map((t) => ({ kind: 'transcript' as const, at: t.wall_start, ...t })),
      ...logs.map((l) => ({ kind: 'message' as const, at: l.created_at as string, ...l })),
    ].sort((a, b2) => (a.at < b2.at ? -1 : a.at > b2.at ? 1 : 0));
    return { broadcast: this.#broadcastDto(b), items, usage: this.#broadcastUsage(broadcastId) };
  }

  /** Desglose por perfil de una emisión: mensajes, descartes y gasto de tokens. */
  #broadcastUsage(broadcastId: string) {
    return this.#db
      .prepare(
        `SELECT l.profile_id, p.name AS profile_name,
                sum(CASE WHEN l.status = 'emitted' THEN 1 ELSE 0 END) AS messages,
                sum(CASE WHEN l.status <> 'emitted' THEN 1 ELSE 0 END) AS discarded,
                coalesce(sum(l.prompt_tokens), 0) AS prompt_tokens,
                coalesce(sum(l.completion_tokens), 0) AS completion_tokens
           FROM profile_bot_logs l LEFT JOIN profiles p ON p.id = l.profile_id
          WHERE l.broadcast_id = ?
          GROUP BY l.profile_id
          ORDER BY sum(l.prompt_tokens + l.completion_tokens) DESC, messages DESC`,
      )
      .all(broadcastId) as Array<{
      profile_id: string;
      profile_name: string | null;
      messages: number;
      discarded: number;
      prompt_tokens: number;
      completion_tokens: number;
    }>;
  }

  /** Gasto de tokens de un perfil, agregado por transmisión (y total del periodo filtrado). */
  profileUsage(profileId: string, q: z.infer<typeof UsageQuery>) {
    const rows = this.#db
      .prepare(
        `SELECT l.broadcast_id, l.channel_id, c.name AS channel_name, c.platform AS channel_platform,
                b.started_at AS broadcast_started_at, min(l.created_at) AS first_at,
                sum(CASE WHEN l.status = 'emitted' THEN 1 ELSE 0 END) AS messages,
                sum(CASE WHEN l.status <> 'emitted' THEN 1 ELSE 0 END) AS discarded,
                coalesce(sum(l.prompt_tokens), 0) AS prompt_tokens,
                coalesce(sum(l.completion_tokens), 0) AS completion_tokens
           FROM profile_bot_logs l
           LEFT JOIN channels c ON c.id = l.channel_id
           LEFT JOIN channel_broadcasts b ON b.id = l.broadcast_id
          WHERE l.profile_id = ?
            AND (? IS NULL OR l.channel_id = ?)
            AND (? IS NULL OR l.created_at >= ?)
            AND (? IS NULL OR l.created_at <= ?)
          GROUP BY l.broadcast_id, l.channel_id
          ORDER BY coalesce(b.started_at, min(l.created_at)) DESC`,
      )
      .all(profileId, q.channel_id ?? null, q.channel_id ?? null, q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null) as Array<{
      broadcast_id: string | null;
      channel_id: string | null;
      channel_name: string | null;
      channel_platform: string | null;
      broadcast_started_at: string | null;
      first_at: string;
      messages: number;
      discarded: number;
      prompt_tokens: number;
      completion_tokens: number;
    }>;
    const sum = (k: 'prompt_tokens' | 'completion_tokens' | 'messages' | 'discarded') => rows.reduce((acc, r) => acc + r[k], 0);
    const prompt_tokens = sum('prompt_tokens');
    const completion_tokens = sum('completion_tokens');
    return {
      total: {
        messages: sum('messages'),
        discarded: sum('discarded'),
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens + completion_tokens,
      },
      broadcasts: rows.map((r) => ({
        broadcast_id: r.broadcast_id,
        channel_id: r.channel_id,
        channel_name: r.channel_name,
        channel_platform: r.channel_platform,
        started_at: r.broadcast_started_at ?? r.first_at,
        messages: r.messages,
        discarded: r.discarded,
        prompt_tokens: r.prompt_tokens,
        completion_tokens: r.completion_tokens,
        total_tokens: r.prompt_tokens + r.completion_tokens,
      })),
    };
  }

  // ----- ingesta -------------------------------------------------------------

  lastTranscriptAt(channelId: string): string | null {
    const r = this.#db.prepare('SELECT max(wall_end) AS t FROM channel_transcripts WHERE channel_id = ?').get(channelId) as {
      t: string | null;
    };
    return r.t;
  }

  /** Inserta transcripciones finales (idempotente por id). Devuelve cuántas eran nuevas. */
  addTranscripts(channelId: string, streamId: string | null, items: TranscriptInput[]): number {
    let added = 0;
    tx(this.#db, () => {
      const exists = this.#db.prepare('SELECT 1 FROM channel_transcripts WHERE id = ?');
      const ins = this.#db.prepare(
        `INSERT INTO channel_transcripts(id, channel_id, broadcast_id, stream_id, seq, text, lang, wall_start, wall_end, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const t of [...items].sort((a, b) => (a.wall_start < b.wall_start ? -1 : 1))) {
        if (!t.id || !t.text?.trim() || exists.get(t.id)) continue;
        const start = toIso(t.wall_start);
        const bid = this.touch(channelId, start);
        ins.run(t.id, channelId, bid, streamId, t.seq ?? null, t.text.trim(), t.lang ?? null, start, toIso(t.wall_end), t.confidence ?? null);
        added++;
      }
    });
    if (added) this.#events.emit({ type: 'channel.activity', channelId });
    return added;
  }

  /**
   * Adopta los datos anteriores a los canales (idempotente): crea un canal por cada URL usada en lotes con
   * escucha o en logs, y asigna canal y transmisión a los logs que no los tengan.
   */
  adoptLegacy() {
    tx(this.#db, () => {
      const swarms = this.#db
        .prepare('SELECT stream_url, stream_id FROM batch_swarms ORDER BY updated_at')
        .all() as { stream_url: string; stream_id: string | null }[];
      for (const s of swarms) this.ensureForUrl(s.stream_url, s.stream_id);

      const urls = this.#db
        .prepare('SELECT DISTINCT stream_url FROM profile_bot_logs WHERE channel_id IS NULL AND stream_url IS NOT NULL')
        .all() as { stream_url: string }[];
      for (const u of urls) this.ensureForUrl(u.stream_url);

      const logs = this.#db
        .prepare(
          'SELECT id, stream_url, stream_id, created_at FROM profile_bot_logs WHERE broadcast_id IS NULL AND (stream_url IS NOT NULL OR stream_id IS NOT NULL) ORDER BY created_at',
        )
        .all() as { id: string; stream_url: string | null; stream_id: string | null; created_at: string }[];
      const upd = this.#db.prepare('UPDATE profile_bot_logs SET channel_id = ?, broadcast_id = ? WHERE id = ?');
      for (const l of logs) {
        const c = (l.stream_url && this.byUrl(l.stream_url)) || (l.stream_id && this.byStreamId(l.stream_id)) || null;
        if (c) upd.run(c.id, this.touch(c.id, l.created_at), l.id);
      }
    });
  }

  // ----- logs de perfiles ------------------------------------------------------

  listProfileLogs(profileId: string, q: z.infer<typeof LogListQuery>) {
    return this.#db
      .prepare(
        `SELECT l.*, c.name AS channel_name, c.platform AS channel_platform, b.started_at AS broadcast_started_at
           FROM profile_bot_logs l
           LEFT JOIN channels c ON c.id = l.channel_id
           LEFT JOIN channel_broadcasts b ON b.id = l.broadcast_id
          WHERE l.profile_id = ?
            AND (? IS NULL OR l.channel_id = ?)
            AND (? IS NULL OR l.broadcast_id = ?)
            AND (? IS NULL OR l.created_at >= ?)
            AND (? IS NULL OR l.created_at <= ?)
            AND (? = 1 OR l.status = 'emitted')
          ORDER BY l.created_at DESC LIMIT ?`,
      )
      .all(
        profileId,
        q.channel_id ?? null,
        q.channel_id ?? null,
        q.broadcast_id ?? null,
        q.broadcast_id ?? null,
        q.from ?? null,
        q.from ?? null,
        q.to ?? null,
        q.to ?? null,
        q.include_discarded ? 1 : 0,
        q.limit ?? 200,
      );
  }

  #changed(channelId: string) {
    this.#events.emit({ type: 'channel.updated', channelId });
  }
}
