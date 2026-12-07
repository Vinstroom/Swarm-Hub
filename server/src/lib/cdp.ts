import { sleep } from './util.ts';

export interface CdpVersion {
  Browser: string;
  'Protocol-Version'?: string;
  webSocketDebuggerUrl: string;
}

/** GET http://127.0.0.1:<port>/json/version. Lanza si no responde. */
export async function probeCdp(port: number, timeoutMs = 1500): Promise<CdpVersion> {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP /json/version respondió ${res.status}`);
  const body = (await res.json()) as CdpVersion;
  if (!body.webSocketDebuggerUrl) throw new Error('CDP sin webSocketDebuggerUrl');
  return body;
}

/** Espera a que el endpoint CDP esté listo (el navegador tarda 1–3 s en abrir el puerto). */
export async function waitForCdp(port: number, timeoutMs: number, signal?: AbortSignal): Promise<CdpVersion> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('cancelado');
    try {
      return await probeCdp(port, 1500);
    } catch (err) {
      lastErr = err;
    }
    await sleep(300, signal);
  }
  throw new Error(`CDP no respondió en ${timeoutMs} ms en el puerto ${port}: ${String(lastErr)}`);
}
