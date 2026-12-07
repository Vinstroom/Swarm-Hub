import { z } from 'zod';
import type { SQLInputValue } from 'node:sqlite';
import { HubError } from '../lib/util.ts';

/**
 * Filter AST compartido por la UI, la API y el Batch Launcher.
 *
 * Sintaxis textual (se parsea al mismo AST):
 *   qa geo:es                    → tag "qa" AND tag "geo:es" (AND implícito)
 *   qa AND (android OR ios)      → operadores AND / OR / NOT (sin distinguir mayúsculas)
 *   -banned  |  NOT banned       → negación
 *   geo:*                        → cualquier tag del namespace "geo"
 *   "checkout flow"              → búsqueda de texto en nombre, descripción y persona_config
 *   is:running | is:stopped | is:error
 */
export type Filter =
  | { and: Filter[] }
  | { or: Filter[] }
  | { not: Filter }
  | { tag: string }
  | { tagNs: string }
  | { text: string }
  | { state: 'running' | 'stopped' | 'error' }
  | { ids: string[] };

export const FilterSchema: z.ZodType<Filter> = z.lazy(() =>
  z.union([
    z.strictObject({ and: z.array(FilterSchema) }),
    z.strictObject({ or: z.array(FilterSchema) }),
    z.strictObject({ not: FilterSchema }),
    z.strictObject({ tag: z.string().min(1) }),
    z.strictObject({ tagNs: z.string().min(1) }),
    z.strictObject({ text: z.string() }),
    z.strictObject({ state: z.enum(['running', 'stopped', 'error']) }),
    z.strictObject({ ids: z.array(z.string()) }),
  ]),
);

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

type Token =
  | { kind: 'lparen' | 'rparen' | 'and' | 'or' | 'not'; pos: number }
  | { kind: 'term'; value: string; quoted: boolean; pos: number };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === '(' || ch === ')') {
      tokens.push({ kind: ch === '(' ? 'lparen' : 'rparen', pos: i });
      i++;
    } else if (ch === '-' && i + 1 < input.length && !/[\s)]/.test(input[i + 1])) {
      tokens.push({ kind: 'not', pos: i });
      i++;
    } else if (ch === '"') {
      const end = input.indexOf('"', i + 1);
      if (end === -1) throw parseError('comilla sin cerrar', i);
      tokens.push({ kind: 'term', value: input.slice(i + 1, end), quoted: true, pos: i });
      i = end + 1;
    } else {
      const start = i;
      while (i < input.length && !/[\s()"]/.test(input[i])) i++;
      const word = input.slice(start, i);
      const upper = word.toUpperCase();
      if (upper === 'AND' || upper === 'OR' || upper === 'NOT') {
        tokens.push({ kind: upper.toLowerCase() as 'and' | 'or' | 'not', pos: start });
      } else {
        tokens.push({ kind: 'term', value: word, quoted: false, pos: start });
      }
    }
  }
  return tokens;
}

function parseError(message: string, pos: number) {
  return new HubError(400, 'invalid_filter', `Filtro inválido: ${message} (posición ${pos + 1})`);
}

export function parseFilter(input: string): Filter {
  const tokens = tokenize(input);
  let i = 0;
  const peek = () => tokens[i];

  function parseOr(): Filter {
    const items = [parseAnd()];
    while (peek()?.kind === 'or') {
      i++;
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0] : { or: items };
  }

  function parseAnd(): Filter {
    const items = [parseUnary()];
    for (;;) {
      const t = peek();
      if (!t || t.kind === 'or' || t.kind === 'rparen') break;
      if (t.kind === 'and') i++;
      items.push(parseUnary());
    }
    return items.length === 1 ? items[0] : { and: items };
  }

  function parseUnary(): Filter {
    const t = peek();
    if (!t) throw parseError('se esperaba un término', input.length);
    if (t.kind === 'not') {
      i++;
      return { not: parseUnary() };
    }
    if (t.kind === 'lparen') {
      i++;
      const inner = parseOr();
      if (peek()?.kind !== 'rparen') throw parseError('falta ")"', peek()?.pos ?? input.length);
      i++;
      return inner;
    }
    if (t.kind === 'term') {
      i++;
      return termToFilter(t.value, t.quoted, t.pos);
    }
    throw parseError(`token inesperado "${t.kind.toUpperCase()}"`, t.pos);
  }

  if (tokens.length === 0) return { and: [] };
  const result = parseOr();
  if (i < tokens.length) throw parseError('token inesperado', tokens[i].pos);
  return result;
}

