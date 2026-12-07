/**
 * Simulador de la API REST local de Donut Browser (formas verificadas contra v0.37.1) para desarrollar
 * Swarm Hub sin Donut instalado. NO falsifica fingerprints: con Chrome real solo aísla user-data-dir.
 *
 *   pnpm mock:donut          → http://127.0.0.1:10109, token "dev-token"
 *   CHROME_PATH=...          → navegador a usar (por defecto busca Chrome/Edge)
 *   MOCK_FAKE_BROWSER=1      → navegador CDP falso (sin ventanas)
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { startFakeBrowser, type FakeBrowser } from './fake-cdp.ts';

interface MockProfile {
  id: string;
  name: string;
  browser: 'wayfern';
  version: string;
  proxy_id: string | null;
  vpn_id: string | null;
  group_id: string | null;
  tags: string[];
  start_urls: string[];
  dns_server: string | null;
  fingerprint_os: string | null;
  fingerprint: string;
  ephemeral: boolean;
  last_launch: number | null;
  storage: { cookies: unknown[]; origins: unknown[] };
}

interface Running {
  port: number;
  headless: boolean;
  pid: number | null;
  child?: ChildProcess;
  fake?: FakeBrowser;
}

export interface MockDonutOptions {
  port?: number;
  token?: string;
  dataDir?: string;
  browser?: 'fake' | 'chrome';
  chromePath?: string | null;
  quiet?: boolean;
}

const PROXIES = [
  { id: 'mock-proxy-es', name: 'ES residencial (mock)', proxy_settings: { proxy_type: 'socks5', host: '127.0.0.1', port: 1080 }, rotation_url: null },
  { id: 'mock-proxy-us', name: 'US datacenter (mock)', proxy_settings: { proxy_type: 'http', host: '127.0.0.1', port: 8080 }, rotation_url: null },
];
const GROUPS = [{ id: 'mock-group-qa', name: 'QA', profile_count: 0 }];

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export async function startMockDonut(opts: MockDonutOptions = {}) {
  const token = opts.token ?? 'dev-token';
  const dataDir = opts.dataDir ?? path.join(os.tmpdir(), 'swarm-hub-mock-donut');
  const chromePath = opts.browser === 'fake' ? null : (opts.chromePath ?? findChrome());
  const mode: 'fake' | 'chrome' = chromePath ? 'chrome' : 'fake';
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'state.json');

  const profiles = new Map<string, MockProfile>(
    fs.existsSync(stateFile) ? Object.entries(JSON.parse(fs.readFileSync(stateFile, 'utf8'))) : [],
  );
  const running = new Map<string, Running>();
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(profiles), null, 2));

  const api = (p: MockProfile) => ({
    id: p.id,
    name: p.name,
    browser: p.browser,
    version: p.version,
    proxy_id: p.proxy_id,
    launch_hook: null,
    process_id: running.get(p.id)?.pid ?? null,
    last_launch: p.last_launch,
    release_type: 'stable',
    group_id: p.group_id,
    tags: p.tags,
    is_running: running.has(p.id),
    proxy_bypass_rules: [],
    vpn_id: p.vpn_id,
    dns_server: p.dns_server,
    status_id: null,
    start_urls: p.start_urls,
    extension_group_id: null,
    ephemeral: p.ephemeral,
    temporary: false,
    clear_on_close: false,
    sync_mode: 'Disabled',
    cloud_sync_enabled: false,
    host_os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    is_cross_os: false,
    fingerprint_os: p.fingerprint_os,
  });

  const app = Fastify({ logger: false });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : undefined);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.addHook('onRequest', async (req, reply) => {
    if (req.headers.authorization !== `Bearer ${token}`) return reply.code(401).send();
  });

  const getProfile = (req: FastifyRequest, reply: FastifyReply): MockProfile | null => {
    const p = profiles.get((req.params as { id: string }).id);
    if (!p) {
      void reply.code(404).send();
      return null;
    }
    return p;
  };

  async function stopBrowser(id: string) {
    const r = running.get(id);
    if (!r) return;
    running.delete(id);
    if (r.fake) await r.fake.close();
    if (r.child?.pid) {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(r.child.pid), '/T', '/F'], { stdio: 'ignore' });
      else r.child.kill('SIGTERM');
    }
  }

  app.get('/v1/profiles', async () => ({ profiles: [...profiles.values()].map(api), total: profiles.size }));

  app.post('/v1/profiles', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, any>;
    if (b.browser !== 'wayfern') return reply.code(400).type('text/plain').send('Only "wayfern" is supported');
    if (!b.name || typeof b.name !== 'string') return reply.code(400).type('text/plain').send('name is required');
    if ((b.start_urls ?? []).length > 20) return reply.code(400).type('text/plain').send('start_urls max 20');
    if (b.proxy_id && b.vpn_id) return reply.code(400).type('text/plain').send('proxy_id and vpn_id are mutually exclusive');
    const os = b.wayfern_config?.os ?? 'windows';
    const p: MockProfile = {
      id: randomUUID(),
      name: b.name,
      browser: 'wayfern',
      version: b.version && b.version !== 'latest' ? b.version : '158.0.7390.54',
      proxy_id: b.proxy_id ?? null,
      vpn_id: b.vpn_id ?? null,
      group_id: b.group_id ?? null,
      tags: b.tags ?? [],
      start_urls: b.start_urls ?? [],
      dns_server: b.dns_server ?? null,
      fingerprint_os: os,
      fingerprint:
        typeof b.wayfern_config?.fingerprint === 'string'
          ? b.wayfern_config.fingerprint
          : JSON.stringify({ os, seed: randomUUID(), screen: [1920, 1080] }),
      ephemeral: !!b.ephemeral,
      last_launch: null,
      storage: { cookies: [], origins: [] },
    };
    profiles.set(p.id, p);
    save();
    return { profile: api(p) };
  });

  app.get('/v1/profiles/:id', async (req, reply) => {
    const p = getProfile(req, reply);
    return p ? { profile: api(p) } : reply;
  });

  app.put('/v1/profiles/:id', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    const b = (req.body ?? {}) as Record<string, any>;
    const opt = (v: unknown) => (v === '' ? null : v);
    if (b.name != null) p.name = b.name;
    if (b.tags != null) p.tags = b.tags;
    if (b.version != null) p.version = b.version;
    if (b.proxy_id != null) p.proxy_id = opt(b.proxy_id) as string | null;
    if (b.vpn_id != null) p.vpn_id = opt(b.vpn_id) as string | null;
    if (b.group_id != null) p.group_id = opt(b.group_id) as string | null;
    if (b.start_urls != null) p.start_urls = b.start_urls;
    if (b.dns_server != null) p.dns_server = opt(b.dns_server) as string | null;
    save();
    return { profile: api(p) };
  });

  app.delete('/v1/profiles/:id', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    await stopBrowser(p.id);
    profiles.delete(p.id);
    save();
    return reply.code(204).send();
  });

  app.get('/v1/profiles/:id/fingerprint', async (req, reply) => {
    const p = getProfile(req, reply);
    return p ? { fingerprint: p.fingerprint } : reply;
  });

  app.get('/v1/profiles/:id/storage-state', async (req, reply) => {
    const p = getProfile(req, reply);
    return p ? p.storage : reply;
  });
  app.post('/v1/profiles/:id/storage-state', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    const b = req.body as MockProfile['storage'];
    p.storage = { cookies: b?.cookies ?? [], origins: b?.origins ?? [] };
    save();
    return { cookies_imported: p.storage.cookies.length, origins_imported: p.storage.origins.length };
  });

  app.post('/v1/profiles/:id/run', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    const b = (req.body ?? {}) as { url?: string; headless?: boolean };
    const existing = running.get(p.id);
    if (existing) return { profile_id: p.id, remote_debugging_port: existing.port, headless: existing.headless, attached: true };

    const headless = !!b.headless;
    const url = b.url ?? p.start_urls[0];
    let entry: Running;
    if (mode === 'fake') {
      const fake = await startFakeBrowser({ url });
      entry = { port: fake.port, headless, pid: null, fake };
    } else {
      const port = await freePort();
      const userDataDir = path.join(dataDir, 'profiles', p.id);
      fs.mkdirSync(userDataDir, { recursive: true });
      const args = [
        `--user-data-dir=${userDataDir}`,
        `--remote-debugging-port=${port}`,
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate',
        ...(headless ? ['--headless=new'] : []),
        ...(url ? [url] : []),
      ];
      const child = spawn(chromePath!, args, { stdio: 'ignore', detached: false });
      child.on('exit', () => {
        if (running.get(p.id)?.child === child) running.delete(p.id);
      });
      entry = { port, headless, pid: child.pid ?? null, child };
    }
    running.set(p.id, entry);
    p.last_launch = Math.floor(Date.now() / 1000);
    save();
    return { profile_id: p.id, remote_debugging_port: entry.port, headless, attached: false };
  });

  app.post('/v1/profiles/:id/kill', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    await stopBrowser(p.id);
    return reply.code(204).send();
  });

  app.post('/v1/profiles/:id/open-url', async (req, reply) => {
    const p = getProfile(req, reply);
    if (!p) return reply;
    const { url } = (req.body ?? {}) as { url?: string };
    if (!url || !/^(https?:\/\/|about:blank)/.test(url)) return reply.code(400).type('text/plain').send('invalid url');
    const r = running.get(p.id);
    if (!r) return reply.code(409).type('text/plain').send('profile is not running');
    if (r.fake) r.fake.urls.push(url);
    else await fetch(`http://127.0.0.1:${r.port}/json/new?${url}`, { method: 'PUT' }).catch(() => {});
    return reply.code(200).send();
  });

  app.get('/v1/tags', async () => [...new Set([...profiles.values()].flatMap((p) => p.tags))].sort());
  app.get('/v1/proxies', async () => PROXIES);
  app.get('/v1/groups', async () => GROUPS);

  const address = await app.listen({ host: '127.0.0.1', port: opts.port ?? 10109 });
  if (!opts.quiet) {
    console.log(`Mock Donut en ${address} (token "${token}", navegador: ${mode === 'chrome' ? chromePath : 'CDP falso'})`);
    console.log(`  estado: ${stateFile}`);
  }

  return {
    url: address,
    token,
    mode,
    profiles,
    running,
    /** Simula una edición hecha desde la UI de Donut. */
    editProfile(id: string, patch: Partial<MockProfile>) {
      const p = profiles.get(id);
      if (p) Object.assign(p, patch);
      save();
    },
    async crashBrowser(id: string) {
      await stopBrowser(id);
    },
    async close() {
      for (const id of [...running.keys()]) await stopBrowser(id);
      await app.close();
    },
  };
}

export type MockDonut = Awaited<ReturnType<typeof startMockDonut>>;

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const mock = await startMockDonut({
    port: Number(process.env.MOCK_DONUT_PORT ?? 10109),
    token: process.env.MOCK_DONUT_TOKEN ?? 'dev-token',
    dataDir: path.resolve(import.meta.dirname, '..', '..', 'data', 'mock-donut'),
    browser: process.env.MOCK_FAKE_BROWSER === '1' ? 'fake' : undefined,
  });
  const stop = async () => {
    await mock.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
