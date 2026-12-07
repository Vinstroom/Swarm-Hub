import { Globe, Radio, Tv } from 'lucide-react';
import type { Channel, Platform } from '../lib/api.ts';
import { Status } from './ui.tsx';

export const LANGUAGES = [
  { value: '', label: 'Detectar automáticamente' },
  { value: 'es', label: 'Español' },
  { value: 'en', label: 'Inglés' },
  { value: 'pt', label: 'Portugués' },
  { value: 'fr', label: 'Francés' },
  { value: 'it', label: 'Italiano' },
  { value: 'de', label: 'Alemán' },
];

export const PLATFORM_LABEL: Record<Platform, string> = {
  twitch: 'Twitch',
  youtube: 'YouTube',
  kick: 'Kick',
  tiktok: 'TikTok',
  facebook: 'Facebook',
  x: 'X',
  stream: 'Audio directo',
  web: 'Web',
};

export function PlatformIcon({ platform, className = 'h-4 w-4' }: { platform: Platform; className?: string }) {
  const Icon = platform === 'stream' ? Radio : platform === 'web' ? Globe : Tv;
  return <Icon className={className} aria-hidden />;
}

export function ChannelStatus({ channel }: { channel: Channel }) {
  if (channel.listen_state === 'error') {
    return (
      <Status tone="danger" title={channel.listen_error ?? undefined}>
        Error al escuchar
      </Status>
    );
  }
  if (channel.listen_state === 'listening') {
    const noAudio = channel.listen && channel.listen.bytes === 0 && channel.listen.error;
    if (noAudio) {
      return (
        <Status tone="warn" title={channel.listen?.error ?? undefined}>
          Sin audio
        </Status>
      );
    }
    return (
      <Status tone="live" pulse>
        Escuchando
      </Status>
    );
  }
  return <Status tone="neutral">Detenido</Status>;
}
