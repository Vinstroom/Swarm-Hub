/** Formatos de fecha y duración en español, relativos al día local. */

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (sameDay(d, today)) return 'Hoy';
  if (sameDay(d, yesterday)) return 'Ayer';
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
  if (d.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
  const s = d.toLocaleDateString('es', opts);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
}

/** "Hoy, 20:04" · "Ayer, 21:00" · "Lun, 5 dic, 21:00" */
export function whenLabel(iso: string): string {
  return `${dayLabel(iso)}, ${timeLabel(iso)}`;
}

export function durationLabel(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return 'menos de 1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('es')} ${n === 1 ? one : many}`;
}

/** 9.999 → \"10 mil\", 1.234.567 → \"1,2 M\". Abrevia para que el gasto de tokens quepa en una línea. */
export function tokenCount(n: number): string {
  if (n < 10_000) return n.toLocaleString('es');
  return new Intl.NumberFormat('es', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

/** \"45.678 tokens\" o \"1,2 M tokens\". */
export function tokenLabel(n: number): string {
  return `${tokenCount(n)} tokens`;
}
