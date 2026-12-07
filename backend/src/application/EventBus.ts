import { AuditRecord } from '../persistence/AuditRepository.js';
import { JunctionSnapshot } from './SnapshotBuilder.js';

export type StreamEvent =
  | { type: 'snapshot'; data: JunctionSnapshot }
  | { type: 'audit'; data: AuditRecord };

export type StreamListener = (event: StreamEvent) => void;
export type GlobalStreamListener = (junctionId: string, event: StreamEvent) => void;

export class EventBus {
  private listeners = new Map<string, Set<StreamListener>>();
  private globalListeners = new Set<GlobalStreamListener>();

  /** Receives events for every junction (used by the MQTT adapter). */
  subscribeAll(listener: GlobalStreamListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  subscribe(junctionId: string, listener: StreamListener): () => void {
    let set = this.listeners.get(junctionId);
    if (!set) {
      set = new Set();
      this.listeners.set(junctionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(junctionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(junctionId);
      }
    };
  }

  publishSnapshot(junctionId: string, snapshot: JunctionSnapshot): void {
    this.emitGlobal(junctionId, { type: 'snapshot', data: snapshot });
    const set = this.listeners.get(junctionId);
    if (!set) return;
    for (const listener of set) {
      listener({ type: 'snapshot', data: snapshot });
    }
  }

  publishAudit(junctionId: string, record: AuditRecord): void {
    this.emitGlobal(junctionId, { type: 'audit', data: record });
    const set = this.listeners.get(junctionId);
    if (!set) return;
    for (const listener of set) {
      listener({ type: 'audit', data: record });
    }
  }

  private emitGlobal(junctionId: string, event: StreamEvent): void {
    for (const listener of this.globalListeners) {
      try {
        listener(junctionId, event);
      } catch {
        // A failing global listener (e.g. MQTT publish) must never break the
        // actor that published the event.
      }
    }
  }
}
