import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Os, type PersonaFormat, type Profile, type Proxy } from '../lib/api.ts';
import { TagInput } from './TagInput.tsx';
import { Button, ErrorBox, Field, Input, Modal, Select, Textarea } from './ui.tsx';

const OS_OPTIONS: { value: Os; label: string }[] = [
  { value: 'windows', label: 'Windows' },
  { value: 'macos', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
  { value: 'android', label: 'Android' },
  { value: 'ios', label: 'iOS' },
];

export function useProxies() {
  return useQuery({
    queryKey: ['proxies'],
    queryFn: () => api.get<Proxy[]>('/engine/proxies'),
    retry: false,
    staleTime: 60_000,
  });
}

export function ProfileEditor({
  profile,
  onClose,
  onOpenLogs,
}: {
  profile: Profile | null;
  onClose: () => void;
  onOpenLogs?: (p: Profile) => void;
}) {
  const qc = useQueryClient();
  const editing = profile !== null;
  const osLocked = editing && !!profile.donut_id;
  const { data: proxies = [], error: proxiesError } = useProxies();

  const [name, setName] = useState(profile?.name ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [tags, setTags] = useState<string[]>(profile?.tags ?? []);
  const [os, setOs] = useState<Os>(profile?.engine.os ?? 'windows');
  const [proxyId, setProxyId] = useState<string>(profile?.engine.proxy_id ?? '');
  const [startUrls, setStartUrls] = useState((profile?.engine.start_urls ?? []).join('\n'));
  const [format, setFormat] = useState<PersonaFormat>(profile?.persona_format ?? 'text');
  const [persona, setPersona] = useState(profile?.persona_config ?? '');

  const personaError = useMemo(() => {
    if (format !== 'json' || !persona.trim()) return null;
    try {
      JSON.parse(persona);
      return null;
    } catch (e) {
      return `JSON inválido: ${(e as Error).message}`;
    }
  }, [format, persona]);

  const save = useMutation({
    mutationFn: () => {
      const engine = {
        ...(osLocked ? {} : { os }),
        proxy_id: proxyId || null,
        start_urls: startUrls.split('\n').map((s) => s.trim()).filter(Boolean),
      };
      const body = {
        name: name.trim(),
        description: description.trim() || null,
        tags,
        persona_format: format,
        persona_config: persona,
        engine,
      };
      return editing
        ? api.patch<Profile>(`/profiles/${profile.id}`, { ...body, row_version: profile.row_version })
        : api.post<Profile>('/profiles', body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['profiles'] });
      void qc.invalidateQueries({ queryKey: ['tags'] });
      onClose();
    },
  });

  return (
    <Modal
      wide
      title={editing ? `Editar ${profile.name}` : 'Nuevo perfil'}
      onClose={onClose}
      footer={
        <>
          {editing && onOpenLogs && (
            <Button
              variant="ghost"
              className="mr-auto"
              onClick={() => {
                onClose();
                onOpenLogs(profile);
              }}
            >
              Mensajes de la IA ({profile.log_count ?? 0})
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" disabled={!name.trim() || !!personaError || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? 'Guardando…' : editing ? 'Guardar' : 'Crear perfil'}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Nombre">
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="es-buyer-01" />
          </Field>
          <Field label="Descripción">
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Opcional" />
          </Field>
        </div>

        <Field label="Tags" hint="Sin espacios. Usa namespace:valor para agrupar (geo:es, env:staging).">
          <TagInput value={tags} onChange={setTags} />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Sistema operativo" hint={osLocked ? 'Fijo tras crear el perfil (clónalo para cambiarlo).' : 'Wayfern genera una identidad coherente con este SO.'}>
            <Select value={os} disabled={osLocked} onChange={(e) => setOs(e.target.value as Os)}>
              {OS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Proxy" hint="Los proxies se gestionan en Donut." error={proxiesError ? 'No se pudo leer la lista de proxies de Donut' : null}>
            <Select value={proxyId} onChange={(e) => setProxyId(e.target.value)}>
              <option value="">Sin proxy (conexión directa)</option>
              {proxies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.type ? ` · ${p.type}` : ''}
                </option>
              ))}
              {proxyId && !proxies.some((p) => p.id === proxyId) && <option value={proxyId}>{proxyId}</option>}
            </Select>
          </Field>
        </div>

        <Field label="URLs de inicio" hint="Una por línea. Se abren al lanzar el perfil si el lote no indica otra.">
          <Textarea rows={2} value={startUrls} onChange={(e) => setStartUrls(e.target.value)} className="font-mono text-xs" placeholder="https://…" />
        </Field>

        <div className="grid gap-1.5">
          <div className="flex items-end justify-between gap-3">
            <label htmlFor="persona" className="text-sm font-medium text-fg">
              Personalidad para la IA
            </label>
            <Select value={format} onChange={(e) => setFormat(e.target.value as PersonaFormat)} className="w-32" aria-label="Formato">
              <option value="text">Texto</option>
              <option value="markdown">Markdown</option>
              <option value="json">JSON</option>
              <option value="yaml">YAML</option>
            </Select>
          </div>
          <Textarea
            id="persona"
            rows={12}
            value={persona}
            onChange={(e) => setPersona(e.target.value)}
            spellCheck={false}
            className="font-mono text-[13px] leading-relaxed"
            placeholder={'Bot - Lucía, 34 años, de Madrid.\nCompradora frecuente, curiosa, escribe frases cortas.'}
          />
          {personaError ? (
            <span className="text-xs text-danger">{personaError}</span>
          ) : (
            <span className="text-xs text-fg-subtle">
              Es el system prompt del perfil: se envía tal cual a la IA. Si quieres el prefijo «Bot - », inclúyelo aquí. Solo se guarda en el Hub, Donut no lo ve.
            </span>
          )}
        </div>

        <ErrorBox error={save.error} />
      </div>
    </Modal>
  );
}
