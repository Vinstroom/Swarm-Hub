import type { Db } from '../db/db.ts';
import type { EventBus } from '../lib/events.ts';
import { errorMessage, parseJson } from '../lib/util.ts';
import type { ChannelService } from './channels.ts';
import type { SwarmBridge } from './swarm_bridge.ts';

export interface GuardAction {
  channel_id: string;
  channel_name: string;
  reasons: string[];
  ok: boolean;
  error?: string;
}

/** Tras un intento fallido de reparar un canal no se reintenta hasta pasado este tiempo (p. ej. Listen apagado). */
const RETRY_AFTER_FAILURE_MS = 2 * 60_000;

const isWebUrl = (u: string | null | undefined): u is string => !!u && /^https?:\/\//i.test(u);

/**
 * Vigilante de la escucha. Regla del sistema: **todo navegador abierto en la URL de un canal tiene que tener ese canal
 * escuchándose** con su perfil; si no, nada le pasa lo que ocurre en el directo a los modelos.
 *
 * Cada 30 s (y poco después de abrirse cualquier sesión) mira los navegadores abiertos y, si el canal al que apuntan no
 * está escuchando, Listen no tiene su stream activo o el perfil no participa, lanza **una sola** escucha para arreglarlo
 * (los streams de Listen son uno por URL, por muchos navegadores que haya).
 *
 * A qué canal apunta un navegador: la URL a la que se abrió (que se guarda como canal si aún no lo era) o, si se abrió
 * sin URL, la primera URL de inicio del perfil que sea de un canal guardado.
 */
export class ListenGuard {
  #db: Db;
  #channels: ChannelService;
  #swarm: SwarmBridge;
  #events: EventBus;
  #timers: NodeJS.Timeout[] = [];
  #nudge: NodeJS.Timeout | null = null;
  #off: (() => void) | null = null;
  #running = false;
  #failedAt = new Map<string, number>();

  constructor(deps: { db: Db; channels: ChannelService; swarm: SwarmBridge; events: EventBus }) {
    this.#db = deps.db;
    this.#channels = deps.channels;
    this.#swarm = deps.swarm;
    this.#events = deps.events;
  }

  start(intervalMs = 30_000): void {
    if (this.#timers.length) return;
    const first = setTimeout(() => void this.tick(), 10_000);
    const every = setInterval(() => void this.tick(), intervalMs);
    first.unref();
    every.unref();
    this.#timers.push(first, every);
    this.#off = this.#events.on((ev) => {
      if (ev.type === 'session.started') this.nudge();
    });
  }

  stop(): void {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
    if (this.#nudge) clearTimeout(this.#nudge);
    this.#nudge = null;
    this.#off?.();
    this.#off = null;
  }

  /** Comprobación pronto (agrupa varias sesiones que se abren seguidas en un lote). */
  nudge(delayMs = 2_000): void {
    if (this.#nudge) clearTimeout(this.#nudge);
    this.#nudge = setTimeout(() => {
      this.#nudge = null;
      void this.tick();
    }, delayMs);
    this.#nudge.unref();
  }

  /** Canales que deberían estar escuchándose según los navegadores abiertos, con los perfiles que los tienen abiertos. */
  expected(): Map<string, Set<string>> {
    const rows = this.#db
      .prepare(
        `SELECT s.profile_id, s.target_url, p.engine_spec
           FROM browser_sessions s JOIN profiles p ON p.id = s.profile_id
          WHERE s.status IN ('running','stopping') AND p.deleted_at IS NULL`,
      )
      .all() as Array<{ profile_id: string; target_url: string | null; engine_spec: string }>;

    const out = new Map<string, Set<string>>();
    for (const r of rows) {
      let channelId: string | null = null;
      if (isWebUrl(r.target_url)) {
        // URL explícita: si no era de ningún canal guardado, se guarda como canal para poder escucharla.
        channelId = this.#channels.ensureForUrl(r.target_url).id;
      } else {
        const startUrls = parseJson<{ startUrls?: string[] }>(r.engine_spec, {}).startUrls ?? [];
        for (const u of startUrls) {
          const c = this.#channels.byUrl(u);
          if (c) {
            channelId = c.id;
            break;
          }
        }
      }
      if (!channelId) continue;
      const set = out.get(channelId) ?? new Set<string>();
      set.add(r.profile_id);
      out.set(channelId, set);
    }
    return out;
  }

  async tick(now = Date.now()): Promise<GuardAction[]> {
    if (this.#running) return [];
    this.#running = true;
    const actions: GuardAction[] = [];
    try {
      for (const [channelId, openProfiles] of this.expected()) {
        const channel = this.#channels.row(channelId);
        const reasons: string[] = [];

        if (channel.listen_state !== 'listening') {
          reasons.push('el canal no estaba escuchando');
        } else {
          const live = await this.#swarm.channelLive(channel);
          if (!live || live.state === 'stopped') reasons.push('Listen no tenía el stream activo');
        }
        const assigned = this.#channels.profileIdsOf(channelId);
        const missing = [...openProfiles].filter((id) => !assigned.includes(id));
        if (missing.length) {
          reasons.push(`${missing.length === 1 ? 'un perfil con el navegador abierto no participaba' : `${missing.length} perfiles con el navegador abierto no participaban`}`);
        }
        if (!reasons.length) {
          this.#failedAt.delete(channelId);
          continue;
        }
        if (now - (this.#failedAt.get(channelId) ?? 0) < RETRY_AFTER_FAILURE_MS) continue;

        const action: GuardAction = { channel_id: channelId, channel_name: channel.name, reasons, ok: true };
        try {
          // Una única escucha por canal, con los perfiles que ya tenía más los que tienen el navegador abierto.
          await this.#swarm.startChannel(channelId, [...new Set([...assigned, ...openProfiles])]);
          this.#failedAt.delete(channelId);
          this.#channels.markGuard(channelId, `Reparado automáticamente: ${reasons.join('; ')}.`);
        } catch (err) {
          action.ok = false;
          action.error = errorMessage(err);
          this.#failedAt.set(channelId, now);
          this.#channels.markGuard(channelId, `No se pudo reparar la escucha (${reasons.join('; ')}): ${action.error}. Se reintentará.`);
          console.warn(`[guard] «${channel.name}»: ${action.error}`);
        }
        actions.push(action);
      }
    } finally {
      this.#running = false;
    }
    return actions;
  }
}
