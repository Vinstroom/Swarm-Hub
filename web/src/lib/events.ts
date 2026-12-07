import { useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { getHubToken } from './api.ts';

/** Escucha el SSE del Hub e invalida las queries afectadas (agrupando ráfagas en 250 ms). */
export function useHubEvents(qc: QueryClient) {
  useEffect(() => {
    const token = getHubToken();
    const es = new EventSource(`/api/v1/events${token ? `?token=${encodeURIComponent(token)}` : ''}`);
    const pending = new Set<string>();
    let timer: number | null = null;

    const flush = () => {
      timer = null;
      for (const key of pending) void qc.invalidateQueries({ queryKey: [key] });
      pending.clear();
    };
    const mark = (...keys: string[]) => {
      keys.forEach((k) => pending.add(k));
      timer ??= window.setTimeout(flush, 250);
    };

    es.addEventListener('profiles.changed', () => mark('profiles', 'profile', 'tags'));
    es.addEventListener('tags.changed', () => mark('tags', 'profiles'));
    es.addEventListener('session.started', () => mark('sessions', 'profiles', 'profile', 'health'));
    es.addEventListener('session.ended', () => mark('sessions', 'profiles', 'profile', 'health', 'batches', 'batch'));
    es.addEventListener('batch.updated', () => mark('batches', 'batch'));
    es.addEventListener('profile.log', () => mark('profile-logs', 'profiles'));
    es.addEventListener('engine.health', () => mark('health', 'profiles'));
    es.addEventListener('channel.updated', () => mark('channels', 'channel', 'broadcasts'));
    es.addEventListener('channel.activity', () => mark('channels', 'broadcasts', 'timeline'));

    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [qc]);
}
