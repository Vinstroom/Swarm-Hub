import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type Profile } from '../lib/api.ts';
import { useProxies } from './ProfileEditor.tsx';
import { Button, Checkbox, ErrorBox, Field, Input, Modal, Select } from './ui.tsx';

export function CloneDialog({ profile, onClose }: { profile: Profile; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: proxies = [] } = useProxies();
  const [name, setName] = useState(`${profile.name}-copy`);
  const [copyPersona, setCopyPersona] = useState(true);
  const [copyTags, setCopyTags] = useState(true);
  const [copyStorage, setCopyStorage] = useState(false);
  const [fingerprint, setFingerprint] = useState<'new' | 'same'>('new');
  const [proxy, setProxy] = useState<string>('none');
  const [warnings, setWarnings] = useState<string[] | null>(null);

  const clone = useMutation({
    mutationFn: () =>
      api.post<{ profile: Profile; warnings: string[] }>(`/profiles/${profile.id}/clone`, {
        name: name.trim(),
        copy_persona: copyPersona,
        copy_tags: copyTags,
        copy_storage: copyStorage,
        fingerprint,
        proxy: proxy === 'none' || proxy === 'same' ? proxy : { proxy_id: proxy },
      }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ['profiles'] });
      if (res.warnings.length) setWarnings(res.warnings);
      else onClose();
    },
  });

  if (warnings) {
    return (
      <Modal title="Clon creado" onClose={onClose} footer={<Button onClick={onClose}>Entendido</Button>}>
        <ul className="list-disc space-y-1 pl-5 text-sm text-amber-300">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      </Modal>
    );
  }

  return (
    <Modal
      title={`Clonar · ${profile.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" disabled={!name.trim() || clone.isPending} onClick={() => clone.mutate()}>
            {clone.isPending ? 'Clonando…' : 'Clonar'}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Nombre del clon">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid gap-2">
          <Checkbox label="Copiar persona/configuración" checked={copyPersona} onChange={setCopyPersona} />
          <Checkbox label="Copiar tags" checked={copyTags} onChange={setCopyTags} />
          <Checkbox
            label="Copiar cookies y almacenamiento"
            hint="Requiere que el origen esté cerrado. Duplica sesiones iniciadas."
            checked={copyStorage}
            onChange={setCopyStorage}
          />
        </div>
        <Field
          label="Fingerprint"
          hint={fingerprint === 'same' ? '⚠ Mismo dispositivo: los dos perfiles serán vinculables entre sí.' : 'Wayfern genera una identidad nueva con el mismo SO.'}
        >
          <Select value={fingerprint} onChange={(e) => setFingerprint(e.target.value as 'new' | 'same')}>
            <option value="new">Nuevo (recomendado)</option>
            <option value="same">Mismo que el origen</option>
          </Select>
        </Field>
        <Field label="Proxy" hint={proxy === 'same' ? '⚠ Misma IP de salida que el origen.' : undefined}>
          <Select value={proxy} onChange={(e) => setProxy(e.target.value)}>
            <option value="none">Sin proxy</option>
            <option value="same">Mismo que el origen</option>
            {proxies.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <ErrorBox error={clone.error} />
      </div>
    </Modal>
  );
}
