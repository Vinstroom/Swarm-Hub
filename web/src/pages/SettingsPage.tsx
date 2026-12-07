import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, getHubToken, setHubToken, type EngineHealth, type Settings } from '../lib/api.ts';
import { Badge, Button, ErrorBox, Field, Input } from '../components/ui.tsx';

export function SettingsPage() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/settings') });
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
  return (
    <div className="grid max-w-2xl gap-6">
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Conexión con Donut Browser</h2>
        <p className="mb-4 text-xs text-zinc-500">
          Activa la API local en Donut (Ajustes → API) y copia el token. Donut usa por defecto <code>http://127.0.0.1:10108</code>.
        </p>
        <div className="grid gap-3">
          <Field label="URL de la API" hint={s?.donut_url_from_env ? 'Definida en .env (DONUT_URL)' : undefined}>
            <Input value={url} disabled={s?.donut_url_from_env} onChange={(e) => setUrl(e.target.value)} />
          </Field>
          <Field
            label="Token"
            hint={s?.donut_token_from_env ? 'Definido en .env (DONUT_TOKEN)' : s?.donut_token_set ? 'Configurado. Déjalo vacío para mantenerlo.' : 'Sin configurar'}
          >
            <Input type="password" value={token} disabled={s?.donut_token_from_env} onChange={(e) => setToken(e.target.value)} placeholder="••••••••" />
          </Field>
          <Field label="Límite global de instancias abiertas" hint="Tope duro para todos los lotes y lanzamientos individuales.">
            <Input type="number" min={1} max={500} value={maxInstances} onChange={(e) => setMaxInstances(Number(e.target.value))} />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={() => save.mutate()} disabled={save.isPending}>
              Guardar
            </Button>
            <Button onClick={() => test.mutate()} disabled={test.isPending}>
              Probar conexión
            </Button>
            <Button onClick={() => reconcile.mutate()} disabled={reconcile.isPending}>
              Sincronizar ahora
            </Button>
            {test.data &&
              (test.data.ok ? (
                <Badge tone="green">OK · {test.data.profileCount} perfiles en Donut</Badge>
              ) : (
                <Badge tone="red" title={test.data.message}>
                  {test.data.reason}
                </Badge>
              ))}
          </div>
          {test.data && !test.data.ok && <p className="text-xs text-red-400">{test.data.message}</p>}
          {reconcile.data && <pre className="rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-400">{JSON.stringify(reconcile.data.result)}</pre>}
          <ErrorBox error={save.error ?? test.error ?? reconcile.error} />
        </div>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Token del Hub</h2>
        <p className="mb-4 text-xs text-zinc-500">
          {s?.hub_token_required
            ? 'El Hub exige token (HUB_TOKEN). Introdúcelo para que esta interfaz pueda hablar con la API.'
            : 'El Hub escucha solo en 127.0.0.1 sin token. Define HUB_TOKEN en .env si necesitas acceso desde contenedores u otra interfaz.'}
        </p>
        <div className="flex gap-2">
          <Input type="password" value={hubToken} onChange={(e) => setHubTokenState(e.target.value)} placeholder="HUB_TOKEN" />
          <Button
            onClick={() => {
              setHubToken(hubToken || null);
              window.location.reload();
            }}
          >
            Guardar en este navegador
          </Button>
        </div>
      </section>
    </div>
  );
}
