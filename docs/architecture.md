# Architecture Diagrams

## System Layers

```mermaid
flowchart LR
  UI["Angular Operator Console"] -->|REST + SSE| HTTP["Express Transport (zod strict)"]
  HTTP --> Actor["JunctionActor (FIFO mailbox)"]
  Actor --> Domain["Pure Domain Engine (step)"]
  Actor -->|BEGIN..COMMIT + FOR UPDATE| DB[("PostgreSQL / Supabase (schema interlock)")]
  Actor -->|Post-Commit| PLC["SimulatedPlcController"]
  Actor -->|Post-Commit| Timers["TimerService"]
  Actor -->|Post-Commit| SSE["EventBus -> SSE"]
  Sensors["Floor sensors (optional)"] -->|"MQTT .../telemetry (QoS 1)"| MQTT["MqttAdapter"]
  MQTT -->|same ingestTelemetryEvent path| Actor
  SSE -->|"state (retained) / audit / telemetry/result"| MQTT
```

## Signal State Machine (INV-2)

```mermaid
stateDiagram-v2
  [*] --> ALL_RED: Boot / Created (actual = UNKNOWN)
  ALL_RED --> GREEN: ALL_RED ACKed and >= 2s
  GREEN --> YELLOW: Switch / Preemption / Degraded (no pending cmd)
  YELLOW --> ALL_RED: YELLOW ACKed and >= 5s
  ALL_RED --> ALL_RED: DEGRADED hold / Boot recovery
```
