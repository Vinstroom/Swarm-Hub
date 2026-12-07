import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { WorkerEventBus } from './events.ts';
import type { SessionPool } from './pool.ts';
import type { ObserverSpec } from './types.ts';

const BINDING_NAME = '__swarmWorkerDomEmit';

interface ActiveObserver {
  spec: ObserverSpec;
  page: Page | null;
  onLoad: (() => void) | null;
  attached: boolean;
}

/**
 * Lectura pasiva del DOM mediante un `MutationObserver` ligero inyectado sobre CDP:
 *   - Observa solo `childList + subtree` en `container_selector` (sin polling ni atributos).
 *   - Deduplica ráfagas en el propio navegador con un pequeño ring buffer.
 *   - Re-adjunta automáticamente tras recargas de página (`load`) o reconexiones CDP.
 *   - Reenvía cada texto nuevo al bus local (`dom.text`) y, opcionalmente, a un webhook HTTP sin
 *     bloquear el event loop ni la cola de escritura.
 */
export class DomObserverManager {
  #pool: SessionPool;
  #events: WorkerEventBus;
  #webhookTimeoutMs: number;
  #observers = new Map<string, ActiveObserver>();
  #exposedPages = new WeakSet<Page>();
  #inFlightWebhooks = 0;
  #maxWebhooks = 32;

