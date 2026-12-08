import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Hub } from '../app.ts';
import { parseFilter, resolveFilter } from '../filter/filter.ts';
import { gatewayUrls } from '../gateway/cdp.ts';
import { HubError, notFound } from '../lib/util.ts';
import { BroadcastListQuery, ChannelCreateInput, ChannelUpdateInput, LogListQuery, UsageQuery } from '../services/channels.ts';
import { BatchCreateInput, LaunchInput } from '../services/launcher.ts';
import {
  ProfileBulkInput,
  ProfileCloneInput,
  ProfileCreateInput,
  ProfileUpdateInput,
} from '../services/profiles.ts';
import type { SessionRow } from '../services/sessions.ts';
import { TagCreateInput, TagUpdateInput } from '../services/tags.ts';

const IdParams = z.object({ id: z.string() });
const TagIdParams = z.object({ id: z.coerce.number().int() });
const ListQuery = z.object({
  filter: z.string().optional(),
  q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export function registerRoutes(app: FastifyInstance, hub: Hub) {
  const { profiles, tags, sessions, launcher, settings, reconciler, engine, monitor, events, swarm, channels, db } = hub;
  const tokenRequired = hub.cfg.hubToken !== null;

  const sessionDto = (s: SessionRow & { profile_name?: string; tags?: string[] }, req: FastifyRequest) => ({
    session_id: s.id,
    profile_id: s.profile_id,
    profile_name: s.profile_name,
    tags: s.tags,
    batch_id: s.batch_id,
    status: s.status,
    browser: s.browser_version,
    headless: !!s.headless,
    attached: !!s.attached,
    started_at: s.started_at,
    last_seen_at: s.last_seen_at,
    ended_at: s.ended_at,
    end_reason: s.end_reason,
    cdp: {
      ...gatewayUrls(req, s.id, tokenRequired),
      direct: { port: s.cdp_port, ws_url: `ws://127.0.0.1:${s.cdp_port}${s.ws_path}` },
    },
    gateway_connections: sessions.connectionCount(s.id),
  });

  // ----- estado ---------------------------------------------------------------
  app.get('/api/v1/health', async () => ({
    hub: 'ok',
    engine: reconciler.lastHealth ?? (await reconciler.health()),
    last_reconcile_at: reconciler.lastRunAt,
    system: monitor.snapshot(),
    active_sessions: sessions.activeCount(),
    max_instances: settings.maxInstances,
  }));

  app.get('/api/v1/engine/health', async () => reconciler.health());
  app.post('/api/v1/engine/reconcile', async () => ({ result: await reconciler.runOnce() }));
  app.get('/api/v1/engine/proxies', async () => engine.listProxies());
  app.get('/api/v1/engine/groups', async () => engine.listGroups());

  app.get('/api/v1/settings', async () => settings.toJSON());
  app.put('/api/v1/settings', async (req) => {
    const body = z
      .strictObject({
        donut_url: z.string().url().optional(),
        donut_token: z.string().nullable().optional(),
        max_instances: z.int().min(1).max(500).optional(),
      })
      .parse(req.body);
    settings.update(body);
    void reconciler.runOnce();
    return settings.toJSON();
  });

  // ----- filtros --------------------------------------------------------------
  app.get('/api/v1/filter/parse', async (req) => {
    const { q } = z.object({ q: z.string().default('') }).parse(req.query);
    return { ast: parseFilter(q) };
  });

  app.get('/api/v1/filters', async () => db.prepare('SELECT * FROM saved_filters ORDER BY name').all());
  app.post('/api/v1/filters', async (req, reply) => {
    const body = z.strictObject({ name: z.string().trim().min(1).max(80), query: z.string() }).parse(req.body);
    parseFilter(body.query);
    const id = randomUUID();
    try {
      db.prepare('INSERT INTO saved_filters(id, name, query) VALUES (?, ?, ?)').run(id, body.name, body.query);
    } catch {
      throw new HubError(409, 'filter_exists', `Ya existe un filtro llamado "${body.name}"`);
    }
    return reply.code(201).send(db.prepare('SELECT * FROM saved_filters WHERE id = ?').get(id));
  });
  app.delete('/api/v1/filters/:id', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    db.prepare('DELETE FROM saved_filters WHERE id = ?').run(id);
    return reply.code(204).send();
  });

  // ----- perfiles -------------------------------------------------------------
  app.get('/api/v1/profiles', async (req) => {
    const q = ListQuery.parse(req.query);
    return profiles.list({ filter: q.q ?? q.filter, limit: q.limit, offset: q.offset });
  });
  app.post('/api/v1/profiles/query', async (req) => {
    const body = z
      .object({ filter: z.unknown(), limit: z.number().int().optional(), offset: z.number().int().optional() })
      .parse(req.body);
    return profiles.list(body);
  });
  app.post('/api/v1/profiles', async (req, reply) => {
    const profile = await profiles.create(ProfileCreateInput.parse(req.body));
    return reply.code(201).send(profile);
  });
  app.post('/api/v1/profiles/bulk', async (req) => profiles.bulk(ProfileBulkInput.parse(req.body)));
  app.get('/api/v1/profiles/:id', async (req) => profiles.get(IdParams.parse(req.params).id));
  app.patch('/api/v1/profiles/:id', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = ProfileUpdateInput.parse(req.body);
    const ifMatch = req.headers['if-match'];
    if (ifMatch && body.row_version === undefined) body.row_version = Number(String(ifMatch).replace(/"/g, ''));
    return profiles.update(id, body);
  });
  app.delete('/api/v1/profiles/:id', async (req, reply) => {
    await profiles.remove(IdParams.parse(req.params).id);
    return reply.code(204).send();
  });
  app.post('/api/v1/profiles/:id/clone', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    return reply.code(201).send(await profiles.clone(id, ProfileCloneInput.parse(req.body)));
  });
  app.post('/api/v1/profiles/:id/launch', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const s = await launcher.launchOne(id, LaunchInput.parse(req.body ?? {}));
    const full = sessions.get(s.id);
    return reply.code(201).send(sessionDto(full, req));
  });
  app.post('/api/v1/profiles/:id/stop', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    profiles.get(id);
    await sessions.stopProfile(id);
    return reply.code(204).send();
  });
  app.get('/api/v1/profiles/:id/session', async (req) => {
    const { id } = IdParams.parse(req.params);
    const s = sessions.activeFor(id);
    if (!s) throw new HubError(404, 'no_session', 'El perfil no está abierto');
    return sessionDto(sessions.get(s.id), req);
  });
  app.get('/api/v1/profiles/:id/logs', async (req) => {
    const { id } = IdParams.parse(req.params);
    profiles.get(id);
    return channels.listProfileLogs(id, LogListQuery.parse(req.query));
  });
  app.get('/api/v1/profiles/:id/usage', async (req) => {
    const { id } = IdParams.parse(req.params);
    profiles.get(id);
    return channels.profileUsage(id, UsageQuery.parse(req.query));
  });
  app.delete('/api/v1/profiles/:id/logs', async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    profiles.get(id);
    swarm.clearLogs(id);
    return reply.code(204).send();
  });

  app.get('/api/v1/swarm/status', async () => swarm.status());

  // ----- canales --------------------------------------------------------------
  const channelDto = async (id: string) => {
    const c = channels.row(id);
    return { ...channels.dto(c), listen: await swarm.channelLive(c) };
  };
  app.get('/api/v1/channels', async () => Promise.all(channels.rows().map((c) => channelDto(c.id))));
  app.post('/api/v1/channels', async (req, reply) => {
    const c = channels.create(ChannelCreateInput.parse(req.body));
    return reply.code(201).send(await channelDto(c.id));
  });
  app.get('/api/v1/channels/:id', async (req) => channelDto(IdParams.parse(req.params).id));
  app.patch('/api/v1/channels/:id', async (req) => {
    const { id } = IdParams.parse(req.params);
    const before = channels.row(id);
    const after = channels.update(id, ChannelUpdateInput.parse(req.body));
    // Si está escuchando, Agents debe enterarse ya del nuevo contexto, ritmo o nombre.
    if (
      after.listen_state === 'listening' &&
      (after.context !== before.context || after.frequency !== before.frequency || after.name !== before.name)
    ) {
      await swarm.refreshAgents().catch(() => {});
    }
    return channelDto(id);
  });
  app.delete('/api/v1/channels/:id', async (req, reply) => {
    channels.delete(IdParams.parse(req.params).id);
    return reply.code(204).send();
  });
  app.put('/api/v1/channels/:id/profiles', async (req) => {
    const { id } = IdParams.parse(req.params);
    const { profile_ids } = z.strictObject({ profile_ids: z.array(z.string()).max(500) }).parse(req.body);
    await swarm.setChannelProfiles(id, profile_ids);
    return channelDto(id);
  });
  app.post('/api/v1/channels/:id/listen', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = z
      .strictObject({ profile_ids: z.array(z.string()).max(500).optional(), open_browsers: z.boolean().default(false) })
      .parse(req.body ?? {});
    const c = await swarm.startChannel(id, body.profile_ids);

    // "También abrir navegadores": un lote escalonado con los perfiles asignados, abiertos en la URL del canal.
    let browsersError: string | null = null;
    if (body.open_browsers) {
      const ids = channels.dto(c).profile_ids;
      try {
        if (!ids.length) throw new HubError(400, 'no_profiles', 'Asigna perfiles al canal para abrir sus navegadores');
        const batch = await launcher.createBatch(
          BatchCreateInput.parse({
            channel_id: c.id,
            filter: { ids },
          }),
        );
        channels.setBrowserBatch(id, batch.id);
      } catch (err) {
        browsersError = err instanceof Error ? err.message : String(err);
      }
    }
    return { ...(await channelDto(id)), browsers_error: browsersError };
  });
  app.post('/api/v1/channels/:id/stop', async (req) => {
    const { id } = IdParams.parse(req.params);
    const body = z.strictObject({ close_browsers: z.boolean().default(true) }).parse(req.body ?? {});
    await swarm.stopChannel(id);
    const batchId = channels.row(id).browser_batch_id;
    if (body.close_browsers && batchId) {
      await launcher.cancel(batchId).catch(() => {});
      await launcher.stopAll(batchId).catch(() => {});
      channels.setBrowserBatch(id, null);
    }
    return channelDto(id);
  });
  app.get('/api/v1/channels/:id/broadcasts', async (req) =>
    channels.listBroadcasts(IdParams.parse(req.params).id, BroadcastListQuery.parse(req.query)),
  );
  app.get('/api/v1/channels/:id/broadcasts/:bid', async (req) => {
    const { id, bid } = z.object({ id: z.string(), bid: z.string() }).parse(req.params);
    return channels.timeline(id, bid);
  });

  // ----- tags -----------------------------------------------------------------
  app.get('/api/v1/tags', async () => tags.list());
  app.post('/api/v1/tags', async (req, reply) => reply.code(201).send(tags.create(TagCreateInput.parse(req.body))));
  app.patch('/api/v1/tags/:id', async (req) => {
    const { id } = TagIdParams.parse(req.params);
    const { tag, affectedProfiles } = tags.update(id, TagUpdateInput.parse(req.body));
    void profiles.markDirtyAndPush(affectedProfiles);
    return tag;
  });
  app.delete('/api/v1/tags/:id', async (req, reply) => {
    const { id } = TagIdParams.parse(req.params);
    const { affectedProfiles } = tags.delete(id);
    void profiles.markDirtyAndPush(affectedProfiles);
    return reply.code(204).send();
  });

  // ----- batches --------------------------------------------------------------
  app.get('/api/v1/batches', async () => launcher.list());
  app.post('/api/v1/batches/preview', async (req) => {
    const { filter } = z.object({ filter: z.unknown() }).parse(req.body);
    const ids = profiles.resolveLaunchable(resolveFilter(filter));
    return { count: ids.length, ids };
  });
  app.post('/api/v1/batches', async (req, reply) =>
    reply.code(201).send(await launcher.createBatch(BatchCreateInput.parse(req.body))),
  );
  app.get('/api/v1/batches/:id', async (req) => launcher.get(IdParams.parse(req.params).id));
  app.delete('/api/v1/batches/:id', async (req, reply) => {
    launcher.delete(IdParams.parse(req.params).id);
    return reply.code(204).send();
  });
  app.post('/api/v1/batches/:id/start', async (req) => launcher.start(IdParams.parse(req.params).id));
  app.post('/api/v1/batches/:id/resume', async (req) => launcher.start(IdParams.parse(req.params).id));
  app.post('/api/v1/batches/:id/pause', async (req) => launcher.pause(IdParams.parse(req.params).id));
  app.post('/api/v1/batches/:id/cancel', async (req) => launcher.cancel(IdParams.parse(req.params).id));
  app.post('/api/v1/batches/:id/stop-all', async (req) => launcher.stopAll(IdParams.parse(req.params).id));

  // ----- sesiones (registro CDP para microservicios) ---------------------------
  app.get('/api/v1/sessions', async (req) => {
    const q = z
      .object({
        status: z.enum(['active', 'ended', 'all']).optional(),
        batch_id: z.string().optional(),
        filter: z.string().optional(),
        q: z.string().optional(),
      })
      .parse(req.query);
    return sessions
      .list({ status: q.status, batchId: q.batch_id, filter: q.q ?? q.filter })
      .map((s) => sessionDto(s, req));
  });
  app.get('/api/v1/sessions/:id', async (req) => sessionDto(sessions.get(IdParams.parse(req.params).id), req));
  app.post('/api/v1/sessions/:id/stop', async (req, reply) => {
    const s = sessions.row(IdParams.parse(req.params).id);
    if (!s) throw notFound('Sesión');
    await sessions.stopProfile(s.profile_id);
    return reply.code(204).send();
  });

  // ----- eventos (SSE) --------------------------------------------------------
  app.get('/api/v1/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const off = events.on((ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => {
      off();
      clearInterval(ping);
    });
  });
}
