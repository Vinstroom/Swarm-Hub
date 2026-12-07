import { EventEmitter } from 'node:events';
import type { WorkerEvent } from './types.ts';

export class WorkerEventBus {
  #emitter = new EventEmitter();

  constructor() {
    this.#emitter.setMaxListeners(500);
  }

  emit(event: WorkerEvent): void {
    this.#emitter.emit('event', event);
  }

  on(listener: (event: WorkerEvent) => void): () => void {
    this.#emitter.on('event', listener);
    return () => this.#emitter.off('event', listener);
  }
}