  constructor(pool: SessionPool, events: WorkerEventBus, webhookTimeoutMs: number) {
    this.#pool = pool;
    this.#events = events;
    this.#webhookTimeoutMs = webhookTimeoutMs;

    // Cuando el pool reconecta una sesión con observers activos, los reinstala automáticamente.
    this.#pool.onReconnected((sessionId) => {
      void this.reattachForSession(sessionId);
    });
  }

  hasForSession(sessionId: string): boolean {
    for (const obs of this.#observers.values()) {
      if (obs.spec.session_id === sessionId) return true;
    }
    return false;
  }

  list() {
    return [...this.#observers.values()].map((o) => ({
      ...o.spec,
      attached: o.attached,
    }));
  }

  async attach(input: Omit<ObserverSpec, 'id'> & { id?: string }): Promise<ObserverSpec & { attached: boolean }> {
    const spec: ObserverSpec = { ...input, id: input.id ?? randomUUID() };
    const existing = this.#observers.get(spec.id);
    if (existing) await this.detach(spec.id);

    const record: ActiveObserver = { spec, page: null, onLoad: null, attached: false };
    this.#observers.set(spec.id, record);
    try {
      await this.#install(record);
    } catch (err) {
      this.#observers.delete(spec.id);
      throw err;
    }
    return { ...spec, attached: record.attached };
  }

  async detach(observerId: string): Promise<boolean> {
    const record = this.#observers.get(observerId);
    if (!record) return false;
    this.#observers.delete(observerId);
    await this.#teardownRecord(record);
    return true;
  }

  async detachForSession(sessionId: string): Promise<void> {
    const ids = [...this.#observers.values()]
      .filter((o) => o.spec.session_id === sessionId)
      .map((o) => o.spec.id);
    await Promise.all(ids.map((id) => this.detach(id)));
  }

  async reattachForSession(sessionId: string): Promise<void> {
    const targets = [...this.#observers.values()].filter((o) => o.spec.session_id === sessionId);
    for (const record of targets) {
      try {
        await this.#install(record);
      } catch (err) {
        record.attached = false;
        this.#events.emit({
          type: 'observer.error',
          observer_id: record.spec.id,
          session_id: sessionId,
          error: String(err),
          ts: new Date().toISOString(),
        });
      }
    }
  }

  async closeAll(): Promise<void> {
    const records = [...this.#observers.values()];
    this.#observers.clear();
    await Promise.allSettled(records.map((r) => this.#teardownRecord(r)));
  }

  async #teardownRecord(record: ActiveObserver): Promise<void> {
    if (record.page && record.onLoad) {
      record.page.off('load', record.onLoad);
    }
    if (record.page && !record.page.isClosed()) {
      await record.page
        .evaluate((id: string) => {
          const reg = (window as unknown as { __swarmObservers?: Record<string, () => void> }).__swarmObservers;
          reg?.[id]?.();
          if (reg) delete reg[id];
        }, record.spec.id)
        .catch(() => {});
    }
    record.page = null;
    record.onLoad = null;
    record.attached = false;
  }

  async #install(record: ActiveObserver): Promise<void> {
    const { spec } = record;
    const page = await this.#pool.getPage(spec.session_id, spec.url_match);

    if (!this.#exposedPages.has(page)) {
      try {
        await page.exposeBinding(BINDING_NAME, (_source, payload: { observerId: string; text: string; url: string }) => {
          this.#handleDomText(payload.observerId, payload.text, payload.url);
        });
      } catch (err) {
        // Si ya estaba expuesto en una reconexión a la misma pestaña, continuamos.
        if (!String(err).includes('has been already registered')) throw err;
      }
      this.#exposedPages.add(page);
    }

    if (record.page && record.onLoad) {
      record.page.off('load', record.onLoad);
    }
    record.page = page;
    await this.#injectObserver(page, spec);
    record.attached = true;

    const onLoad = () => {
      if (!this.#observers.has(spec.id) || page.isClosed()) return;
      void this.#injectObserver(page, spec).catch((err) => {
        this.#events.emit({
          type: 'observer.error',
          observer_id: spec.id,
          session_id: spec.session_id,
          error: String(err),
          ts: new Date().toISOString(),
        });
      });
    };
    record.onLoad = onLoad;
    page.on('load', onLoad);

    this.#events.emit({
      type: 'observer.attached',
      observer_id: spec.id,
      session_id: spec.session_id,
      container_selector: spec.container_selector,
      ts: new Date().toISOString(),
    });
  }

  async #injectObserver(page: Page, spec: ObserverSpec): Promise<void> {
    await page.evaluate(
      ({ id, containerSelector, itemSelector, bindingName }) => {
        const w = window as unknown as Record<string, unknown>;
        const registry = (w.__swarmObservers ??= {}) as Record<string, () => void>;
        registry[id]?.();

        const emit = w[bindingName] as ((p: { observerId: string; text: string; url: string }) => void) | undefined;
        if (!emit) return;

        const seen: string[] = [];
        const remember = (t: string): boolean => {
          if (!t) return false;
          const key = `${t.slice(0, 200)}|${t.length}`;
          if (seen.includes(key)) return false;
          seen.push(key);
          if (seen.length > 64) seen.shift();
          return true;
        };

        const extract = (node: Node): string[] => {
          if (node.nodeType === Node.TEXT_NODE) {
            const txt = (node.textContent ?? '').trim();
            return txt ? [txt] : [];
          }
          if (node.nodeType !== Node.ELEMENT_NODE) return [];
          const el = node as Element;
          if (itemSelector) {
            const hits: string[] = [];
            if (el.matches(itemSelector)) {
              const t = (el.textContent ?? '').trim();
              if (t) hits.push(t);
            } else {
              for (const child of el.querySelectorAll(itemSelector)) {
                const t = (child.textContent ?? '').trim();
                if (t) hits.push(t);
              }
            }
            return hits;
          }
          const t = (el.textContent ?? '').trim();
          return t ? [t] : [];
        };

        let containerObs: MutationObserver | null = null;
        let waitObs: MutationObserver | null = null;

        const bindContainer = (el: Element) => {
          containerObs?.disconnect();
          containerObs = new MutationObserver((mutations) => {
            for (const m of mutations) {
              for (const node of m.addedNodes) {
                for (const text of extract(node)) {
                  if (remember(text)) {
                    emit({ observerId: id, text, url: location.href });
                  }
                }
              }
            }
          });
          containerObs.observe(el, { childList: true, subtree: true });
        };

        const existing = document.querySelector(containerSelector);
        if (existing) {
          bindContainer(existing);
        } else if (document.body) {
          // Espera pasiva en SPAs hasta que el contenedor aparezca en el DOM.
          waitObs = new MutationObserver(() => {
            const target = document.querySelector(containerSelector);
            if (target) {
              waitObs?.disconnect();
              waitObs = null;
              bindContainer(target);
            }
          });
          waitObs.observe(document.body, { childList: true, subtree: true });
        }

        registry[id] = () => {
          containerObs?.disconnect();
          waitObs?.disconnect();
        };
      },
      {
        id: spec.id,
        containerSelector: spec.container_selector,
        itemSelector: spec.item_selector ?? null,
        bindingName: BINDING_NAME,
      },
    );
  }

  #handleDomText(observerId: string, text: string, url: string): void {
    const record = this.#observers.get(observerId);
    if (!record) return;
    const event = {
      type: 'dom.text' as const,
      observer_id: observerId,
      session_id: record.spec.session_id,
      selector: record.spec.item_selector ?? record.spec.container_selector,
      text,
      url,
      ts: new Date().toISOString(),
    };
    this.#events.emit(event);
    if (record.spec.webhook_url) {
      this.#sendWebhook(record.spec, event);
    }
  }

  #sendWebhook(spec: ObserverSpec, payload: Record<string, unknown>): void {
    if (!spec.webhook_url || this.#inFlightWebhooks >= this.#maxWebhooks) return;
    this.#inFlightWebhooks++;
    void fetch(spec.webhook_url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...spec.webhook_headers,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.#webhookTimeoutMs),
    })
      .catch((err) => {
        this.#events.emit({
          type: 'observer.error',
          observer_id: spec.id,
          session_id: spec.session_id,
          error: `webhook: ${String(err)}`,
          ts: new Date().toISOString(),
        });
      })
      .finally(() => {
        this.#inFlightWebhooks--;
      });
  }
}
