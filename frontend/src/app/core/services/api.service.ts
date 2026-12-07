import { HttpClient, HttpParams, HttpResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  AuditHistoryResponse,
  ControllerCommand,
  ControllerResponse,
  Direction,
  HealthResponse,
  JunctionSnapshot,
  JunctionSummary,
  Mode,
  PhaseConfig,
  SignalColor,
  TelemetryEventPayload,
  TimingConfig,
} from '../models/api.models';

export interface TelemetryResponse {
  status: 'accepted' | 'duplicate' | 'stale_ignored';
  event_id: string;
  applied: boolean;
  note?: string;
  reason?: string;
  junction?: JunctionSnapshot;
}

export interface CommandResponse {
  status: 'accepted';
  result: string;
  junction: JunctionSnapshot;
}

export interface ControllerAckResponse {
  status: 'applied' | 'scheduled';
  code?: string;
  fire_at?: string;
  junction?: JunctionSnapshot;
}

export interface CreateJunctionPayload {
  id?: string;
  name: string;
  directions?: Direction[];
  phases?: PhaseConfig[];
  timing?: Partial<TimingConfig>;
}

export interface ManualGreenRequestPayload {
  direction?: Direction;
  phase?: string;
  operator_id: string;
  duration_s?: number;
  reason?: string;
  command_id?: string;
}

export interface HistoryFilterParams {
  event_type?: string[];
  direction?: Direction | '';
  mode?: Mode | '';
  actor?: string;
  from?: string;
  to?: string;
  limit?: number;
  before_id?: number;
  order?: 'asc' | 'desc';
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly base = environment.apiBaseUrl;

  getHealth(): Observable<HealthResponse> {
    return this.http.get<HealthResponse>(`${this.base}/api/health`);
  }

  listJunctions(): Observable<{ data: JunctionSummary[]; meta: { count: number } }> {
    return this.http.get<{ data: JunctionSummary[]; meta: { count: number } }>(
      `${this.base}/api/junctions`
    );
  }

  createJunction(payload: CreateJunctionPayload): Observable<JunctionSnapshot> {
    return this.http.post<JunctionSnapshot>(`${this.base}/api/junctions`, payload);
  }

  getJunction(id: string): Observable<JunctionSnapshot> {
    return this.http.get<JunctionSnapshot>(`${this.base}/api/junctions/${encodeURIComponent(id)}`);
  }

  sendTelemetry(payload: TelemetryEventPayload): Observable<TelemetryResponse> {
    return this.http.post<TelemetryResponse>(`${this.base}/api/telemetry/events`, payload);
  }

  sendManualGreenRequest(
    junctionId: string,
    payload: ManualGreenRequestPayload
  ): Observable<CommandResponse> {
    return this.http.post<CommandResponse>(
      `${this.base}/api/junctions/${encodeURIComponent(junctionId)}/commands`,
      {
        type: 'MANUAL_GREEN_REQUEST',
        ...payload,
      }
    );
  }

  /** Same as sendManualGreenRequest, but exposes the full HttpResponse (status, headers). */
  sendManualGreenRequestWithResponse(
    junctionId: string,
    payload: ManualGreenRequestPayload
  ): Observable<HttpResponse<CommandResponse>> {
    return this.http.post<CommandResponse>(
      `${this.base}/api/junctions/${encodeURIComponent(junctionId)}/commands`,
      {
        type: 'MANUAL_GREEN_REQUEST',
        ...payload,
      },
      { observe: 'response' }
    );
  }

  sendReturnToAutomatic(
    junctionId: string,
    operatorId: string,
    commandId?: string
  ): Observable<CommandResponse> {
    return this.http.post<CommandResponse>(
      `${this.base}/api/junctions/${encodeURIComponent(junctionId)}/commands`,
      {
        type: 'RETURN_TO_AUTOMATIC',
        operator_id: operatorId,
        ...(commandId ? { command_id: commandId } : {}),
      }
    );
  }

  sendControllerAck(payload: {
    junction_id: string;
    command_id?: string | null;
    response: ControllerResponse;
    delay_ms?: number;
    reported_signals?: Partial<Record<Direction, SignalColor>> | null;
    reason?: string;
  }): Observable<ControllerAckResponse> {
    return this.http.post<ControllerAckResponse>(
      `${this.base}/api/controller/ack`,
      payload
    );
  }

  setControllerSimulation(payload: {
    junction_id: string;
    ack_mode: 'AUTO' | 'MANUAL';
    auto_ack_delay_ms?: number;
  }): Observable<JunctionSnapshot> {
    return this.http.post<JunctionSnapshot>(
      `${this.base}/api/controller/simulation`,
      payload
    );
  }

  getControllerCommands(
    junctionId: string,
    status?: string,
    limit = 20
  ): Observable<{ data: ControllerCommand[]; meta: { count: number } }> {
    let params = new HttpParams().set('limit', String(limit));
    if (status) params = params.set('status', status);
    return this.http.get<{ data: ControllerCommand[]; meta: { count: number } }>(
      `${this.base}/api/junctions/${encodeURIComponent(junctionId)}/controller/commands`,
      { params }
    );
  }

  getHistory(
    junctionId: string,
    filters: HistoryFilterParams = {}
  ): Observable<AuditHistoryResponse> {
    let params = new HttpParams();
    if (filters.event_type && filters.event_type.length > 0) {
      params = params.set('event_type', filters.event_type.join(','));
    }
    if (filters.direction) params = params.set('direction', filters.direction);
    if (filters.mode) params = params.set('mode', filters.mode);
    if (filters.actor) params = params.set('actor', filters.actor);
    if (filters.from) params = params.set('from', filters.from);
    if (filters.to) params = params.set('to', filters.to);
    if (filters.limit) params = params.set('limit', String(filters.limit));
    if (filters.before_id) params = params.set('before_id', String(filters.before_id));
    if (filters.order) params = params.set('order', filters.order);

    return this.http.get<AuditHistoryResponse>(
      `${this.base}/api/junctions/${encodeURIComponent(junctionId)}/history`,
      { params }
    );
  }
}
