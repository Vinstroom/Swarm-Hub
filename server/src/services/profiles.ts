import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SQLInputValue } from 'node:sqlite';
import { nowIso, tx, type Db } from '../db/db.ts';
import { compileFilter, resolveFilter, type Filter } from '../filter/filter.ts';
import { EngineError, type BrowserEngine, type EngineProfile, type EngineSpec } from '../engine/types.ts';
import type { EventBus } from '../lib/events.ts';
import { HubError, KeyedMutex, errorMessage, notFound, parseJson } from '../lib/util.ts';
import { normalizeTagList, type TagService } from './tags.ts';

// ---------------------------------------------------------------------------
// Esquemas de entrada (API en snake_case)
// ---------------------------------------------------------------------------

const OsEnum = z.enum(['windows', 'macos', 'linux', 'android', 'ios']);
const HttpUrl = z
  .string()
  .trim()
  .refine((u) => /^https?:\/\/\S+$/i.test(u) || u === 'about:blank', 'URL http(s) o about:blank');

export const EngineSpecInput = z.strictObject({
  os: OsEnum.nullable().optional(),
  version: z.string().trim().nullable().optional(),
  proxy_id: z.string().nullable().optional(),
  vpn_id: z.string().nullable().optional(),
  group_id: z.string().nullable().optional(),
  start_urls: z.array(HttpUrl).max(20).optional(),
  dns_server: z.string().trim().nullable().optional(),
  ephemeral: z.boolean().optional(),
});

export const ProfileCreateInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  persona_config: z.string().max(500_000).optional(),
  persona_format: z.enum(['text', 'markdown', 'json', 'yaml']).optional(),
  tags: z.array(z.string()).max(100).optional(),
  engine: EngineSpecInput.optional(),
});

export const ProfileUpdateInput = ProfileCreateInput.partial().extend({
  row_version: z.number().int().optional(),
});

export const ProfileCloneInput = z.strictObject({
  name: z.string().trim().min(1).max(120),
  copy_persona: z.boolean().default(true),
  copy_tags: z.boolean().default(true),
  fingerprint: z.enum(['new', 'same']).default('new'),
  proxy: z.union([z.literal('none'), z.literal('same'), z.strictObject({ proxy_id: z.string() })]).default('none'),
  copy_storage: z.boolean().default(false),
});

export const ProfileBulkInput = z
  .strictObject({
    ids: z.array(z.string()).optional(),
    filter: z.unknown().optional(),
    add_tags: z.array(z.string()).optional(),
    remove_tags: z.array(z.string()).optional(),
    delete: z.boolean().optional(),
  })
  .refine((v) => v.ids !== undefined || v.filter !== undefined, 'Indica ids o filter');

type CreateInput = z.infer<typeof ProfileCreateInput>;
type UpdateInput = z.infer<typeof ProfileUpdateInput>;

// ---------------------------------------------------------------------------

export type SyncState = 'pending_create' | 'synced' | 'pending_update' | 'pending_delete' | 'error' | 'orphaned';

export interface ProfileRow {
  id: string;
  donut_id: string | null;
  name: string;
  description: string | null;
  persona_config: string;
  persona_format: string;
  cloned_from_id: string | null;
  engine_spec: string;
  engine_snapshot: string | null;
  fingerprint_os: string | null;
  proxy_id: string | null;
  sync_state: SyncState;
  sync_error: string | null;
  row_version: number;
  last_launched_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface ListRow extends ProfileRow {
  tags_json: string;
  session_json: string | null;
  log_count: number;
}

const SELECT_LIST = `
  SELECT p.*,
    (SELECT json_group_array(name) FROM (
       SELECT t.name FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
        WHERE pt.profile_id = p.id ORDER BY t.name COLLATE NOCASE)) AS tags_json,
    (SELECT json_object('id', s.id, 'status', s.status, 'cdp_port', s.cdp_port, 'batch_id', s.batch_id,
                        'started_at', s.started_at)
       FROM browser_sessions s WHERE s.profile_id = p.id AND s.status IN ('running','stopping')) AS session_json,
    (SELECT count(*) FROM profile_bot_logs l WHERE l.profile_id = p.id AND l.status = 'emitted') AS log_count
  FROM profiles p`;

function specFromInput(e: z.infer<typeof EngineSpecInput> | undefined): EngineSpec {
  if (!e) return {};
  const spec: EngineSpec = {
    os: e.os,
    version: e.version || null,
    proxyId: e.proxy_id,
    vpnId: e.vpn_id,
    groupId: e.group_id,
    startUrls: e.start_urls,
    dnsServer: e.dns_server,
    ephemeral: e.ephemeral,
  };
  return Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) as EngineSpec;
}

