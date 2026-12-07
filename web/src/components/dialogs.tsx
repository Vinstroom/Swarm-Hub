import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { Button, Field, Input, Modal } from './ui.tsx';

/**
 * Diálogos de confirmación y de texto con el estilo de la app, en lugar de window.confirm / window.prompt.
 * Uso: `const { confirm, prompt } = useDialogs(); if (await confirm({...})) …`
 */

interface ConfirmOpts {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
}
interface PromptOpts {
  title: string;
  label: string;
  hint?: string;
  defaultValue?: string;
  placeholder?: string;
  confirmLabel?: string;
}

type Pending =
  | { kind: 'confirm'; opts: ConfirmOpts; resolve: (v: boolean) => void }
  | { kind: 'prompt'; opts: PromptOpts; resolve: (v: string | null) => void };

const Ctx = createContext<{
  confirm: (o: ConfirmOpts) => Promise<boolean>;
  prompt: (o: PromptOpts) => Promise<string | null>;
} | null>(null);

export function DialogProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [value, setValue] = useState('');

  const confirm = useCallback(
    (opts: ConfirmOpts) => new Promise<boolean>((resolve) => setPending({ kind: 'confirm', opts, resolve })),
    [],
  );
  const prompt = useCallback(
    (opts: PromptOpts) =>
      new Promise<string | null>((resolve) => {
        setValue(opts.defaultValue ?? '');
        setPending({ kind: 'prompt', opts, resolve });
      }),
    [],
  );

  const close = (result: boolean) => {
    if (!pending) return;
    if (pending.kind === 'confirm') pending.resolve(result);
    else pending.resolve(result && value.trim() ? value.trim() : null);
    setPending(null);
  };

  return (
    <Ctx.Provider value={{ confirm, prompt }}>
      {children}
      {pending && (
        <Modal
          title={pending.opts.title}
          onClose={() => close(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => close(false)}>
                Cancelar
              </Button>
              <Button
                variant={pending.kind === 'confirm' && pending.opts.danger ? 'danger' : 'primary'}
                disabled={pending.kind === 'prompt' && !value.trim()}
                onClick={() => close(true)}
                autoFocus={pending.kind === 'confirm'}
              >
                {pending.opts.confirmLabel ?? (pending.kind === 'confirm' ? 'Confirmar' : 'Aceptar')}
              </Button>
            </>
          }
        >
          {pending.kind === 'confirm' ? (
            pending.opts.message && <div className="text-sm text-fg-muted">{pending.opts.message}</div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (value.trim()) close(true);
              }}
            >
              <Field label={pending.opts.label} hint={pending.opts.hint}>
                <Input autoFocus value={value} placeholder={pending.opts.placeholder} onChange={(e) => setValue(e.target.value)} />
              </Field>
            </form>
          )}
        </Modal>
      )}
    </Ctx.Provider>
  );
}

export function useDialogs() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useDialogs requiere <DialogProvider>');
  return ctx;
}
