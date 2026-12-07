import { z } from 'zod';
import { tx, type Db } from '../db/db.ts';
import { HubError, notFound } from '../lib/util.ts';
import type { EventBus } from '../lib/events.ts';

const TAG_RE = /^[\p{L}\p{N}_.:/+#@][\p{L}\p{N}_.:/+#@-]{0,63}$/u;
const RESERVED = new Set(['and', 'or', 'not']);

/** Sin espacios, comas, comillas ni paréntesis (para que la sintaxis de filtro sea inequívoca). */
export function normalizeTagName(raw: string): string {
  const name = raw.trim();
  const lower = name.toLowerCase();
  if (!TAG_RE.test(name) || name.endsWith(':*')) {
    throw new HubError(
      400,
      'invalid_tag',
      `Tag inválido "${raw}": 1–64 caracteres, sin espacios, comas, comillas ni paréntesis, y sin "-" inicial`,
    );
  }
  if (RESERVED.has(lower) || lower.startsWith('is:') || lower.startsWith('text:')) {
    throw new HubError(400, 'invalid_tag', `"${raw}" es una palabra reservada del filtro`);
  }
  return name;
}

export function normalizeTagList(raw: string[]): string[] {
  const seen = new Map<string, string>();
  for (const r of raw) {
    const n = normalizeTagName(r);
    if (!seen.has(n.toLowerCase())) seen.set(n.toLowerCase(), n);
  }
  return [...seen.values()];
}

export const TagCreateInput = z.strictObject({
  name: z.string(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable()
    .optional(),
  description: z.string().max(500).nullable().optional(),
});
export const TagUpdateInput = TagCreateInput.partial();

export interface TagDto {
  id: number;
  name: string;
  namespace: string | null;
  color: string | null;
  description: string | null;
  profile_count: number;
}

export class TagService {
  #db: Db;
  #events: EventBus;

  constructor(db: Db, events: EventBus) {
    this.#db = db;
    this.#events = events;
  }

  list(): TagDto[] {
    return this.#db
      .prepare(
        `SELECT t.id, t.name, t.namespace, t.color, t.description,
                (SELECT count(*) FROM profile_tags pt JOIN profiles p ON p.id = pt.profile_id
                  WHERE pt.tag_id = t.id AND p.deleted_at IS NULL) AS profile_count
           FROM tags t ORDER BY t.name COLLATE NOCASE`,
      )
      .all() as unknown as TagDto[];
  }

  get(id: number): TagDto {
    const tag = this.list().find((t) => t.id === id);
    if (!tag) throw notFound('Tag');
    return tag;
  }

  /** Crea los tags que no existan; devuelve los nombres canónicos (respetando el uso de mayúsculas ya guardado). */
  ensure(names: string[]): { id: number; name: string }[] {
    const insert = this.#db.prepare('INSERT INTO tags(name) VALUES (?) ON CONFLICT(name) DO NOTHING');
    const select = this.#db.prepare('SELECT id, name FROM tags WHERE name = ?');
    let created = false;
    const out = normalizeTagList(names).map((n) => {
      if (insert.run(n).changes > 0) created = true;
      return select.get(n) as { id: number; name: string };
    });
    if (created) this.#events.emit({ type: 'tags.changed' });
    return out;
  }

  tagsOf(profileId: string): string[] {
    return (
      this.#db
        .prepare(
          `SELECT t.name FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
            WHERE pt.profile_id = ? ORDER BY t.name COLLATE NOCASE`,
        )
        .all(profileId) as { name: string }[]
    ).map((r) => r.name);
  }

  setProfileTags(profileId: string, names: string[]): string[] {
    return tx(this.#db, () => {
      const tags = this.ensure(names);
      this.#db.prepare('DELETE FROM profile_tags WHERE profile_id = ?').run(profileId);
      const ins = this.#db.prepare('INSERT INTO profile_tags(profile_id, tag_id) VALUES (?, ?)');
      for (const t of tags) ins.run(profileId, t.id);
      return tags.map((t) => t.name);
    });
  }

  create(input: z.infer<typeof TagCreateInput>): TagDto {
    const name = normalizeTagName(input.name);
    const exists = this.#db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
    if (exists) throw new HubError(409, 'tag_exists', `El tag "${name}" ya existe`);
    const { lastInsertRowid } = this.#db
      .prepare('INSERT INTO tags(name, color, description) VALUES (?, ?, ?)')
      .run(name, input.color ?? null, input.description ?? null);
    this.#events.emit({ type: 'tags.changed' });
    return this.get(Number(lastInsertRowid));
  }

  /** Devuelve los perfiles afectados si cambió el nombre (hay que re-espejarlos a Donut). */
  update(id: number, input: z.infer<typeof TagUpdateInput>): { tag: TagDto; affectedProfiles: string[] } {
    const current = this.get(id);
    let affected: string[] = [];
    tx(this.#db, () => {
      if (input.name !== undefined) {
        const name = normalizeTagName(input.name);
        if (name !== current.name) {
          const clash = this.#db.prepare('SELECT id FROM tags WHERE name = ? AND id <> ?').get(name, id);
          if (clash) throw new HubError(409, 'tag_exists', `El tag "${name}" ya existe`);
          this.#db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(name, id);
          affected = this.#profilesWith(id);
        }
      }
      if (input.color !== undefined) this.#db.prepare('UPDATE tags SET color = ? WHERE id = ?').run(input.color, id);
      if (input.description !== undefined)
        this.#db.prepare('UPDATE tags SET description = ? WHERE id = ?').run(input.description, id);
    });
    this.#events.emit({ type: 'tags.changed' });
    return { tag: this.get(id), affectedProfiles: affected };
  }

  delete(id: number): { affectedProfiles: string[] } {
    this.get(id);
    const affected = this.#profilesWith(id);
    this.#db.prepare('DELETE FROM tags WHERE id = ?').run(id);
    this.#events.emit({ type: 'tags.changed' });
    return { affectedProfiles: affected };
  }

  #profilesWith(tagId: number): string[] {
    return (
      this.#db
        .prepare(
          `SELECT pt.profile_id AS id FROM profile_tags pt JOIN profiles p ON p.id = pt.profile_id
            WHERE pt.tag_id = ? AND p.deleted_at IS NULL`,
        )
        .all(tagId) as { id: string }[]
    ).map((r) => r.id);
  }
}
