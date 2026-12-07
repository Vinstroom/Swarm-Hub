import { sleep } from '../lib/util.ts';
import {
  EngineError,
  type BrowserEngine,
  type CreateEngineProfile,
  type EngineErrorKind,
  type EngineGroup,
  type EngineHealth,
  type EngineProfile,
  type EngineProxy,
  type LaunchResult,
  type StorageState,
  type UpdateEngineProfile,
} from './types.ts';

/**
 * Adaptador para la API REST local de Donut Browser (verificado contra v0.37.1, src-tauri/src/api_server.rs).
 *  - Auth: Authorization: Bearer <token>
 *  - Respuestas envueltas: {profiles,total}, {profile}; DELETE y kill → 204
 *  - Errores: cuerpo vacío, texto plano o {"code": "..."}
 *  - 429 con Retry-After en rutas de automatización (run, kill, open-url, batch/*)
 */

/** ApiProfile tal como lo serializa Donut. */
interface ApiProfile {
  id: string;
  name: string;
  browser: string;
  version: string;
  proxy_id: string | null;
  vpn_id: string | null;
  group_id: string | null;
  tags: string[];
  is_running: boolean;
  process_id: number | null;
  last_launch: number | null;
  start_urls: string[];
  dns_server: string | null;
  fingerprint_os: string | null;
}

interface ApiProxy {
  id: string;
  name: string;
  proxy_settings?: { proxy_type?: string; type?: string } | null;
}

export interface DonutConnection {
  url: string;
  token: string | null;
}

const MAX_RATE_LIMIT_RETRIES = 3;

function mapProfile(p: ApiProfile): EngineProfile {
  return {
    engineId: p.id,
    name: p.name,
    version: p.version,
    tags: p.tags ?? [],
    proxyId: p.proxy_id ?? null,
    vpnId: p.vpn_id ?? null,
    groupId: p.group_id ?? null,
    startUrls: p.start_urls ?? [],
    dnsServer: p.dns_server ?? null,
    isRunning: !!p.is_running,
    processId: p.process_id ?? null,
    fingerprintOs: p.fingerprint_os ?? null,
    lastLaunch: p.last_launch ?? null,
  };
}

