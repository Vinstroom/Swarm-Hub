import { useQuery } from '@tanstack/react-query';
import { NavLink, Route, Routes, useLocation, useNavigate } from 'react-router';
import { api, type Session } from '../lib/api.ts';
import { PageHeader, cx, useTitle } from '../components/ui.tsx';
import { LauncherPage, type LaunchPreset } from './LauncherPage.tsx';
import { SessionsPage } from './SessionsPage.tsx';

export function BrowsersPage() {
  const location = useLocation();
  const navigate = useNavigate();
  useTitle('Navegadores');
  const preset = (location.state as { preset?: LaunchPreset } | null)?.preset ?? null;
  const open = useQuery({
    queryKey: ['sessions', false],
    queryFn: () => api.get<Session[]>('/sessions?status=active'),
    refetchInterval: 5000,
  });
  const openCount = open.data?.length ?? 0;

  const tab = (to: string, label: string, end = false) => (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cx(
          '-mb-px border-b-2 px-1 pb-2.5 text-sm font-medium transition-colors',
          isActive ? 'border-accent text-fg' : 'border-transparent text-fg-muted hover:text-fg',
        )
      }
    >
      {label}
    </NavLink>
  );

  return (
    <>
      <PageHeader
        title="Navegadores"
        description="Abre perfiles de Donut en lote, de forma escalonada, y consulta los que están abiertos ahora."
      />
      <nav className="mb-6 flex gap-6 border-b border-line" aria-label="Secciones de navegadores">
        {tab('/navegadores', 'Lanzar en lote', true)}
        {tab('/navegadores/abiertos', openCount ? `Abiertos ahora (${openCount})` : 'Abiertos ahora')}
      </nav>
      <Routes>
        <Route index element={<LauncherPage preset={preset} clearPreset={() => navigate(location.pathname, { replace: true, state: null })} />} />
        <Route path="abiertos" element={<SessionsPage />} />
      </Routes>
    </>
  );
}
