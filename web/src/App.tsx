import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Health } from './lib/api.ts';
import { useHubEvents } from './lib/events.ts';
import { cx } from './components/ui.tsx';
import { ProfilesPage } from './pages/ProfilesPage.tsx';
import { LauncherPage, type LaunchPreset } from './pages/LauncherPage.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';

type Tab = 'profiles' | 'launcher' | 'sessions' | 'settings';

const TABS: { id: Tab; label: string }[] = [
  { id: 'profiles', label: 'Perfiles' },
  { id: 'launcher', label: 'Lanzador' },
  { id: 'sessions', label: 'Sesiones' },
  { id: 'settings', label: 'Ajustes' },
];

const REASON: Record<string, string> = {
  unreachable: 'Donut no responde (¿está abierto?)',
  unauthorized: 'Token de Donut inválido',
  terms_not_accepted: 'Acepta los términos de Wayfern en Donut',
  payment_required: 'Donut requiere plan de pago',
};

export function App() {
  const qc = useQueryClient();
  useHubEvents(qc);
  const [tab, setTab] = useState<Tab>('profiles');
  const [preset, setPreset] = useState<LaunchPreset | null>(null);
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<Health>('/health'), refetchInterval: 5000 });
  const h = health.data;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b border-zinc-800 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <svg viewBox="0 0 32 32" className="h-5 w-5" aria-hidden>
              <circle cx="9" cy="10" r="5" fill="#10b981" />
              <circle cx="23" cy="10" r="5" fill="#6366f1" />
              <circle cx="16" cy="22" r="5" fill="#f59e0b" />
            </svg>
            <span className="font-semibold tracking-tight text-zinc-100">Swarm Hub</span>
          </div>
          <nav className="flex gap-1">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cx(
                  'rounded-md px-3 py-1.5 text-sm',
                  tab === t.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:text-zinc-100',
                )}
              >
                {t.label}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-4 text-xs text-zinc-400">
            {h && (
              <>
                <span title="CPU media 5 s">CPU {h.system.cpu_pct}%</span>
                <span title="RAM libre">RAM {(h.system.free_mem_mb / 1024).toFixed(1)} GB libres</span>
                <span>
                  Abiertas {h.active_sessions}/{h.max_instances}
                </span>
              </>
            )}
            <button
              onClick={() => setTab('settings')}
              className={cx(
                'flex items-center gap-1.5 rounded-full px-2.5 py-1 ring-1',
                h?.engine.ok ? 'bg-emerald-950/60 text-emerald-300 ring-emerald-800/60' : 'bg-red-950/60 text-red-300 ring-red-800/60',
              )}
              title={h && !h.engine.ok ? h.engine.message : h?.engine.url}
            >
              <span className={cx('h-1.5 w-1.5 rounded-full', h?.engine.ok ? 'bg-emerald-400' : 'bg-red-400')} />
              {!h ? 'Conectando…' : h.engine.ok ? `Donut · ${h.engine.profileCount} perfiles` : (REASON[h.engine.reason] ?? h.engine.reason)}
            </button>
          </div>
        </div>
      </header>

      {health.isError && (
        <div className="border-b border-red-900/60 bg-red-950/40 px-4 py-2 text-center text-sm text-red-300">
          No se puede contactar con el servidor del Hub: {(health.error as Error).message}
        </div>
      )}

      <main className="mx-auto max-w-[1500px] px-4 py-5">
        {tab === 'profiles' && (
          <ProfilesPage
            onLaunchSelection={(filter, label) => {
              setPreset({ filter, label });
              setTab('launcher');
            }}
          />
        )}
        {tab === 'launcher' && <LauncherPage preset={preset} clearPreset={() => setPreset(null)} />}
        {tab === 'sessions' && <SessionsPage />}
        {tab === 'settings' && <SettingsPage />}
      </main>
    </div>
  );
}