/** Quita claves con valor undefined (Donut interpreta "ausente" como "sin cambios"). */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export class DonutEngine implements BrowserEngine {
  readonly kind = 'donut';
  #conn: () => DonutConnection;

  constructor(conn: () => DonutConnection) {
    this.#conn = conn;
  }

  async #request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; allow404?: boolean } = {},
  ): Promise<T | null> {
    const { url, token } = this.#conn();
    const base = url.replace(/\/+$/, '');
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(base + path, {
          method,
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
        });
      } catch (err) {
        const reason = (err as Error).name === 'TimeoutError' ? 'timeout' : String((err as Error).cause ?? err);
        throw new EngineError('unreachable', `No se pudo conectar con Donut en ${base} (${reason})`);
      }

      if (res.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after') ?? '1');
        await sleep(Math.min(Math.max(retryAfter, 1), 10) * 1000);
        continue;
      }
      if (res.status === 404 && opts.allow404) return null;
      if (res.ok) {
        if (res.status === 204) return null;
        const text = await res.text();
        return (text ? JSON.parse(text) : null) as T;
      }
      throw await this.#toError(res, method, path);
    }
  }

  async #toError(res: Response, method: string, path: string): Promise<EngineError> {
    const text = await res.text().catch(() => '');
    let code: string | null = null;
    let detail = text.trim();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && 'code' in parsed) code = String(parsed.code);
      if (typeof parsed === 'string') detail = parsed;
      if (parsed && typeof parsed === 'object' && 'error' in parsed) detail = String(parsed.error);
    } catch {
      /* texto plano */
    }
    const kindByStatus: Record<number, EngineErrorKind> = {
      400: 'bad_request',
      401: 'unauthorized',
      402: 'payment_required',
      403: 'terms_not_accepted',
      404: 'not_found',
      409: 'conflict',
      429: 'rate_limited',
    };
    const kind = kindByStatus[res.status] ?? 'server';
    const human: Partial<Record<EngineErrorKind, string>> = {
      unauthorized: 'Token de Donut inválido o ausente',
      terms_not_accepted: 'Acepta los términos de Wayfern en la app de Donut para habilitar la API',
      payment_required: 'Donut requiere un plan de pago para esta operación',
      rate_limited: 'Donut limitó la tasa de peticiones',
    };
    const msg = [human[kind], code, detail].filter(Boolean).join(' — ') || `HTTP ${res.status}`;
    return new EngineError(kind, `Donut ${method} ${path}: ${msg}`, res.status, code);
  }

  async health(): Promise<EngineHealth> {
    const url = this.#conn().url;
    try {
      const res = await this.#request<{ total: number; profiles: unknown[] }>('GET', '/v1/profiles', undefined, {
        timeoutMs: 3000,
      });
      return { ok: true, url, profileCount: res?.total ?? res?.profiles?.length ?? 0 };
    } catch (err) {
      const e = err instanceof EngineError ? err : new EngineError('server', String(err));
      return { ok: false, url, reason: e.kind, message: e.message };
    }
  }

  async listProfiles(): Promise<EngineProfile[]> {
    const res = await this.#request<{ profiles: ApiProfile[] }>('GET', '/v1/profiles');
    return (res?.profiles ?? []).map(mapProfile);
  }

  async getProfile(engineId: string): Promise<EngineProfile | null> {
    const res = await this.#request<{ profile: ApiProfile }>('GET', `/v1/profiles/${enc(engineId)}`, undefined, {
      allow404: true,
    });
    return res ? mapProfile(res.profile) : null;
  }

  async createProfile(input: CreateEngineProfile): Promise<EngineProfile> {
    const wayfernConfig = compact({ os: input.os ?? undefined, fingerprint: input.fingerprint ?? undefined });
    const body = compact({
      name: input.name,
      browser: 'wayfern',
      version: input.version ?? undefined,
      proxy_id: input.proxyId ?? undefined,
      vpn_id: input.vpnId ?? undefined,
      group_id: input.groupId ?? undefined,
      tags: input.tags,
      start_urls: input.startUrls?.length ? input.startUrls : undefined,
      dns_server: input.dnsServer ?? undefined,
      ephemeral: input.ephemeral || undefined,
      wayfern_config: Object.keys(wayfernConfig).length ? wayfernConfig : undefined,
    });
    // La creación puede generar la identidad con un Wayfern headless: margen amplio.
    const res = await this.#request<{ profile: ApiProfile }>('POST', '/v1/profiles', body, { timeoutMs: 90_000 });
    if (!res) throw new EngineError('server', 'Donut no devolvió el perfil creado');
    return mapProfile(res.profile);
  }

  async updateProfile(engineId: string, patch: UpdateEngineProfile): Promise<EngineProfile> {
    // En UpdateProfileRequest, "" desvincula proxy/vpn y limpia dns_server; null/ausente = sin cambios.
    const detach = (v: string | null | undefined) => (v === null ? '' : v);
    const body = compact({
      name: patch.name,
      tags: patch.tags,
      version: patch.version ?? undefined,
      proxy_id: detach(patch.proxyId),
      vpn_id: detach(patch.vpnId),
      // La API no documenta cómo quitar un grupo: solo se envía si hay uno.
      group_id: patch.groupId ?? undefined,
      start_urls: patch.startUrls,
      dns_server: detach(patch.dnsServer),
    });
    const res = await this.#request<{ profile: ApiProfile }>('PUT', `/v1/profiles/${enc(engineId)}`, body);
    if (!res) throw new EngineError('server', 'Donut no devolvió el perfil actualizado');
    return mapProfile(res.profile);
  }

  async deleteProfile(engineId: string): Promise<void> {
    await this.#request('DELETE', `/v1/profiles/${enc(engineId)}`, undefined, { allow404: true });
  }

  async getFingerprint(engineId: string): Promise<string | null> {
    const res = await this.#request<{ fingerprint: string | null }>(
      'GET',
      `/v1/profiles/${enc(engineId)}/fingerprint`,
    );
    return res?.fingerprint ?? null;
  }

  async exportStorageState(engineId: string): Promise<StorageState> {
    const res = await this.#request<StorageState>(
      'GET',
      `/v1/profiles/${enc(engineId)}/storage-state?include_cookies=true&indexed_db=false`,
    );
    return { cookies: res?.cookies ?? [], origins: res?.origins ?? [] };
  }

  async importStorageState(engineId: string, state: StorageState): Promise<void> {
    await this.#request('POST', `/v1/profiles/${enc(engineId)}/storage-state`, state);
  }

  async launch(engineId: string, opts: { url?: string; headless?: boolean }): Promise<LaunchResult> {
    const res = await this.#request<{
      profile_id: string;
      remote_debugging_port: number;
      headless: boolean;
      attached: boolean;
    }>('POST', `/v1/profiles/${enc(engineId)}/run`, compact({ url: opts.url, headless: opts.headless }), {
      timeoutMs: 120_000,
    });
    if (!res?.remote_debugging_port) throw new EngineError('server', 'Donut no devolvió remote_debugging_port');
    return {
      engineId: res.profile_id ?? engineId,
      cdpPort: res.remote_debugging_port,
      attached: !!res.attached,
      headless: !!res.headless,
    };
  }

  async stop(engineId: string): Promise<void> {
    await this.#request('POST', `/v1/profiles/${enc(engineId)}/kill`, undefined, { allow404: true });
  }

  async openUrl(engineId: string, url: string): Promise<void> {
    await this.#request('POST', `/v1/profiles/${enc(engineId)}/open-url`, { url });
  }

  async listProxies(): Promise<EngineProxy[]> {
    const res = await this.#request<ApiProxy[]>('GET', '/v1/proxies');
    return (res ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      type: p.proxy_settings?.proxy_type ?? p.proxy_settings?.type ?? null,
    }));
  }

  async listGroups(): Promise<EngineGroup[]> {
    const res = await this.#request<{ id: string; name: string }[]>('GET', '/v1/groups');
    return (res ?? []).map((g) => ({ id: g.id, name: g.name }));
  }
}

const enc = encodeURIComponent;
