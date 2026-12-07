import { EventEmitter } from 'node:events';

export type HubEvent =
  | { type: 'profiles.changed'; ids?: string[] }
  | { type: 'tags.changed' }
  | { type: 'session.started'; sessionId: string; profileId: string }
  | { type: 'session.ended'; sessionId: string; profileId: string; reason: string }
  | { type: 'batch.updated'; batchId: string }
  | { type: 'profile.log'; profileId: string }
  | { type: 'channel.updated'; channelId: string }
  | { type: 'channel.activity'; channelId: string }
  | { type: 'engine.health'; ok: boolean; reason?: string };

export class EventBus {
  #emitter = new EventEmitter();

  constructor() {
    this.#emitter.setMaxListeners(200);
  }

  emit(event: HubEvent) {
    this.#emitter.emit('event', event);
  }

  on(listener: (event: HubEvent) => void): () => void {
    this.#emitter.on('event', listener);
    return () => this.#emitter.off('event', listener);
  }
}
