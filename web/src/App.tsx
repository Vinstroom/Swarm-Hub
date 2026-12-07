import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, NavLink, Outlet, Route, Routes } from 'react-router';
import { MonitorPlay, Radio, Settings as SettingsIcon, Users, type LucideIcon } from 'lucide-react';
import { api, type Health, type SwarmStatus } from './lib/api.ts';
import { useHubEvents } from './lib/events.ts';
import { StatusDot, cx, type Tone } from './components/ui.tsx';
import { ChannelsPage } from './pages/ChannelsPage.tsx';
import { ChannelDetailPage } from './pages/ChannelDetailPage.tsx';
import { BroadcastPage } from './pages/BroadcastPage.tsx';
import { ProfilesPage } from './pages/ProfilesPage.tsx';
import { ProfileDetailPage } from './pages/ProfileDetailPage.tsx';
import { BrowsersPage } from './pages/BrowsersPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';

const NAV: { to: string; label: string; icon: LucideIcon }[] = [
  { to: '/canales', label: 'Canales', icon: Radio },
  { to: '/perfiles', label: 'Perfiles', icon: Users },
  { to: '/navegadores', label: 'Navegadores', icon: MonitorPlay },
  { to: '/ajustes', label: 'Ajustes', icon: SettingsIcon },
];

export const DONUT_REASON: Record<string, string> = {
  unreachable: 'No responde. ¿Está abierto?',
  unauthorized: 'Token inválido',
  terms_not_accepted: 'Acepta los términos de Wayfern',
  payment_required: 'Requiere plan de pago',
};

export function App() {
  const qc = useQueryClient();
  useHubEvents(qc);
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Navigate to="/canales" replace />} />
        <Route path="canales" element={<ChannelsPage />} />
        <Route path="canales/:id/transmisiones/:bid" element={<BroadcastPage />} />
        <Route path="canales/:id/*" element={<ChannelDetailPage />} />
        <Route path="perfiles" element={<ProfilesPage />} />
        <Route path="perfiles/:id/*" element={<ProfileDetailPage />} />
        <Route path="navegadores/*" element={<BrowsersPage />} />
        <Route path="ajustes" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/canales" replace />} />
      </Route>
    </Routes>
  );
}

function Logo() {
  return (
    <div className="flex items-center gap-2.5 px-2">
      <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden>
        <rect width="24" height="24" rx="6" className="fill-accent" />
        <circle cx="8" cy="9" r="2.2" className="fill-canvas" />
        <circle cx="16" cy="9" r="2.2" className="fill-canvas" />
        <circle cx="12" cy="16" r="2.2" className="fill-canvas" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight text-fg">Swarm Hub</span>
    </div>
  );
}

function Layout() {
  const health = useQuery({ queryKey: ['health'], queryFn: () => api.get<Health>('/health'), refetchInterval: 5000 });

  return (
    <div className="min-h-screen">
      <a
        href="#contenido"
        className="sr-only z-50 rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-fg focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Saltar al contenido
      </a>
      {/* Barra lateral (escritorio) */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line bg-surface md:flex">
        <div className="pt-5 pb-6 pl-4">
          <Logo />
        </div>
        <nav className="flex flex-col gap-0.5 px-3" aria-label="Principal">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) =>
                cx(
                  'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                  isActive ? 'bg-raised text-fg' : 'text-fg-muted hover:bg-raised/60 hover:text-fg',
                )
              }
            >
              <n.icon className="h-4 w-4" aria-hidden />
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="mt-auto border-t border-line p-4">
          <ServicesStatus health={health.data} />
        </div>
      </aside>

      {/* Barra superior (móvil / ventanas estrechas) */}
      <header className="sticky top-0 z-30 flex items-center gap-2 overflow-x-auto border-b border-line bg-surface px-3 py-2 md:hidden">
        <Logo />
        <nav className="ml-auto flex gap-1" aria-label="Principal">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              aria-label={n.label}
              title={n.label}
              className={({ isActive }) => cx('rounded-md p-2', isActive ? 'bg-raised text-fg' : 'text-fg-muted')}
            >
              <n.icon className="h-4 w-4" />
            </NavLink>
          ))}
        </nav>
      </header>

      <div className="md:pl-60">
        {health.isError && (
          <div role="alert" className="border-b border-danger/30 bg-danger-soft px-6 py-2.5 text-sm text-danger">
            No se puede contactar con el servidor del Hub: {(health.error as Error).message}
          </div>
        )}
        <main id="contenido" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-6 focus:outline-none md:px-8 md:py-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function ServicesStatus({ health }: { health: Health | undefined }) {
  const swarm = useQuery({ queryKey: ['swarm-status'], queryFn: () => api.get<SwarmStatus>('/swarm/status'), refetchInterval: 10_000 });
  const s = swarm.data;

  const rows: { label: string; tone: Tone; detail: string; title?: string }[] = [
    {
      label: 'Donut',
      tone: !health ? 'neutral' : health.engine.ok ? 'ok' : 'danger',
      detail: !health ? 'Conectando…' : health.engine.ok ? 'Conectado' : (DONUT_REASON[health.engine.reason] ?? health.engine.reason),
      title: health && !health.engine.ok ? health.engine.message : health?.engine.url,
    },
    {
      label: 'Listen',
      tone: !s ? 'neutral' : !s.listen.configured ? 'neutral' : s.listen.ok ? 'ok' : 'danger',
      detail: !s ? '…' : !s.listen.configured ? 'Sin configurar' : s.listen.ok ? 'Transcripción' : 'Apagado',
      title: s?.listen.url ?? undefined,
    },
    {
      label: 'Agents',
      tone: !s ? 'neutral' : !s.agents.configured ? 'neutral' : s.agents.ok ? 'ok' : 'danger',
      detail: !s ? '…' : !s.agents.configured ? 'Sin configurar' : s.agents.ok ? 'IA' : 'Apagado',
      title: s?.agents.url ?? undefined,
    },
  ];

  return (
    <div className="grid gap-3">
      <NavLink to="/ajustes" className="grid gap-2 rounded-md text-xs" aria-label="Estado de los servicios (ver ajustes)">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center gap-2" title={r.title}>
            <StatusDot tone={r.tone} />
            <span className="font-medium text-fg">{r.label}</span>
            <span className="ml-auto truncate text-fg-subtle">{r.detail}</span>
          </div>
        ))}
      </NavLink>
      {health && (
        <div className="flex justify-between border-t border-line pt-3 text-xs text-fg-subtle">
          <span title="CPU media de los últimos 5 s">CPU {health.system.cpu_pct}%</span>
          <span title="RAM libre">{(health.system.free_mem_mb / 1024).toFixed(1)} GB libres</span>
          <span title="Navegadores abiertos / límite">
            {health.active_sessions}/{health.max_instances}
          </span>
        </div>
      )}
    </div>
  );
}
