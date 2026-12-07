import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Check, Copy, Ellipsis, LoaderCircle, RotateCcw, TriangleAlert, X, type LucideIcon } from 'lucide-react';

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Botones
// ---------------------------------------------------------------------------

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

export function Button({
  variant = 'secondary',
  size = 'md',
  icon: Icon,
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md'; icon?: LucideIcon }) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-colors',
        'disabled:cursor-not-allowed disabled:opacity-40',
        focusRing,
        size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3.5 text-sm',
        variant === 'primary' && 'bg-accent text-accent-fg hover:bg-accent-hover',
        variant === 'secondary' && 'border border-line-strong bg-raised text-fg hover:bg-hover',
        variant === 'ghost' && 'text-fg-muted hover:bg-raised hover:text-fg',
        variant === 'danger' && 'border border-danger/30 bg-danger-soft text-danger hover:bg-danger/20',
        className,
      )}
    >
      {Icon && <Icon className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden />}
      {children}
    </button>
  );
}

export function IconButton({
  icon: Icon,
  label,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: LucideIcon; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...props}
      className={cx(
        'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-raised hover:text-fg disabled:opacity-40',
        focusRing,
        className,
      )}
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Formularios
// ---------------------------------------------------------------------------

const inputBase =
  'rounded-md border border-line-strong bg-raised px-3 text-sm text-fg placeholder:text-fg-subtle focus:border-accent focus:outline-none disabled:opacity-50';

/** Ancho completo salvo que el llamador indique uno propio (w-…). */
const width = (className?: string) => (className && /(^|\s)w-/.test(className) ? null : 'w-full');

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputBase, width(props.className), 'h-9', props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx(inputBase, width(props.className), 'py-2', props.className)} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx(inputBase, width(props.className), 'h-9', props.className)} />;
}

export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('flex flex-col gap-1.5', className)}>
      <span className="text-sm font-medium text-fg">{label}</span>
      {children}
      {error ? <span className="text-xs text-danger">{error}</span> : hint ? <span className="text-xs text-fg-subtle">{hint}</span> : null}
    </label>
  );
}

export function Checkbox({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm text-fg">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-4 w-4 accent-accent" />
      <span>
        {label}
        {hint && <span className="mt-0.5 block text-xs text-fg-subtle">{hint}</span>}
      </span>
    </label>
  );
}

/** Control segmentado (2–4 opciones). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <div className="inline-flex rounded-md border border-line bg-canvas p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            'rounded px-2.5 py-1 text-xs font-medium transition-colors',
            value === o.value ? 'bg-raised text-fg' : 'text-fg-subtle hover:text-fg',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' | 'live';

const TONE_TEXT: Record<Tone, string> = {
  neutral: 'text-fg-muted',
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
  accent: 'text-accent',
  live: 'text-live',
};
const TONE_DOT: Record<Tone, string> = {
  neutral: 'bg-fg-subtle',
  ok: 'bg-ok',
  warn: 'bg-warn',
  danger: 'bg-danger',
  accent: 'bg-accent',
  live: 'bg-live',
};

export function StatusDot({ tone = 'neutral', pulse }: { tone?: Tone; pulse?: boolean }) {
  return <span className={cx('inline-block h-2 w-2 shrink-0 rounded-full', TONE_DOT[tone], pulse && 'animate-live')} aria-hidden />;
}

/** Estado como punto + texto. Preferir esto a pastillas de color. */
export function Status({ tone = 'neutral', pulse, children, title }: { tone?: Tone; pulse?: boolean; children: ReactNode; title?: string }) {
  return (
    <span className={cx('inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', TONE_TEXT[tone])} title={title}>
      <StatusDot tone={tone} pulse={pulse} />
      {children}
    </span>
  );
}

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={cx(
        'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap',
        tone === 'neutral' && 'bg-raised text-fg-muted',
        tone === 'ok' && 'bg-ok-soft text-ok',
        tone === 'warn' && 'bg-warn-soft text-warn',
        tone === 'danger' && 'bg-danger-soft text-danger',
        tone === 'accent' && 'bg-accent-soft text-accent',
        tone === 'live' && 'bg-danger-soft text-live',
      )}
    >
      {children}
    </span>
  );
}

