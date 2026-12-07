import { assertNoConflictingGreens } from '../domain/invariants.js';
import { JunctionConfig, SignalMap } from '../domain/types.js';
import { SimConfig } from '../persistence/JunctionRepository.js';
import {
  ControllerAdapter,
  ControllerResponseEvent,
  ControllerResponseHandler,
  ControllerSendCommand,
} from './ControllerAdapter.js';

interface JunctionSimState {
  config: Pick<JunctionConfig, 'directions' | 'phases'>;
  simConfig: SimConfig;
  offline: boolean;
  lastConfirmedWasAllRed: boolean;
}

export class SimulatedPlcController implements ControllerAdapter {
  private handlers: ControllerResponseHandler[] = [];
  private junctions = new Map<string, JunctionSimState>();
  private timers = new Set<ReturnType<typeof setTimeout>>();

  registerJunction(
    junctionId: string,
    config: Pick<JunctionConfig, 'directions' | 'phases'>,
    simConfig: SimConfig,
    lastConfirmedWasAllRed = false
  ): void {
    const existing = this.junctions.get(junctionId);
    this.junctions.set(junctionId, {
      config,
      simConfig,
      offline: existing?.offline ?? false,
      lastConfirmedWasAllRed: existing?.lastConfirmedWasAllRed ?? lastConfirmedWasAllRed,
    });
  }

  updateSimConfig(junctionId: string, simConfig: SimConfig): void {
    const entry = this.junctions.get(junctionId);
    if (entry) {
      entry.simConfig = { ...simConfig };
    }
  }

  setOffline(junctionId: string, offline: boolean): void {
    const entry = this.junctions.get(junctionId);
    if (entry) {
      entry.offline = offline;
    }
  }

  onResponse(handler: ControllerResponseHandler): void {
    this.handlers.push(handler);
  }

  private emit(event: ControllerResponseEvent): void {
    for (const h of this.handlers) {
      h(event);
    }
  }

  private isAllRed(signals: SignalMap): boolean {
    const values = Object.values(signals);
    return values.length > 0 && values.every((c) => c === 'RED');
  }

  private hasGreen(signals: SignalMap): boolean {
    return Object.values(signals).some((c) => c === 'GREEN');
  }

  send(cmd: ControllerSendCommand): void {
    const entry = this.junctions.get(cmd.junction_id);
    if (entry) {
      // Hardware conflict monitor (Section 6.4 layer 3)
      assertNoConflictingGreens(cmd.signals, entry.config);
      if (this.hasGreen(cmd.signals) && !entry.lastConfirmedWasAllRed) {
        throw new Error(
          `Hardware conflict monitor blocked GREEN command ${cmd.command_id}: last confirmed state was not ALL_RED`
        );
      }
    }

    if (!entry || entry.simConfig.ack_mode === 'MANUAL' || entry.offline) {
      return;
    }

    const delay = Math.max(0, entry.simConfig.auto_ack_delay_ms);
    const t = setTimeout(() => {
      this.timers.delete(t);
      const current = this.junctions.get(cmd.junction_id);
      if (!current || current.offline || current.simConfig.ack_mode !== 'AUTO') {
        return;
      }
      current.lastConfirmedWasAllRed = this.isAllRed(cmd.signals);
      this.emit({
        junction_id: cmd.junction_id,
        command_id: cmd.command_id,
        response: 'ACK',
      });
    }, delay);
    this.timers.add(t);
  }

  recordExternalResponse(
    junctionId: string,
    response: 'ACK' | 'NACK' | 'OFFLINE',
    signals?: SignalMap
  ): void {
    const entry = this.junctions.get(junctionId);
    if (!entry) return;
    if (response === 'OFFLINE') {
      entry.offline = true;
    } else if (response === 'ACK') {
      entry.offline = false;
      if (signals) {
        entry.lastConfirmedWasAllRed = this.isAllRed(signals);
      }
    } else {
      entry.offline = false;
    }
  }

  /**
   * Emits a manual (possibly delayed) response. The hardware monitor is NOT
   * updated here: the backend may still reject the response (e.g. the command
   * was already resolved). The composition root records it after acceptance.
   */
  notifyManualResponse(event: ControllerResponseEvent, signals?: SignalMap): void {
    this.emit({ ...event, command_signals: signals });
  }

  scheduleManualResponse(
    event: ControllerResponseEvent,
    delayMs: number,
    signals?: SignalMap
  ): string {
    const fireAt = new Date(Date.now() + delayMs).toISOString();
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.notifyManualResponse(event, signals);
    }, delayMs);
    this.timers.add(t);
    return fireAt;
  }

  dispose(): void {
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
  }
}
