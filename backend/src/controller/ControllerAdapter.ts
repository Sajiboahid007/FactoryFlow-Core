import { ControllerResponse, SignalMap } from '../domain/types.js';

export interface ControllerSendCommand {
  command_id: string;
  junction_id: string;
  signals: SignalMap;
  timeout_ms: number;
}

export interface ControllerResponseEvent {
  junction_id: string;
  command_id: string | null;
  response: ControllerResponse;
  reported_signals?: SignalMap;
  reason?: string;
  /**
   * Simulator only: the signals the answered command asked for. Used to update
   * the simulated hardware monitor once the backend has accepted the response.
   */
  command_signals?: SignalMap;
}

export type ControllerResponseHandler = (event: ControllerResponseEvent) => void;

export interface ControllerAdapter {
  send(cmd: ControllerSendCommand): void;
  onResponse(handler: ControllerResponseHandler): void;
  dispose(): void;
}
