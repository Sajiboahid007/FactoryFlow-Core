import { TimerKind } from '../domain/types.js';
import { Clock } from './Clock.js';

export type TimerCallback = (junctionId: string, timer: TimerKind, ref?: string) => void;
export type TickCallback = () => void;

export class TimerService {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private tickInterval: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly onTimerFired: TimerCallback
  ) {}

  private key(junctionId: string, timer: TimerKind, ref?: string): string {
    return `${junctionId}:${timer}:${ref ?? ''}`;
  }

  schedule(junctionId: string, timer: TimerKind, atIso: string, ref?: string): void {
    const k = this.key(junctionId, timer, ref);
    const existing = this.timers.get(k);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(k);
    }

    const delayMs = Math.max(0, Date.parse(atIso) - this.clock.now().getTime());
    const handle = setTimeout(() => {
      this.timers.delete(k);
      this.onTimerFired(junctionId, timer, ref);
    }, delayMs);

    this.timers.set(k, handle);
  }

  cancel(junctionId: string, timer: TimerKind, ref?: string): void {
    const k = this.key(junctionId, timer, ref);
    const existing = this.timers.get(k);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(k);
    }
  }

  cancelForJunction(junctionId: string): void {
    const prefix = `${junctionId}:`;
    for (const [k, handle] of this.timers.entries()) {
      if (k.startsWith(prefix)) {
        clearTimeout(handle);
        this.timers.delete(k);
      }
    }
  }

  startTick(onTick: TickCallback, intervalMs = 1000): void {
    this.stopTick();
    this.tickInterval = setInterval(onTick, intervalMs);
  }

  stopTick(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
  }

  stopAll(): void {
    this.stopTick();
    for (const handle of this.timers.values()) {
      clearTimeout(handle);
    }
    this.timers.clear();
  }
}