export function TagChip({
  name,
  color,
  onClick,
  onRemove,
}: {
  name: string;
  color?: string | null;
  onClick?: (e: React.MouseEvent) => void;
  onRemove?: () => void;
}) {
  return (
    <span
      onClick={onClick}
      className={cx(
        'inline-flex items-center gap-1.5 rounded border border-line bg-raised px-1.5 py-0.5 text-xs text-fg-muted',
        onClick && 'cursor-pointer hover:border-line-strong hover:text-fg',
      )}
    >
      {color && <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />}
      {name}
      {onRemove && (
        <button
          type="button"
          aria-label={`Quitar ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="-mr-0.5 text-fg-subtle hover:text-fg"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </span>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Estructura
// ---------------------------------------------------------------------------

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-fg">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm text-fg-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Card({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cx('rounded-lg border border-line bg-surface', className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            {title && <h2 className="text-base font-semibold text-fg">{title}</h2>}
            {description && <p className="mt-1 text-sm text-fg-muted">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function Empty({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon?: LucideIcon;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center rounded-lg border border-dashed border-line px-6 py-14 text-center">
      {Icon && (
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-raised text-fg-muted">
          <Icon className="h-5 w-5" aria-hidden />
        </div>
      )}
      {title && <p className="text-base font-medium text-fg">{title}</p>}
      {children && <div className="mt-1 max-w-md text-sm text-fg-muted">{children}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Se guarda en el primer render, antes de que un campo con autoFocus se lleve el foco.
  const previousFocus = useRef(typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null);

  // Foco: entra al abrir, queda atrapado dentro (Tab / Mayús+Tab) y vuelve a donde estaba al cerrar.
  useEffect(() => {
    const previous = previousFocus.current;
    const box = ref.current!;
    if (!box.contains(document.activeElement)) {
      const auto = box.querySelector<HTMLElement>('[autofocus], [data-autofocus]');
      const first = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].find((el) => el.getAttribute('aria-label') !== 'Cerrar');
      (auto ?? first ?? box).focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 pt-[8vh]" onMouseDown={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        className={cx('w-full rounded-xl border border-line bg-surface shadow-2xl shadow-black/50 focus:outline-none', wide ? 'max-w-3xl' : 'max-w-md')}
      >
        <div className="flex items-center justify-between gap-4 px-5 pt-4 pb-2">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            {title}
          </h2>
          <IconButton icon={X} label="Cerrar" onClick={onClose} className="-mr-2" />
        </div>
        <div className="px-5 pt-2 pb-5">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export interface MenuItem {
  label: string;
  icon?: LucideIcon;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/** Menú de acciones secundarias ("⋯"). Teclado: flechas, Inicio/Fin, Escape devuelve el foco al botón. */
export function Menu({ items, label = 'Más acciones' }: { items: MenuItem[]; label?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const enabled = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    enabled()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;
    const list = enabled();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => {
      e.preventDefault();
      list[(n + list.length) % list.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(i + 1);
    else if (e.key === 'ArrowUp') go(i - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(list.length - 1);
    else if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') close(false);
  };

  return (
    <div ref={ref} className="relative" onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={cx(
          'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-raised hover:text-fg',
          focusRing,
        )}
      >
        <Ellipsis className="h-4 w-4" aria-hidden />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="absolute right-0 z-30 mt-1 min-w-44 rounded-md border border-line bg-raised p-1 shadow-xl shadow-black/40"
        >
          {items.map((it) => (
            <button
              key={it.label}
              role="menuitem"
              type="button"
              tabIndex={-1}
              disabled={it.disabled}
              onClick={() => {
                close(false);
                it.onSelect();
              }}
              className={cx(
                'flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-sm whitespace-nowrap focus:outline-none disabled:opacity-40',
                it.danger ? 'text-danger hover:bg-danger-soft focus:bg-danger-soft' : 'text-fg hover:bg-hover focus:bg-hover',
              )}
            >
              {it.icon && <it.icon className="h-4 w-4 opacity-80" aria-hidden />}
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Carga y error
// ---------------------------------------------------------------------------

export function Spinner({ className = 'h-4 w-4' }: { className?: string }) {
  return <LoaderCircle className={cx('animate-spin text-fg-subtle', className)} aria-hidden />;
}

/** Marcador de carga: filas grises con la forma del contenido. */
export function LoadingRows({ rows = 3, label = 'Cargando…' }: { rows?: number; label?: string }) {
  return (
    <div role="status" aria-live="polite" className="overflow-hidden rounded-lg border border-line bg-surface">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 border-b border-line px-5 py-4 last:border-b-0" aria-hidden>
          <div className="h-10 w-10 shrink-0 animate-pulse rounded-md bg-raised" />
          <div className="grid flex-1 gap-2">
            <div className="h-3.5 w-1/3 animate-pulse rounded bg-raised" />
            <div className="h-3 w-1/2 animate-pulse rounded bg-raised/70" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function LoadingPage({ label = 'Cargando…' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 py-20 text-sm text-fg-muted">
      <Spinner />
      {label}
    </div>
  );
}

/** Error al cargar datos, con opción de reintentar. */
export function ErrorState({ error, onRetry, title = 'No se pudo cargar' }: { error: unknown; onRetry?: () => void; title?: string }) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const offline = /fetch|network|Failed to fetch/i.test(message);
  return (
    <div role="alert" className="flex flex-col items-center rounded-lg border border-danger/30 bg-danger-soft/40 px-6 py-12 text-center">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-danger-soft text-danger">
        <TriangleAlert className="h-5 w-5" aria-hidden />
      </div>
      <p className="text-base font-medium text-fg">{title}</p>
      <p className="mt-1 max-w-md text-sm text-fg-muted">
        {offline ? 'El servidor del Hub no responde. Comprueba que sigue en marcha.' : message || 'Error desconocido.'}
      </p>
      {onRetry && (
        <Button className="mt-5" icon={RotateCcw} onClick={onRetry}>
          Reintentar
        </Button>
      )}
    </div>
  );
}

/** Título de la pestaña del navegador. */
export function useTitle(title: string | null | undefined) {
  useEffect(() => {
    if (title) document.title = `${title} · Swarm Hub`;
  }, [title]);
}

export function CopyButton({ text, label = 'Copiar' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="ghost"
      icon={done ? Check : Copy}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? 'Copiado' : label}
    </Button>
  );
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function timeAgo(iso: string | null): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'hace un momento';
  if (s < 3600) return `hace ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  if (s < 7 * 86400) return `hace ${Math.round(s / 86400)} d`;
  return new Date(iso).toLocaleDateString();
}
