import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getHubToken, setHubToken, type EngineHealth, type Settings, type SwarmStatus } from '../lib/api.ts';
import { Button, Card, ErrorBox, Field, Input, PageHeader, Status, useTitle } from '../components/ui.tsx';

export function SettingsPage() {
  const qc = useQueryClient();
  useTitle('Ajustes');
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/settings') });
  const swarm = useQuery({ queryKey: ['swarm-status'], queryFn: () => api.get<SwarmStatus>('/swarm/status'), refetchInterval: 10_000 });
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [maxInstances, setMaxInstances] = useState(20);
  const [hubToken, setHubTokenState] = useState(getHubToken() ?? '');

  useEffect(() => {
    if (settings.data) {
      setUrl(settings.data.donut_url);
      setMaxInstances(settings.data.max_instances);
    }
  }, [settings.data]);

  const save = useMutation({
    mutationFn: () =>
      api.put<Settings>('/settings', {
        ...(settings.data?.donut_url_from_env ? {} : { donut_url: url }),
        ...(token && !settings.data?.donut_token_from_env ? { donut_token: token } : {}),
        max_instances: maxInstances,
      }),
    onSuccess: () => {
      setToken('');
      void qc.invalidateQueries();
    },
  });
  const test = useMutation({ mutationFn: () => api.get<EngineHealth>('/engine/health') });
  const reconcile = useMutation({ mutationFn: () => api.post<{ result: unknown }>('/engine/reconcile') });

  const s = settings.data;
  const sw = swarm.data;

  return (
    <>
      <PageHeader title="Ajustes" description="Conexiones con Donut y con los servicios de transcripción e IA." />
      <div className="grid max-w-3xl gap-6">
        <Card
          title="Donut Browser"
          description={
            <>
              Activa la API local en Donut (Ajustes → API) y copia el token. Por defecto escucha en <code className="text-fg">http://127.0.0.1:10108</code>.
            </>
          }
        >
          <div className="grid gap-4">
            <Field label="URL de la API" hint={s?.donut_url_from_env ? 'Definida en .env (DONUT_URL).' : undefined}>
              <Input value={url} disabled={s?.donut_url_from_env} onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Field
              label="Token"
              hint={s?.donut_token_from_env ? 'Definido en .env (DONUT_TOKEN).' : s?.donut_token_set ? 'Configurado. Déjalo vacío para mantenerlo.' : 'Sin configurar.'}
            >
              <Input type="password" value={token} disabled={s?.donut_token_from_env} onChange={(e) => setToken(e.target.value)} placeholder="••••••••" />
            </Field>
            <Field label="Máximo de navegadores abiertos a la vez" hint="Límite para todos los lotes y aperturas individuales.">
              <Input type="number" min={1} max={500} value={maxInstances} onChange={(e) => setMaxInstances(Number(e.target.value))} className="w-32" />
            </Field>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button variant="primary" onClick={() => save.mutate()} disabled={save.isPending}>
                Guardar
              </Button>
              <Button onClick={() => test.mutate()} disabled={test.isPending}>
                Probar conexión
              </Button>
              <Button variant="ghost" onClick={() => reconcile.mutate()} disabled={reconcile.isPending}>
                Sincronizar perfiles ahora
              </Button>
              {test.data &&
                (test.data.ok ? (
                  <Status tone="ok">Conectado · {test.data.profileCount} perfiles</Status>
                ) : (
                  <Status tone="danger" title={test.data.message}>
                    {test.data.message}
                  </Status>
                ))}
              {reconcile.isSuccess && <Status tone="ok">Sincronizado</Status>}
            </div>
            <ErrorBox error={save.error ?? test.error ?? reconcile.error} />
          </div>
        </Card>

        <Card
          title="Transcripción e IA"
          description={
            <>
              Swarm Listen transcribe los canales, Swarm Agents genera los mensajes y Swarm Worker los escribe y envía en el chat. Se configuran con{' '}
              <code className="text-fg">HUB_LISTEN_URL</code>, <code className="text-fg">HUB_AGENTS_URL</code> y <code className="text-fg">HUB_WORKER_URL</code> en{' '}
              <code className="text-fg">.env</code>.
            </>
          }
        >
          <dl className="grid gap-3 text-sm">
            {(
              [
                ['Swarm Listen', 'Transcripción en vivo', sw?.listen],
                ['Swarm Agents', 'Mensajes de la IA', sw?.agents],
                ['Swarm Worker', 'Escritura y envío al chat', sw?.worker],
              ] as const
            ).map(([name, role, st]) => (
              <div key={name} className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <dt className="w-40">
                  <div className="font-medium text-fg">{name}</div>
                  <div className="text-xs text-fg-subtle">{role}</div>
                </dt>
                <dd className="flex min-w-0 flex-1 items-center justify-between gap-3">
                  {st?.url ? <code className="truncate text-xs text-fg-muted">{st.url}</code> : <span className="text-xs text-fg-subtle">Sin URL</span>}
                  {!st ? (
                    <Status>Comprobando…</Status>
                  ) : !st.configured ? (
                    <Status>Desactivado</Status>
                  ) : st.ok ? (
                    <Status tone="ok">Funcionando</Status>
                  ) : (
                    <Status tone="danger">No responde</Status>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </Card>

        <Card
          title="Token del Hub"
          description={
            s?.hub_token_required
              ? 'El Hub exige token (HUB_TOKEN). Introdúcelo para que esta interfaz pueda hablar con la API.'
              : 'El Hub solo acepta conexiones desde este equipo y no necesita token. Define HUB_TOKEN en .env si necesitas acceso desde contenedores u otra interfaz.'
          }
        >
          <div className="flex gap-2">
            <Input type="password" value={hubToken} onChange={(e) => setHubTokenState(e.target.value)} placeholder="HUB_TOKEN" aria-label="Token del Hub" />
            <Button
              onClick={() => {
                setHubToken(hubToken || null);
                window.location.reload();
              }}
            >
              Guardar en este navegador
            </Button>
          </div>
        </Card>
      </div>
    </>
  );
}