function termToFilter(value: string, quoted: boolean, pos: number): Filter {
  if (quoted) return { text: value };
  const lower = value.toLowerCase();
  if (lower.startsWith('is:')) {
    const state = lower.slice(3);
    if (state === 'running' || state === 'stopped' || state === 'error') return { state };
    throw parseError(`estado desconocido "${value}" (usa is:running, is:stopped o is:error)`, pos);
  }
  if (lower.startsWith('text:')) return { text: value.slice(5) };
  if (value.endsWith(':*') && value.length > 2) return { tagNs: value.slice(0, -2) };
  return { tag: value };
}

// ---------------------------------------------------------------------------
// Compilador a SQL (alias de perfiles: `p`)
// ---------------------------------------------------------------------------

const TAG_EXISTS =
  'EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.profile_id = p.id AND ';
const ACTIVE_SESSION =
  "EXISTS (SELECT 1 FROM browser_sessions s WHERE s.profile_id = p.id AND s.status IN ('running','stopping'))";

/** Convierte texto libre en una consulta FTS5 segura: cada palabra como prefijo, todas requeridas. */
export function toFtsQuery(text: string): string | null {
  const words = text
    .split(/\s+/)
    .map((w) => w.replace(/"/g, ''))
    .filter(Boolean);
  if (words.length === 0) return null;
  return words.map((w) => `"${w}"*`).join(' ');
}

export function compileFilter(f: Filter, params: SQLInputValue[]): string {
  if ('and' in f) {
    if (f.and.length === 0) return '1=1';
    return '(' + f.and.map((x) => compileFilter(x, params)).join(' AND ') + ')';
  }
  if ('or' in f) {
    if (f.or.length === 0) return '1=0';
    return '(' + f.or.map((x) => compileFilter(x, params)).join(' OR ') + ')';
  }
  if ('not' in f) return `NOT ${compileFilter(f.not, params)}`;
  if ('tag' in f) {
    params.push(f.tag);
    return `${TAG_EXISTS}t.name = ?)`;
  }
  if ('tagNs' in f) {
    params.push(f.tagNs.toLowerCase());
    return `${TAG_EXISTS}t.namespace = ?)`;
  }
  if ('text' in f) {
    const q = toFtsQuery(f.text);
    if (!q) return '1=1';
    params.push(q);
    return 'p.rowid IN (SELECT rowid FROM profiles_fts WHERE profiles_fts MATCH ?)';
  }
  if ('state' in f) {
    if (f.state === 'running') return ACTIVE_SESSION;
    if (f.state === 'stopped') return `NOT ${ACTIVE_SESSION}`;
    return "(p.sync_state IN ('error','orphaned') OR p.sync_error IS NOT NULL)";
  }
  if ('ids' in f) {
    if (f.ids.length === 0) return '1=0';
    params.push(...f.ids);
    return `p.id IN (${f.ids.map(() => '?').join(',')})`;
  }
  throw new HubError(400, 'invalid_filter', 'Nodo de filtro desconocido');
}

/** Acepta un AST (objeto) o la sintaxis textual. */
export function resolveFilter(input: unknown): Filter {
  if (input == null || input === '') return { and: [] };
  if (typeof input === 'string') return parseFilter(input);
  const parsed = FilterSchema.safeParse(input);
  if (!parsed.success) throw new HubError(400, 'invalid_filter', 'Filtro inválido', parsed.error.issues);
  return parsed.data;
}
