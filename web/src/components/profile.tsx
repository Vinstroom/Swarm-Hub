import type { Profile } from '../lib/api.ts';
import { Status, type Tone } from './ui.tsx';

export const OS_LABEL: Record<string, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android', ios: 'iOS' };

const SYNC_STATUS: Partial<Record<Profile['sync_state'], { tone: Tone; label: string }>> = {
  pending_create: { tone: 'warn', label: 'Creando en Donut…' },
  pending_update: { tone: 'warn', label: 'Sincronizando…' },
  pending_delete: { tone: 'warn', label: 'Borrando…' },
  error: { tone: 'danger', label: 'Error de sincronización' },
  orphaned: { tone: 'danger', label: 'No existe en Donut' },
};

/** Estado del perfil: problemas de sincronización primero, luego abierto/cerrado. */
export function ProfileState({ p }: { p: Profile }) {
  const sync = SYNC_STATUS[p.sync_state];
  if (sync) {
    return (
      <Status tone={sync.tone} title={p.sync_error ?? undefined}>
        {sync.label}
      </Status>
    );
  }
  if (p.session) return <Status tone="accent">Abierto</Status>;
  if (p.engine.running_in_donut) {
    return (
      <Status tone="accent" title="Abierto desde Donut. Pulsa Abrir para registrarlo en el Hub.">
        Abierto en Donut
      </Status>
    );
  }
  return <Status tone="neutral">Cerrado</Status>;
}