function specFromEngine(ep: EngineProfile): EngineSpec {
  return {
    os: (ep.fingerprintOs as EngineSpec['os']) ?? null,
    proxyId: ep.proxyId,
    vpnId: ep.vpnId,
    groupId: ep.groupId,
    startUrls: ep.startUrls,
    dnsServer: ep.dnsServer,
  };
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a.map((x) => x.toLowerCase()));
  return b.every((x) => s.has(x.toLowerCase()));
}

function validatePersona(format: string | undefined, config: string | undefined) {
  if (format === 'json' && config && config.trim()) {
    try {
      JSON.parse(config);
    } catch (err) {
      throw new HubError(400, 'invalid_persona', `persona_config no es JSON válido: ${errorMessage(err)}`);
    }
  }
}

export function toProfileDto(row: ListRow) {
  const spec = parseJson<EngineSpec>(row.engine_spec, {});
  const snap = parseJson<EngineProfile | null>(row.engine_snapshot, null);
  return {
    id: row.id,
    donut_id: row.donut_id,
    name: row.name,
    description: row.description,
    persona_config: row.persona_config,
    persona_format: row.persona_format,
    tags: parseJson<string[]>(row.tags_json, []),
    cloned_from_id: row.cloned_from_id,
    engine: {
      os: row.fingerprint_os,
      version: snap?.version ?? spec.version ?? null,
      proxy_id: spec.proxyId ?? null,
      vpn_id: spec.vpnId ?? null,
      group_id: spec.groupId ?? null,
      start_urls: spec.startUrls ?? [],
      dns_server: spec.dnsServer ?? null,
      running_in_donut: snap?.isRunning ?? false,
    },
    sync_state: row.sync_state,
    sync_error: row.sync_error,
    row_version: row.row_version,
    log_count: Number(row.log_count ?? 0),
    session: parseJson<{ id: string; status: string; cdp_port: number; batch_id: string | null } | null>(
      row.session_json,
      null,
    ),
    last_launched_at: row.last_launched_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export type ProfileDto = ReturnType<typeof toProfileDto>;

// ---------------------------------------------------------------------------

export class ProfileService {
  #db: Db;
  #engine: BrowserEngine;
  #tags: TagService;
  #events: EventBus;
  #mutex = new KeyedMutex();
  /** Inyectado por app.ts (evita dependencia circular con SessionService). */
  stopSession: (profileId: string) => Promise<void> = async () => {};

  constructor(db: Db, engine: BrowserEngine, tags: TagService, events: EventBus) {
    this.#db = db;
    this.#engine = engine;
    this.#tags = tags;
    this.#events = events;
  }

  // ----- lectura ------------------------------------------------------------

  list(opts: { filter?: unknown; limit?: number; offset?: number } = {}) {
    const filter = resolveFilter(opts.filter);
    const params: SQLInputValue[] = [];
    const where = `p.deleted_at IS NULL AND ${compileFilter(filter, params)}`;
    const { total } = this.#db.prepare(`SELECT count(*) AS total FROM profiles p WHERE ${where}`).get(...params) as {
      total: number;
    };
    const rows = this.#db
      .prepare(`${SELECT_LIST} WHERE ${where} ORDER BY p.name COLLATE NOCASE LIMIT ? OFFSET ?`)
      .all(...params, opts.limit ?? 1000, opts.offset ?? 0) as unknown as ListRow[];
    return { total, items: rows.map(toProfileDto) };
  }

  /** IDs que cumplen el filtro y se pueden lanzar (ya existen en Donut). */
  resolveLaunchable(filter: Filter, includeUnsynced = false): string[] {
    const params: SQLInputValue[] = [];
    const where = compileFilter(filter, params);
    const syncClause = includeUnsynced
      ? 'p.deleted_at IS NULL'
      : "p.deleted_at IS NULL AND p.donut_id IS NOT NULL AND p.sync_state IN ('synced','pending_update','error')";
    return (
      this.#db
        .prepare(
          `SELECT p.id FROM profiles p
            WHERE ${syncClause} AND ${where}
            ORDER BY p.name COLLATE NOCASE`,
        )
        .all(...params) as { id: string }[]
    ).map((r) => r.id);
  }

  resolveIds(filter: Filter): string[] {
    const params: SQLInputValue[] = [];
    const where = compileFilter(filter, params);
    return (
      this.#db.prepare(`SELECT p.id FROM profiles p WHERE p.deleted_at IS NULL AND ${where}`).all(...params) as {
        id: string;
      }[]
    ).map((r) => r.id);
  }

  get(id: string): ProfileDto {
    const row = this.#db.prepare(`${SELECT_LIST} WHERE p.id = ? AND p.deleted_at IS NULL`).get(id) as unknown as
      | ListRow
      | undefined;
    if (!row) throw notFound('Perfil');
    return toProfileDto(row);
  }

  row(id: string): ProfileRow | undefined {
    return this.#db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as unknown as ProfileRow | undefined;
  }

  #liveRow(id: string): ProfileRow {
    const row = this.row(id);
    if (!row || row.deleted_at) throw notFound('Perfil');
    return row;
  }

  #assertNameFree(name: string, exceptId?: string) {
    const clash = this.#db
      .prepare('SELECT id FROM profiles WHERE name = ? COLLATE NOCASE AND deleted_at IS NULL AND id IS NOT ?')
      .get(name, exceptId ?? null);
    if (clash) throw new HubError(409, 'name_taken', `Ya existe un perfil llamado "${name}"`);
  }

  // ----- escritura ----------------------------------------------------------

  async create(input: CreateInput): Promise<ProfileDto> {
    return this.#createInternal({
      name: input.name,
      description: input.description ?? null,
      personaConfig: input.persona_config ?? '',
      personaFormat: input.persona_format ?? 'text',
      tags: input.tags ?? [],
      spec: specFromInput(input.engine),
    });
  }

  async #createInternal(p: {
    name: string;
    description: string | null;
    personaConfig: string;
    personaFormat: string;
    tags: string[];
    spec: EngineSpec;
    clonedFromId?: string;
    fingerprint?: string | null;
  }): Promise<ProfileDto> {
    validatePersona(p.personaFormat, p.personaConfig);
    const tags = normalizeTagList(p.tags);
    const id = randomUUID();
    tx(this.#db, () => {
      this.#assertNameFree(p.name);
      this.#db
        .prepare(
          `INSERT INTO profiles(id, name, description, persona_config, persona_format, cloned_from_id, engine_spec)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, p.name, p.description, p.personaConfig, p.personaFormat, p.clonedFromId ?? null, JSON.stringify(p.spec));
      this.#tags.setProfileTags(id, tags);
    });

    try {
      await this.#push(id, { fingerprint: p.fingerprint, throwOnError: true });
    } catch (err) {
      if (err instanceof EngineError && !err.retryable) {
        // Donut rechazó la configuración: no dejamos un perfil fantasma en el Hub.
        this.#db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
        throw new HubError(502, `engine_${err.kind}`, err.message);
      }
      // Transitorio (Donut cerrado, etc.): queda pending_create y el Reconciler reintentará.
    }
    this.#events.emit({ type: 'profiles.changed', ids: [id] });
    return this.get(id);
  }

  async update(id: string, input: UpdateInput): Promise<ProfileDto> {
    const row = this.#liveRow(id);
    if (input.row_version !== undefined && input.row_version !== row.row_version) {
      throw new HubError(409, 'version_conflict', 'El perfil cambió mientras lo editabas; recarga y vuelve a intentar', {
        current_row_version: row.row_version,
      });
    }
    const currentSpec = parseJson<EngineSpec>(row.engine_spec, {});
    const patchSpec = specFromInput(input.engine);
    if (row.donut_id && patchSpec.os !== undefined && patchSpec.os !== (row.fingerprint_os ?? null)) {
      throw new HubError(400, 'os_immutable', 'El sistema operativo del fingerprint no se puede cambiar tras crear el perfil (clónalo con otro SO)');
    }
    if (row.donut_id && patchSpec.ephemeral !== undefined && patchSpec.ephemeral !== !!currentSpec.ephemeral) {
      throw new HubError(400, 'ephemeral_immutable', '"ephemeral" solo se puede definir al crear el perfil');
    }
    validatePersona(input.persona_format ?? row.persona_format, input.persona_config ?? row.persona_config);

    const currentTags = this.#tags.tagsOf(id);
    const newTags = input.tags !== undefined ? normalizeTagList(input.tags) : undefined;
    const nameChanged = input.name !== undefined && input.name !== row.name;
    const tagsChanged = newTags !== undefined && !sameSet(newTags, currentTags);
    const specChanged = Object.entries(patchSpec).some(
      ([k, v]) => JSON.stringify(v) !== JSON.stringify((currentSpec as Record<string, unknown>)[k]),
    );
    const engineTouched = nameChanged || tagsChanged || specChanged;

    tx(this.#db, () => {
      if (nameChanged) this.#assertNameFree(input.name!, id);
      this.#db
        .prepare(
          `UPDATE profiles SET
             name = coalesce(?, name),
             description = CASE WHEN ? THEN ? ELSE description END,
             persona_config = coalesce(?, persona_config),
             persona_format = coalesce(?, persona_format),
             engine_spec = ?,
             sync_state = ?,
             sync_error = CASE WHEN ? THEN NULL ELSE sync_error END,
             row_version = row_version + 1,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.name ?? null,
          input.description !== undefined ? 1 : 0,
          input.description ?? null,
          input.persona_config ?? null,
          input.persona_format ?? null,
          JSON.stringify({ ...currentSpec, ...patchSpec }),
          engineTouched ? (row.donut_id ? 'pending_update' : 'pending_create') : row.sync_state,
          engineTouched ? 1 : 0,
          nowIso(),
          id,
        );
      if (tagsChanged) this.#tags.setProfileTags(id, newTags!);
    });

    if (engineTouched) await this.#push(id);
    this.#events.emit({ type: 'profiles.changed', ids: [id] });
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const row = this.#liveRow(id);
    await this.stopSession(id).catch(() => {});
    if (!row.donut_id) {
      this.#db.prepare('UPDATE profiles SET deleted_at = ?, sync_state = ? WHERE id = ?').run(nowIso(), 'synced', id);
    } else {
      this.#db
        .prepare("UPDATE profiles SET sync_state = 'pending_delete', sync_error = NULL, updated_at = ? WHERE id = ?")
        .run(nowIso(), id);
      await this.#push(id, { throwOnError: true }).catch((err) => {
        if (err instanceof EngineError && err.retryable) return; // el Reconciler reintentará
        throw err instanceof EngineError ? new HubError(502, `engine_${err.kind}`, err.message) : err;
      });
    }
    this.#events.emit({ type: 'profiles.changed', ids: [id] });
  }

  async clone(id: string, input: z.infer<typeof ProfileCloneInput>): Promise<{ profile: ProfileDto; warnings: string[] }> {
    const src = this.#liveRow(id);
    if (!src.donut_id || src.sync_state === 'pending_create') {
      throw new HubError(409, 'source_not_synced', 'El perfil origen todavía no existe en Donut');
    }
    const srcSession = this.#db
      .prepare("SELECT id FROM browser_sessions WHERE profile_id = ? AND status IN ('running','stopping')")
      .get(id);
    if (input.copy_storage && srcSession) {
      throw new HubError(409, 'source_running', 'Cierra el perfil origen para copiar cookies/almacenamiento de forma consistente');
    }

    const spec = parseJson<EngineSpec>(src.engine_spec, {});
    const cloneSpec: EngineSpec = {
      ...spec,
      os: (src.fingerprint_os as EngineSpec['os']) ?? spec.os ?? null,
      proxyId: input.proxy === 'same' ? spec.proxyId : input.proxy === 'none' ? null : input.proxy.proxy_id,
      vpnId: input.proxy === 'same' ? spec.vpnId : null,
    };
    const fingerprint = input.fingerprint === 'same' ? await this.#engine.getFingerprint(src.donut_id) : undefined;

    const profile = await this.#createInternal({
      name: input.name,
      description: src.description,
      personaConfig: input.copy_persona ? src.persona_config : '',
      personaFormat: src.persona_format,
      tags: input.copy_tags ? this.#tags.tagsOf(id) : [],
      spec: cloneSpec,
      clonedFromId: id,
      fingerprint,
    });

    const warnings: string[] = [];
    if (input.fingerprint === 'same') warnings.push('Mismo fingerprint que el origen: los dos perfiles son vinculables entre sí.');
    if (input.proxy === 'same') warnings.push('Mismo proxy que el origen: los dos perfiles comparten IP de salida.');
    if (input.copy_storage) {
      if (!profile.donut_id) {
        warnings.push('No se copió el almacenamiento: el clon aún no existe en Donut.');
      } else {
        try {
          const state = await this.#engine.exportStorageState(src.donut_id);
          await this.#engine.importStorageState(profile.donut_id, state);
        } catch (err) {
          warnings.push(`No se pudo copiar el almacenamiento: ${errorMessage(err)}`);
        }
      }
    }
    return { profile, warnings };
  }

  async bulk(input: z.infer<typeof ProfileBulkInput>): Promise<{ affected: number; errors: string[] }> {
    const ids = input.ids ?? this.resolveIds(resolveFilter(input.filter));
    const errors: string[] = [];
    if (input.delete) {
      for (const id of ids) await this.remove(id).catch((e) => errors.push(`${id}: ${errorMessage(e)}`));
      return { affected: ids.length - errors.length, errors };
    }
    const add = normalizeTagList(input.add_tags ?? []);
    const remove = new Set(normalizeTagList(input.remove_tags ?? []).map((t) => t.toLowerCase()));
    const changed: string[] = [];
    tx(this.#db, () => {
      for (const id of ids) {
        const row = this.row(id);
        if (!row || row.deleted_at) continue;
        const current = this.#tags.tagsOf(id);
        const next = normalizeTagList([...current.filter((t) => !remove.has(t.toLowerCase())), ...add]);
        if (sameSet(current, next)) continue;
        this.#tags.setProfileTags(id, next);
        this.#db
          .prepare(
            `UPDATE profiles SET row_version = row_version + 1, updated_at = ?,
               sync_state = CASE WHEN donut_id IS NULL THEN sync_state ELSE 'pending_update' END WHERE id = ?`,
          )
          .run(nowIso(), id);
        changed.push(id);
      }
    });
    await this.pushMany(changed);
    this.#events.emit({ type: 'profiles.changed', ids: changed });
    return { affected: changed.length, errors };
  }

  /** Marca perfiles para re-espejar a Donut (p. ej. tras renombrar un tag) y los empuja. */
  async markDirtyAndPush(ids: string[]) {
    for (const id of ids) {
      this.#db
        .prepare(
          `UPDATE profiles SET row_version = row_version + 1, updated_at = ?,
             sync_state = CASE WHEN donut_id IS NULL THEN sync_state ELSE 'pending_update' END
           WHERE id = ? AND deleted_at IS NULL`,
        )
        .run(nowIso(), id);
    }
    await this.pushMany(ids);
    if (ids.length) this.#events.emit({ type: 'profiles.changed', ids });
  }

  async pushMany(ids: string[], concurrency = 4) {
    const queue = [...ids];
    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (let id = queue.shift(); id; id = queue.shift()) await this.#push(id);
      }),
    );
  }

  // ----- sincronización con el motor -------------------------------------

  /**
   * Aplica en Donut la operación pendiente del perfil. Idempotente y serializado por perfil.
   * Si el perfil cambia durante la llamada (row_version distinto), queda pendiente para el siguiente push.
   */
  #push(id: string, opts: { fingerprint?: string | null; throwOnError?: boolean } = {}): Promise<void> {
    return this.#mutex.run(id, async () => {
      const row = this.row(id);
      if (!row || row.deleted_at) return;
      const version = row.row_version;
      try {
        if (row.sync_state === 'pending_create') {
          let ep: EngineProfile | null = null;
          if (row.sync_error) {
            // Reintento: el intento anterior pudo crear el perfil aunque fallara la respuesta.
            const linked = new Set(
              (this.#db.prepare('SELECT donut_id FROM profiles WHERE donut_id IS NOT NULL').all() as { donut_id: string }[]).map(
                (r) => r.donut_id,
              ),
            );
            ep = (await this.#engine.listProfiles()).find((e) => e.name === row.name && !linked.has(e.engineId)) ?? null;
          }
          const spec = parseJson<EngineSpec>(row.engine_spec, {});
          ep ??= await this.#engine.createProfile({
            name: row.name,
            tags: this.#tags.tagsOf(id),
            ...spec,
            fingerprint: opts.fingerprint,
          });
          this.#markSynced(id, ep, version);
        } else if (row.sync_state === 'pending_update' && row.donut_id) {
          const spec = parseJson<EngineSpec>(row.engine_spec, {});
          const ep = await this.#engine.updateProfile(row.donut_id, {
            name: row.name,
            tags: this.#tags.tagsOf(id),
            version: spec.version,
            proxyId: spec.proxyId,
            vpnId: spec.vpnId,
            groupId: spec.groupId,
            startUrls: spec.startUrls,
            dnsServer: spec.dnsServer,
          });
          this.#markSynced(id, ep, version);
        } else if (row.sync_state === 'pending_delete' && row.donut_id) {
          await this.#engine.deleteProfile(row.donut_id);
          this.#db
            .prepare("UPDATE profiles SET deleted_at = ?, sync_state = 'synced', sync_error = NULL WHERE id = ?")
            .run(nowIso(), id);
        }
      } catch (err) {
        const retryable = err instanceof EngineError ? err.retryable : true;
        this.#db
          .prepare(`UPDATE profiles SET sync_error = ?, sync_state = CASE WHEN ? THEN sync_state ELSE 'error' END WHERE id = ?`)
          .run(errorMessage(err), retryable ? 1 : 0, id);
        this.#events.emit({ type: 'profiles.changed', ids: [id] });
        if (opts.throwOnError) throw err;
      }
    });
  }

  #markSynced(id: string, ep: EngineProfile, expectedVersion: number) {
    this.#db
      .prepare(
        `UPDATE profiles SET donut_id = ?, engine_snapshot = ?, sync_error = NULL,
           sync_state = CASE WHEN row_version = ? THEN 'synced'
                             WHEN sync_state = 'pending_create' THEN 'pending_update'
                             ELSE sync_state END
         WHERE id = ?`,
      )
      .run(ep.engineId, JSON.stringify(ep), expectedVersion, id);
  }

  /** Reintenta operaciones pendientes (llamado por el Reconciler). */
  async retryPending() {
    const ids = (
      this.#db
        .prepare(
          `SELECT id FROM profiles WHERE deleted_at IS NULL
             AND sync_state IN ('pending_create','pending_update','pending_delete')`,
        )
        .all() as { id: string }[]
    ).map((r) => r.id);
    await this.pushMany(ids);
  }

  /**
   * Compara el Hub con la lista actual de Donut:
   *  - cambios hechos desde la UI de Donut (tags, nombre, proxy) → se adoptan en el Hub
   *  - divergencias del Hub → se empujan
   *  - perfiles que desaparecieron → orphaned; perfiles nuevos en Donut → se importan
   */
  async reconcile(engineProfiles: EngineProfile[]): Promise<{ imported: number; orphaned: number; adopted: number }> {
    const byId = new Map(engineProfiles.map((e) => [e.engineId, e]));
    const allRows = this.#db.prepare('SELECT * FROM profiles').all() as unknown as ProfileRow[];
    const linked = new Set(allRows.filter((r) => r.donut_id).map((r) => r.donut_id!));
    const toPush: string[] = [];
    const changed: string[] = [];
    let orphaned = 0;
    let adopted = 0;

    for (const row of allRows) {
      if (row.deleted_at || !row.donut_id || row.sync_state.startsWith('pending_')) continue;
      const ep = byId.get(row.donut_id);
      if (!ep) {
        if (row.sync_state !== 'orphaned') {
          this.#db
            .prepare("UPDATE profiles SET sync_state = 'orphaned', sync_error = ? WHERE id = ?")
            .run('El perfil ya no existe en Donut', row.id);
          orphaned++;
          changed.push(row.id);
        }
        continue;
      }
      const prev = parseJson<EngineProfile | null>(row.engine_snapshot, null);
      const hubTags = this.#tags.tagsOf(row.id);
      const spec = parseJson<EngineSpec>(row.engine_spec, {});
      let needsPush = false;
      let didAdopt = false;

      tx(this.#db, () => {
        // Tags
        if (prev && !sameSet(prev.tags, ep.tags)) {
          this.#tags.setProfileTags(row.id, ep.tags.filter(isValidTagSafe));
          didAdopt = true;
        } else if (!sameSet(hubTags, ep.tags)) needsPush = true;

        // Nombre
        if (prev && prev.name !== ep.name) {
          const clash = this.#db
            .prepare('SELECT 1 FROM profiles WHERE name = ? COLLATE NOCASE AND deleted_at IS NULL AND id <> ?')
            .get(ep.name, row.id);
          if (!clash) {
            this.#db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(ep.name, row.id);
            didAdopt = true;
          } else needsPush = true;
        } else if (row.name !== ep.name) needsPush = true;

        // Config del motor cambiada desde Donut
        const fields = ['proxyId', 'vpnId', 'groupId', 'dnsServer'] as const;
        const nextSpec: EngineSpec = { ...spec };
        for (const f of fields) {
          if (prev && (prev[f] ?? null) !== (ep[f] ?? null)) {
            nextSpec[f] = ep[f];
            didAdopt = true;
          }
        }
        if (prev && JSON.stringify(prev.startUrls) !== JSON.stringify(ep.startUrls)) {
          nextSpec.startUrls = ep.startUrls;
          didAdopt = true;
        }

        this.#db
          .prepare(
            `UPDATE profiles SET engine_snapshot = ?, engine_spec = ?,
               sync_state = CASE WHEN sync_state = 'orphaned' THEN 'synced' ELSE sync_state END,
               sync_error = CASE WHEN sync_state = 'orphaned' THEN NULL ELSE sync_error END,
               row_version = row_version + ?, updated_at = CASE WHEN ? THEN ? ELSE updated_at END
             WHERE id = ?`,
          )
          .run(JSON.stringify(ep), JSON.stringify(nextSpec), didAdopt ? 1 : 0, didAdopt ? 1 : 0, nowIso(), row.id);
        if (needsPush && row.sync_state === 'synced') {
          this.#db.prepare("UPDATE profiles SET sync_state = 'pending_update' WHERE id = ?").run(row.id);
          toPush.push(row.id);
        }
      });
      if (didAdopt) {
        adopted++;
        changed.push(row.id);
      }
      if (prev?.isRunning !== ep.isRunning) changed.push(row.id);
    }

    // Importar perfiles creados desde la UI de Donut
    let imported = 0;
    for (const ep of engineProfiles) {
      if (linked.has(ep.engineId)) continue;
      const id = randomUUID();
      let name = ep.name;
      for (let n = 2; this.#db.prepare('SELECT 1 FROM profiles WHERE name = ? COLLATE NOCASE AND deleted_at IS NULL').get(name); n++) {
        name = `${ep.name} (${n})`;
      }
      tx(this.#db, () => {
        this.#db
          .prepare(
            `INSERT INTO profiles(id, donut_id, name, engine_spec, engine_snapshot, sync_state)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(id, ep.engineId, name, JSON.stringify(specFromEngine(ep)), JSON.stringify(ep), name === ep.name ? 'synced' : 'pending_update');
        this.#tags.setProfileTags(id, ep.tags.filter(isValidTagSafe));
      });
      if (name !== ep.name) toPush.push(id);
      imported++;
      changed.push(id);
    }

    await this.pushMany(toPush);
    if (changed.length || toPush.length) this.#events.emit({ type: 'profiles.changed', ids: [...changed, ...toPush] });
    return { imported, orphaned, adopted };
  }
}

function isValidTagSafe(name: string): boolean {
  try {
    normalizeTagList([name]);
    return true;
  } catch {
    return false;
  }
}
