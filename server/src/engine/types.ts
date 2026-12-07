/**
 * Puerto hacia el motor de navegadores. El resto del Hub no conoce los DTOs de Donut:
 * cambiar de versión de Donut (o de motor) solo toca el adaptador.
 */

export type FingerprintOs = 'windows' | 'macos' | 'linux' | 'android' | 'ios';

export interface EngineProfile {
  engineId: string;
  name: string;
  version: string;
  tags: string[];
  proxyId: string | null;
  vpnId: string | null;
  groupId: string | null;
  startUrls: string[];
  dnsServer: string | null;
  isRunning: boolean;
  processId: number | null;
  fingerprintOs: string | null;
  lastLaunch: number | null;
}

/** Configuración deseada (lo que el Hub empuja). `os` y `fingerprint` solo aplican al crear. */
export interface EngineSpec {
  version?: string | null;
  proxyId?: string | null;
  vpnId?: string | null;
  groupId?: string | null;
  startUrls?: string[];
  dnsServer?: string | null;
  os?: FingerprintOs | null;
  ephemeral?: boolean;
}

export interface CreateEngineProfile extends EngineSpec {
  name: string;
  tags: string[];
  /** Fingerprint serializado (para clonar con la misma identidad). */
  fingerprint?: string | null;
}

export interface UpdateEngineProfile extends Omit<EngineSpec, 'os' | 'ephemeral'> {
  name?: string;
  tags?: string[];
}

export interface LaunchResult {
  engineId: string;
  cdpPort: number;
  attached: boolean;
  headless: boolean;
}

export interface EngineProxy {
  id: string;
  name: string;
  type: string | null;
}

export interface EngineGroup {
  id: string;
  name: string;
}

export interface StorageState {
  cookies: unknown[];
  origins: unknown[];
}

export type EngineHealth =
  | { ok: true; url: string; profileCount: number }
  | { ok: false; url: string; reason: EngineErrorKind; message: string };

export type EngineErrorKind =
  | 'unreachable'
  | 'unauthorized'
  | 'terms_not_accepted'
  | 'payment_required'
  | 'not_found'
  | 'conflict'
  | 'bad_request'
  | 'rate_limited'
  | 'server';

export class EngineError extends Error {
  kind: EngineErrorKind;
  status: number | null;
  code: string | null;
  constructor(kind: EngineErrorKind, message: string, status: number | null = null, code: string | null = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
  }

  /** Errores transitorios que vale la pena reintentar más tarde. */
  get retryable(): boolean {
    return this.kind === 'unreachable' || this.kind === 'rate_limited' || this.kind === 'server';
  }
}

export interface BrowserEngine {
  readonly kind: string;
  health(): Promise<EngineHealth>;

  listProfiles(): Promise<EngineProfile[]>;
  getProfile(engineId: string): Promise<EngineProfile | null>;
  createProfile(input: CreateEngineProfile): Promise<EngineProfile>;
  updateProfile(engineId: string, patch: UpdateEngineProfile): Promise<EngineProfile>;
  deleteProfile(engineId: string): Promise<void>;
  getFingerprint(engineId: string): Promise<string | null>;

  exportStorageState(engineId: string): Promise<StorageState>;
  importStorageState(engineId: string, state: StorageState): Promise<void>;

  launch(engineId: string, opts: { url?: string; headless?: boolean }): Promise<LaunchResult>;
  stop(engineId: string): Promise<void>;
  openUrl(engineId: string, url: string): Promise<void>;

  listProxies(): Promise<EngineProxy[]>;
  listGroups(): Promise<EngineGroup[]>;
}
