import { Globe, Radio, Tv } from 'lucide-react';
import type { Channel, Frequency, Platform } from '../lib/api.ts';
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

export const CONTEXT_MAX_CHARS = 4000;

/** Cuánto espera cada perfil entre un mensaje y el siguiente (debe coincidir con FREQUENCY_PRESETS del servidor). */
export const FREQUENCY_OPTIONS: { value: Frequency; label: string; range: string; avgMin: number }[] = [
  { value: 'baja', label: 'Poca', range: '15–40 min', avgMin: 27 },
  { value: 'normal', label: 'Normal', range: '6–15 min', avgMin: 10 },
  { value: 'alta', label: 'Mucha', range: '3–8 min', avgMin: 5 },
];

export const CONTEXT_EXAMPLE =
  'Lo lleva Pepe, un streamer de fútbol argentino. Transmite partidos y debates de lunes a viernes a las 20 h. El chat bromea mucho con el VAR y la comunidad se llama «la barra».';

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
