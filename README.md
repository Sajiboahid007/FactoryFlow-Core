# Factory Floor Traffic & Bay Interlock System

Industrial IoT traffic and bay interlock backend + Angular operator console for narrow manufacturing corridors (`Junction A` seeded, dynamically extensible to `Junction B–D` and custom phase layouts). Designed around strict safety invariants, deterministic phase scheduling, per-junction actor concurrency with PostgreSQL row-level locking, and non-blocking timers.

---

## Quick Start

### Prerequisites
- Node.js 20+ (22 LTS recommended) & npm
- Angular CLI (`npm i -g @angular/cli`)
- **Either** a Supabase PostgreSQL project **or** Docker (`postgres:16`)

### Option A — Supabase (Managed PostgreSQL)
1. Create a Supabase project in the closest region (e.g., Singapore `ap-southeast-1`).
2. Copy `backend/.env.example` to `backend/.env`, then paste the **Shared pooler – Session mode (port 5432)** connection string from **Connect** into it:
   ```env
   PORT=4000
   DATABASE_URL=postgresql://postgres.<project-ref>:<password>@<pooler-host>:5432/postgres
   DATABASE_SSL=true
   DB_POOL_MAX=10
   CORS_ORIGIN=http://localhost:4200
   LOG_LEVEL=info
   ```
3. Run migrations and seed `Junction A` (`npm install` at the root also installs `backend/` and `frontend/`):
   ```bash
   npm install
   npm run migrate
   npm run seed
   ```

### Option B — Local Docker PostgreSQL
1. Start local Postgres 16:
   ```bash
   docker compose up -d db
   ```
2. Copy `backend/.env.example` to `backend/.env` and set:
   ```env
   PORT=4000
   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/interlock
   DATABASE_SSL=false
   DB_POOL_MAX=10
   CORS_ORIGIN=http://localhost:4200
   LOG_LEVEL=info
   ```
3. Migrate & seed:
   ```bash
   npm install
   npm run migrate
   npm run seed
   ```

### Integration Test Database (separate, gets wiped)
> **Warning:** the integration suites run `DROP SCHEMA IF EXISTS interlock CASCADE` (then migrate + seed) **before every test**. `DATABASE_URL_TEST` must point at a **separate, throwaway database** — never the dev `DATABASE_URL`, and never Supabase or any database holding data you care about. (As a last guard the suites refuse to start if the URL contains `supabase.co` / `pooler.supabase`.)

1. Create the test database once in the Docker container from Option B:
   ```bash
   docker exec -it factory-bay-interlock-db createdb -U postgres interlock_test
   ```
2. Export the test variables **in your shell** (Vitest does not read `backend/.env`; if `DATABASE_URL_TEST` is unset the integration suites are skipped, not failed). SSL for the test connection is controlled by `DATABASE_SSL_TEST`, **not** `DATABASE_SSL`:
   ```bash
   # bash
   export DATABASE_URL_TEST=postgresql://postgres:postgres@localhost:5432/interlock_test
   export DATABASE_SSL_TEST=false
   ```
   ```powershell
   # PowerShell
   $env:DATABASE_URL_TEST = "postgresql://postgres:postgres@localhost:5432/interlock_test"
   $env:DATABASE_SSL_TEST = "false"
   ```

### Run & Test
- **Development (Backend :4000 + Angular :4200):** `npm run dev`
- **Build both:** `npm run build`
- **Domain unit + property tests (no DB needed):** `npm run test:domain`
- **Integration tests (requires `DATABASE_URL_TEST`, see above — that database is wiped):** `npm run test:integration` (REST + MQTT suites; the MQTT suite starts its own in-process broker, so no external broker is needed)
- **Frontend tests:** `npm run test:frontend`
- **Lint (includes domain isolation rule):** `npm run lint`

### Optional: MQTT Transport (ARCH-1B)
REST stays the primary API; MQTT is an additional, opt-in telemetry transport.
1. Start a broker: `docker compose --profile mqtt up -d mqtt` (Mosquitto on `localhost:1883`), or use any MQTT 3.1.1/5 broker.
2. Set `MQTT_URL=mqtt://localhost:1883` in `backend/.env` (optional: `MQTT_TOPIC_PREFIX` (default `factoryflow`), `MQTT_CLIENT_ID`, `MQTT_USERNAME`, `MQTT_PASSWORD`) and start the backend.

| Direction | Topic | Payload |
|---|---|---|
| Sensor → backend | `factoryflow/junctions/{junctionId}/telemetry` (QoS 1) | Same JSON as `POST /api/telemetry/events` (one event or an array) |
| Backend → sensor | `factoryflow/junctions/{junctionId}/telemetry/result` (QoS 1) | `{ status_code, event_id, status \| error }` (same codes as REST) |
| Backend → consumers | `factoryflow/junctions/{junctionId}/state` (QoS 1, **retained**) | Latest junction snapshot (same as `GET /api/junctions/:id`) |
| Backend → consumers | `factoryflow/junctions/{junctionId}/audit` (QoS 0) | Each new audit record |

Design notes:
- Inbound MQTT telemetry goes through the **same** zod validation and per-junction actor mailbox as REST (`transport/telemetryIngest.ts`), so the safety invariants, dedupe and ordering rules are identical. Like REST, MQTT carries **vehicle telemetry only**; signal states can never be sent in (INV-3).
- QoS 1 is at-least-once; a redelivered message is absorbed by `event_id` dedupe (TEL-4). The client uses a persistent session (`clean: false`), so telemetry published during a brief disconnect is delivered on reconnect.
- The topic names the junction; a payload whose `junction_id` differs is rejected with `status_code: 400`, code `JUNCTION_MISMATCH` (an MQTT-only error code; REST has no topic to compare against), not re-routed.
- If the database is unavailable the result is `status_code: 503`, `DATABASE_UNAVAILABLE` with `details.retryable: true`; sensors resend the same `event_id` (dedupe makes that safe).
- An unreachable broker never blocks startup: the REST API runs and the MQTT client keeps reconnecting.

Example (with `mosquitto_pub`):
```bash
mosquitto_pub -t factoryflow/junctions/junction-a/telemetry -q 1 -m '{"event_id":"e-1","junction_id":"junction-a","event_type":"VEHICLE_ARRIVED","vehicle_id":"TRK-1","vehicle_type":"TRUCK","direction":"EAST","sequence_no":1,"timestamp":"2026-12-07T08:00:00Z"}'
```

### Reset Database & API Docs
- Reset DB: `DROP SCHEMA interlock CASCADE;` then re-run `npm run migrate && npm run seed`.
- OpenAPI 3.0 spec: [docs/openapi.yaml](docs/openapi.yaml) (also served at `http://localhost:4000/api/docs` via Swagger UI).
- Postman collection: [docs/postman_collection.json](docs/postman_collection.json).

---

## 1. Architecture & Concurrency Strategy

### Layer Diagram
```text
 Angular console ──REST + SSE──┐        Floor sensors ──MQTT (opt-in)──┐
                               ▼                                       ▼
 ┌─────────────────────────────────────────────────────────────────────────────┐
 │ Transport   Express routes + strict zod schemas + error mapping │ MqttAdapter│
 │             (both feed the same per-junction mailbox)                       │
 └───────────────────────────────┬─────────────────────────────────────────────┘
                                 ▼
 ┌─────────────────────────────────────────────────────────────────────────────┐
 │ Application JunctionActor (FIFO mailbox per junction), JunctionRegistry,    │
 │             TimerService, EventBus, recovery.ts                             │
 └──────┬──────────────────────────┬──────────────────────────────┬────────────┘
        │ step() (pure, sync)      │ BEGIN … FOR UPDATE … COMMIT  │ after COMMIT only
        ▼                          ▼                              ▼
 ┌──────────────┐   ┌───────────────────────────────┐   ┌───────────────────────────┐
 │ Domain       │   │ Persistence (pg) → PostgreSQL │   │ Controller adapter (PLC   │
 │ no I/O deps  │   │ schema `interlock` (Supabase  │   │ sim), timers, SSE/MQTT    │
 └──────────────┘   │ or local Docker)              │   │ publishing                │
                    └───────────────────────────────┘   └───────────────────────────┘
```
A Mermaid version (plus the signal state machine diagram) is in [docs/architecture.md](docs/architecture.md).

### Layer Separation
- **Transport (`backend/src/transport/http/`, `backend/src/transport/mqtt/`):** Express 4 + strict `zod` schemas, error mapping, health check, and SSE streaming; optional MQTT adapter sharing the same ingestion path.
- **Application (`backend/src/application/`):** `JunctionActor` (per-junction serial mailbox), `JunctionRegistry`, `TimerService`, `Clock`, `EventBus`, and `recovery.ts`.
- **Domain (`backend/src/domain/`):** Pure, synchronous state machine (`step()`), scoring, invariants, telemetry ordering, and arbitration. Imports **no** Express, `pg`, `fs`, `http`, `timers`, `zod`, or `pino` (enforced via ESLint `no-restricted-imports` in `backend/eslint.config.mjs`).
- **Persistence (`backend/src/persistence/`):** PostgreSQL via `pg` connection pool (`withTransaction` helper).
- **Controller (`backend/src/controller/`):** `SimulatedPlcController` implementing `ControllerAdapter` with `AUTO`/`MANUAL` ACK modes, hardware conflict monitor, and delayed ACK scheduling.

### Why Supabase is Used Purely as Managed PostgreSQL
The backend connects strictly through `pg` (Session pooler / direct Postgres) rather than `supabase-js` so every domain step executes inside a single atomic `BEGIN … COMMIT` transaction alongside `SELECT … FOR UPDATE`. All tables live in the private **`interlock`** schema with **Row Level Security enabled and no policies**, and `anon`/`authenticated` schema privileges are revoked. The Angular frontend communicates **only** with our backend API and never imports any Supabase SDK or key.

### Concurrency Strategy (CON-1, CON-2)
1. **Primary — Per-Junction Actor (`JunctionActor`):** Each junction has an independent FIFO promise-chain mailbox (`this.tail = this.tail.then(...)`). Telemetry, operator commands, controller responses, timers, and 1 Hz ticks for the same junction execute strictly one at a time, fully awaiting `COMMIT` before starting the next message. Different junctions run concurrently without blocking each other.
2. **Database Row Lock & Optimistic Version Check:** Every step runs in one `READ COMMITTED` transaction:
   `BEGIN` → `SELECT … FROM interlock.junction_state WHERE junction_id = $1 FOR UPDATE` → load `vehicle_presence` → pure `step()` → `UPDATE … WHERE junction_id = $1 AND version = $2` (retry once on `CONCURRENT_MODIFICATION`) → insert presence, commands, and `audit_log` → `COMMIT`.
3. **Side-Effect Isolation:** Controller commands, timers, and SSE notifications (`EventBus`) execute **only after `COMMIT`**.
4. **Idempotency Constraints:** `telemetry_events.event_id` and `operator_commands.command_id` primary keys enforce atomic deduplication.
5. **Stress Test Walkthrough:** Firing 5 simultaneous requests (`TRUCK EAST`, `FORKLIFT SOUTH`, `EMERGENCY NORTH`, `MANUAL_GREEN_REQUEST WEST`, and a duplicate of request #1) queues all 5 in `JunctionActor` in arrival order. Each executes its own atomic transaction: the duplicate returns `200 duplicate` without double-counting, the emergency preempts to `EMERGENCY` mode, and any conflicting manual request receives `409 EMERGENCY_ACTIVE` or `409 TRANSITION_IN_PROGRESS`.

### Invariant Enforcement Layers (Defense-in-Depth)
1. **API Layer:** Strict `zod` schemas (`.strict()`) reject any payload containing raw `signals`, `state`, or `color` keys (`400 VALIDATION_ERROR`).
2. **Domain Layer:** `signals.ts` derives signals solely from `(phase_state, current_phase)`; `assertSafe()` checks INV-1 and INV-2 after every `step()`, forcing `DEGRADED / FAIL_SAFE` and auditing `SAFETY_INVARIANT_VIOLATION_PREVENTED` if an illegal state is ever produced.
3. **Controller Adapter:** `SimulatedPlcController.send()` runs a hardware conflict check blocking conflicting greens or any `GREEN` command when the last confirmed state was not `ALL_RED`.
4. **Tests:** Unit transition-matrix tests + `fast-check` property tests across random input sequences.

### High-Latency Databases (e.g. a far-away Supabase region)
Every actor step is a full round-trip transaction, so database RTT directly sets how long one step takes. Two things keep a slow database from backing up the mailbox:
- **Tick coalescing:** at most one 1 Hz `TICK` waits in a junction's mailbox at a time; further ticks join it instead of piling up behind a slow step (`JunctionActor.enqueueTick`).
- **No-op ticks skip the write:** a `TICK` that produces no effects, no audit rows and no state change does not run `UPDATE junction_state` (and does not bump `version`).

Controller commands time out `command_timeout_ms` after the phase was entered, and that deadline includes the database round-trips needed to persist and then process the ACK. The default is 3000 ms and it is configurable **per junction** in the range **500–10000 ms** (`timing.command_timeout_ms` via `POST /api/junctions` or `PATCH /api/junctions/:id`). A step issues around ten sequential queries (lock/load, presence, state update, audit insert, command lookups), so with a remote database at ~150 ms RTT a single step can take on the order of ~2 s; raise `command_timeout_ms` accordingly so normal ACKs are not mistaken for `COMMAND_TIMEOUT` → `DEGRADED`.

### Scaling Notes
PostgreSQL row locks already guarantee correctness if multiple backend instances run simultaneously. True horizontal scaling would assign each junction a lease/shard owner so timers and in-memory actors live on one instance per junction without changing the domain engine.

---

## 2. Scheduling & State Machine

### Signal State Machine & Legal Transitions (INV-1, INV-2)
- Phases in the default 4-way layout are `NS` (`NORTH`, `SOUTH`) and `EW` (`EAST`, `WEST`). Only one phase may be `GREEN` or `YELLOW` at a time.
- Mandatory clearance constants: **`YELLOW_MS = 5000` (5 s)** and **`ALL_RED_MS = 2000` (2 s)** (fixed, non-configurable).
- Legal transitions:
  - `GREEN(c) → YELLOW(c)` (no pending controller command)
  - `YELLOW(c) → ALL_RED` (`now - phase_confirmed_at >= 5000 ms` and YELLOW ACKed)
  - `ALL_RED → GREEN(t)` (`now - phase_confirmed_at >= 2000 ms`, ALL_RED ACKed, `t` set, and `mode != DEGRADED`)
- **Gating Rule:** At most **one** in-flight controller command per junction (`pending_command_id`). Clearance timers start at `phase_confirmed_at` (controller ACK time), ensuring physical lights display YELLOW for ≥ 5 s and ALL_RED for ≥ 2 s.

### Deterministic Scoring Formula (SCH-1..3)
For each phase `p`, let `V(p)` be vehicles currently `PRESENT` in `p`'s directions excluding `EMERGENCY`:

```text
Q(p) = |V(p)|                                             // queue size
P(p) = Σ weight(v.vehicle_type) for v in V(p)             // TRUCK=3, FORKLIFT=2, EMPLOYEE_VEHICLE=1
W(p) = min(300, max over v in V(p) of (now − v.arrived_at) in seconds)   // longest wait, capped, 0 if empty
S(p) = starvation_bonus (1000) if Q(p) > 0 AND (now − last_green_end_at[p]) ≥ starvation_threshold_s (90 s)
       else 0                                              // a phase never green yet counts from junction start

score(p) = w_queue·Q + w_priority·P + w_wait·W + S
         = 10·Q + 5·P + 1·W + S                            // defaults
```

**Switch Decision (`AUTOMATIC` mode, `phase_state === GREEN`, no pending command):**
1. If `elapsed < min_green_s` (10 s) → hold.
2. Let `b` = highest-scoring competing phase (deterministic tie-break: first in `config.phases`). If `score(b) == 0` → hold.
3. If `S(b) > 0` → switch (`STARVATION_PROTECTION_TRIGGERED`).
4. If `elapsed >= max_green_s` (60 s) and `Q(b) > 0` → switch.
5. If `Q(current) == 0` and `Q(b) > 0` → switch (gap-out).
6. If `score(b) > score(current) + hysteresis (10)` → switch.
7. Otherwise hold.

### Emergency Preemption & Manual Override Policies
- **Mode Precedence:** `DEGRADED > EMERGENCY > MANUAL > AUTOMATIC`.
- **Emergency (EMG-1):** Bypasses `min_green_s`, never bypasses YELLOW/ALL_RED clearance. Multiple emergencies use a FIFO queue; exits to `AUTOMATIC` when all emergencies clear or after `emergency_timeout_s` (180 s). Blocked during `DEGRADED` (audited as `EMERGENCY_BLOCKED_DEGRADED`).
- **POL-1 (Conflicting Operator Commands):** Requests targeting a different phase while a transition is in progress (`YELLOW`, `ALL_RED`, or pending command) are rejected with `409 TRANSITION_IN_PROGRESS`. While stable in `MANUAL`, the latest valid command wins (`MANUAL_OVERRIDE_SUPERSEDED`); same-phase requests refresh `expires_at` (`MANUAL_OVERRIDE_REFRESHED`). Requests during `EMERGENCY` or `DEGRADED` return `409 EMERGENCY_ACTIVE` / `409 JUNCTION_DEGRADED`.
- **POL-2 (Emergency During Manual):** Emergency immediately preempts and **cancels** the manual override (`MANUAL_OVERRIDE_PREEMPTED`). After the emergency clears, the junction returns to `AUTOMATIC` rather than resuming a stale manual hold.
- **POL-3 (Manual Expiration):** Defaults to 300 s (max 900 s). A persisted `MANUAL_EXPIRY` timer returns the junction to `AUTOMATIC` (`MANUAL_OVERRIDE_EXPIRED`).

### DEGRADED / FAIL_SAFE & Operator Reset (INV-4)
Controller `NACK`, `OFFLINE`, `COMMAND_TIMEOUT` (3000 ms), or `reported_signals != desired_signals` (`STATE_DIVERGENCE`) transitions the junction to `DEGRADED` (`fail_safe = true`), safely stepping `GREEN → YELLOW → ALL_RED` without skipping YELLOW. Commands keep retrying every `command_timeout_ms`. A late ACK updates `actual_signals` and `controller_status` (`CONTROLLER_LATE_ACK`) but keeps `mode = DEGRADED`. Exiting `DEGRADED` requires an explicit `RETURN_TO_AUTOMATIC` command succeeding **only** when `controller_status === 'ONLINE'`, `desired_signals == actual_signals == ALL_RED`, and no command is pending.

---

## 3. Crash Recovery Protocol

### Persisted State & Outage Behaviour
`junctions`, `junction_state`, `vehicle_presence`, `telemetry_events`, `operator_commands`, `controller_commands`, and `audit_log` all persist in PostgreSQL inside schema `interlock`. Because every engine step is one atomic transaction and effects execute only after `COMMIT`, a crash never leaves half-committed state and a database outage causes transactions to roll back without issuing unpersisted signal commands (signals hold their last confirmed safe state).

### Database Outage Behaviour (Implemented)
- **API responses:** every endpoint returns `503 DATABASE_UNAVAILABLE` when PostgreSQL cannot be reached — writes through the actor/transaction path (nothing is committed, so clients can safely resend: telemetry dedupes by `event_id`, commands by `command_id`) and plain reads through the pool alike (the error handler maps raw connection errors to 503).
- **Health:** `GET /api/health` runs `SELECT 1`. If it fails it returns HTTP `503` with body `{ "status": "ok", "db": "down", "db_latency_ms": <ms spent on the failed check>, "uptime_s": <n>, "junctions": ["junction-a", …] }` (`junctions` lists the in-memory actors, so it is still populated). Healthy: `200 { "status": "ok", "db": "ok", … }` with the same fields.
- **Timer retries:** when a scheduled timer (phase clearance, `COMMAND_TIMEOUT`, manual expiry, emergency timeout) cannot be processed because of a transient database error (`DATABASE_UNAVAILABLE`, a raw connection error, or `CONCURRENT_MODIFICATION`), it is retried with exponential backoff — 500 ms, 1 s, 2 s, 4 s — for at most **5 attempts** (`transport/http/app.ts`). Other errors are logged and not retried.
- **1 Hz `TICK` fallback:** if a timer is lost (retries exhausted, or the process missed it), the next successful tick still enforces the **persisted** deadlines: a pending controller command times out once `phase_entered_at + command_timeout_ms` has passed (→ `COMMAND_TIMEOUT` → `DEGRADED`), an expired `manual.expires_at` returns the junction to `AUTOMATIC`, and an emergency older than `emergency_timeout_s` is timed out. Clearance (YELLOW 5 s / ALL_RED 2 s) is likewise re-checked from `phase_confirmed_at`.
- **Recovery audit:** the first transaction that succeeds after a `DATABASE_UNAVAILABLE` failure writes a `DATABASE_RECOVERED` audit row for that junction with `details.outage_ms`.

### Boot Recovery Sequence (`backend/src/application/recovery.ts` — Implemented)
Before HTTP starts listening, `recoverAllJunctions()` runs per junction:
1. Audits `SYSTEM_STARTED` and `RECOVERY_STARTED`.
2. Marks any `PENDING` controller command as `ABANDONED`.
3. Resets `actual_signals = UNKNOWN` and `controller_status = UNKNOWN`.
4. Enforces clearance without skipping warning phases:
   | Persisted `phase_state` | Recovery Action |
   |---|---|
   | `GREEN(c)` | Command `YELLOW(c)` → full 5 s → `ALL_RED` 2 s → resume |
   | `YELLOW(c)` | Restart `YELLOW(c)` for a full 5 s → `ALL_RED` 2 s → resume |
   | `ALL_RED` | Re-command `ALL_RED` for a full 2 s → resume |
5. Restores mode: expired `MANUAL` overrides return to `AUTOMATIC`; active `MANUAL` or `EMERGENCY` modes reschedule their expiry/timeout timers; `DEGRADED` remains `DEGRADED` until operator reset.
6. Audits `RECOVERY_COMPLETED` and starts the 1 Hz `TICK` loop.

### Implemented vs Designed Only
| Implemented (code + tests) | Designed only (not implemented) |
|---|---|
| Atomic per-step transactions; side effects only after `COMMIT` | Multi-instance operation with per-junction ownership **leases** / sharding (today: single instance; `FOR UPDATE` + version check only prevent corruption if a second instance runs by mistake) |
| Boot recovery (abandon pending commands, `UNKNOWN` actual signals, full YELLOW/ALL_RED re-clearance, mode restoration) — covered by the integration restart test | Handing timers/actors over to another instance on failure (no failover) |
| DB outage: 503 on every endpoint, health 503, timer retry with backoff, 1 Hz `TICK` deadline fallback, `DATABASE_RECOVERED` audit | Buffering/queueing writes during an outage (requests are rejected; clients resend) |
| Persisted deadlines re-enforced after restart or lost timers | Real PLC hardware fail-safe on comms loss (assumed to exist in the PLC; see §4 item 10) |

---

## 4. Assumptions / Questions / Requirement Issues

1. **INV-1 interpretation:** "NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously" is read as two conflicting **axes** (generalized as "only one phase green at a time" so other junction layouts work).
2. **Telemetry payload additions:** `junction_id`, `direction`, and `event_type` were added because queues are per junction and per direction.
3. **`sequence_no` scope:** Assumed monotonic per `(junction_id, vehicle_id)`, isolated in `domain/telemetry.ts`.
4. **CLEARED before ARRIVED:** Stored as a `CLEARED` tombstone so late `ARRIVED` events with lower sequence numbers are ignored (`stale_ignored`), preventing phantom vehicles and negative queues.
5. **AGVs:** Mapped to `FORKLIFT` (material-handling class) to keep the required `vehicle_type` enum exact.
6. **EMERGENCY vehicles:** Excluded from scoring weights and always preempt via FIFO emergency queue.
7. **Clearance timers start at controller ACK** (`phase_confirmed_at`), guaranteeing physical light durations.
8. **YELLOW 5 s / ALL_RED 2 s are fixed constants**, not configurable per junction.
9. **"DEGRADED / FAIL_SAFE"** is modeled as `mode = DEGRADED` with `fail_safe = true` and `ALL_RED` target; recovery requires explicit operator `RETURN_TO_AUTOMATIC`.
10. **Entering DEGRADED from GREEN still passes through YELLOW** before `ALL_RED`. On comms loss, a real PLC is assumed to have a hardware fail-safe.
11. **Emergency during DEGRADED** gets no green (`EMERGENCY_BLOCKED_DEGRADED`); operator directs traffic manually.
12. **Emergency during MANUAL** cancels the manual override rather than suspending it (`POL-2`).
13. **Conflicting operator commands** follow `POL-1`; `operator_id` is trusted input (operator auth/RBAC is a future step).
14. **Manual override expiry** defaults to 300 s (max 900 s).
15. **Default timings** (`min_green_s=10`, `max_green_s=60`, `starvation_threshold_s=90`, `command_timeout_ms=3000`, `emergency_timeout_s=180`) are configurable per junction.
16. **Rest-in-green:** With no demand, the first configured phase rests in green.
17. **Delayed ACK** is simulated non-blocking via `delay_ms` on `POST /api/controller/ack`.
18. **Single backend instance** owns in-memory actors/timers; PostgreSQL `FOR UPDATE` prevents corruption across accidental multiple instances.
18a. **Supabase is used purely as managed PostgreSQL** via `pg`, with private schema `interlock` and RLS enabled (no policies) so the Data API cannot mutate state.
18b. **Database outage:** Consistency is chosen over availability; commands are never sent unless committed.
19. **Event `timestamp`** is clamped to `min(event.timestamp, server_now)`; timestamps > 5 min in the future are rejected (`422 TIMESTAMP_IN_FUTURE`).
20. **Duplicate `event_id` with a different payload** returns `409 EVENT_ID_CONFLICT`. `event_id` and `command_id` are globally unique (not per junction): the same `event_id` sent to two junctions concurrently is applied once (the other gets `409 EVENT_ID_CONFLICT`), and a client `command_id` already used on another junction returns `409 COMMAND_ID_CONFLICT` instead of replaying the other junction's result.
21. **MQTT** (bonus) is implemented as an opt-in telemetry transport alongside REST; operator commands and controller ACKs stay REST-only, since they are operator/test actions rather than sensor traffic.
22. **Frontend framework — Angular instead of React/Next.js/Vue:** the brief asks for "React/Next.js/Vue or similar". Angular is a mainstream SPA framework in the same class, so it is read as satisfying "or similar". It was chosen for built-in signals + RxJS (state management and SSE streams without extra libraries), typed Reactive Forms for the create-junction form, and a functional HTTP interceptor for consistent error handling. The console uses standalone components, `OnPush`, and zoneless change detection. Installed version: Angular 21 (the spec mentions 22; 21 was the current CLI release at build time).

Open questions for evaluators: exact scope of `sequence_no`; whether emergencies should override `DEGRADED` when comms are only slow; PLC hardware fail-safe behavior on comms loss; and operator authentication requirements.

---

## 5. Implementation Status & Next Steps

| ID | Feature | Status | Notes |
|---|---|---|---|
| ARCH-1..5 | Layered architecture, REST, Postgres, PLC sim, multi-junction | ✅ Completed | Pure `domain/` enforced by ESLint |
| ARCH-1B | MQTT adapter | ✅ Completed (bonus) | Opt-in via `MQTT_URL`; telemetry in, results/state/audit out; integration-tested with an in-process broker |
| INV-1..4 | No conflicting greens, 5s/2s clearance, intents only, desired vs actual | ✅ Completed | Tested in unit + `fast-check` property tests |
| TEL-1..6 | Validation, dedupe, conflict 409, out-of-order tombstones, queue ≥ 0 | ✅ Completed | Single & batch ingestion |
| SCH-1..4 | Deterministic scoring, starvation, hysteresis, non-blocking timers | ✅ Completed | Verified with `FakeClock` |
| EMG-1, MAN-1..2, POL-1..3 | Emergency preemption, manual overrides, conflict/expiry policies | ✅ Completed | Audited & documented |
| CON-1..2, CTL-1, AUD-1, JUN-1 | Actor mailbox, `FOR UPDATE`, controller ACK/NACK/OFFLINE/delay, immutable audit, dynamic junctions | ✅ Completed | Triggers enforce append-only `audit_log` |
| REC-1..2 | Boot crash recovery & DB outage handling | ✅ Completed | Domain tests + integration suite (restart recovery, 50 concurrent requests) passing against a real PostgreSQL |
| UI-1..5 | Angular 21 standalone console: SVG intersection, controls, stress test, audit log (event-type multi-select, direction, mode, from/to filters), skeleton loading, per-button busy states, offline/rejection banners | ✅ Completed | Built & unit-tested (`ng test`); no browser E2E tests yet |
| DOC-1..6, SUB-1..3 | README, OpenAPI 3.0 + Swagger UI (`/api/docs`), Postman collection | ✅ Completed | Present in `docs/` |

**Next Steps:**
1. Verified from a clean clone: `npm install && npm run migrate && npm run seed && npm test` (local PostgreSQL) and the running app against Supabase. The Docker path (`docker compose up -d db`, Option B) uses standard images but was not run on the development machine (no Docker installed); it is the documented fallback for evaluators.
2. Optional enhancements: multi-instance junction lease coordination, operator JWT/RBAC authentication, MQTT broker auth/TLS hardening, Prometheus metrics, and Playwright E2E tests.

---

## 6. AI / Tool Usage

### Tools
- `PROJECT_SPEC.md` — specification analysis and architecture design used as the build contract.
- **Antigravity coding agent (Gemini 4 Hydrogen)** — first implementation: scaffolded the monorepo, implemented the pure domain engine, PostgreSQL repositories, actor/timer orchestration, Express REST + SSE endpoints, Angular 21 standalone operator console, unit/property tests, OpenAPI spec, Postman collection, and documentation.
- **Claude Code (Anthropic)** — used afterwards on the same codebase for:
  - **Spec-compliance audits** of the backend, frontend and docs against `PROJECT_SPEC.md`.
  - **Bug fixes** (most have regression tests in `backend/tests/domain/fixes.test.ts` or the integration suites):
    - Max-green switch bouncing back to the old phase instead of going GREEN on the target.
    - Same-phase emergencies: while one phase is green for an emergency, a later emergency vehicle in that same phase (queued behind a conflicting one) is now served in the same green instead of the junction switching away first.
    - A lost `COMMAND_TIMEOUT` timer never firing: added the 1 Hz `TICK` fallback that enforces the persisted deadline, plus timer retry with backoff on DB errors.
    - The invariant guard blocking the legitimate `YELLOW → ALL_RED` step after a command timeout (via timer and via tick).
    - Tick backlog on a high-latency database: tick coalescing and skipping writes for no-op ticks.
    - Publishing (SSE/MQTT, controller sends) strictly after `COMMIT`, including early-return/conflict paths.
    - Concurrent `POST /api/junctions` race returning 500 instead of `409 JUNCTION_ALREADY_EXISTS`.
    - Mapping an exhausted optimistic-version retry to `409 CONCURRENT_MODIFICATION`.
    - A safety-guard rejection during telemetry/controller handling was rolled back (or recorded as an accepted event); the forced DEGRADED state and audit are now committed and the event is left un-deduped so a retry is applied.
    - Cross-junction `event_id`/`command_id` races: the atomic `INSERT … ON CONFLICT DO NOTHING RETURNING` result is now checked (§11.3), so an ID is applied once (`409 EVENT_ID_CONFLICT` / `409 COMMAND_ID_CONFLICT`).
    - Invalid-phase/direction manual requests are now audited as `MANUAL_OVERRIDE_REJECTED` (POL-1 rule 6); database connection failures on read endpoints now return `503` instead of `500`.
    - Delayed ACKs without `command_id` binding to whatever command was pending when they fired; they now bind to the command pending at request time, so a 5 s delayed ACK is correctly a late ACK.
    - Heartbeats (`ACK` with no pending command) whose `reported_signals` differ from `desired_signals` now enter `DEGRADED` (`STATE_DIVERGENCE`).
  - **Frontend features:** audit log event-type multi-select and from/to filters, loading skeletons, per-button busy states, plain-language DEGRADED / offline banners.
  - **MQTT adapter** (ARCH-1B) and its integration suite.
  - **Running the integration suites** against a real PostgreSQL and fixing what they exposed; updating README, OpenAPI and Postman docs to match the code.

### My own work
I directed the AI tools and made the decisions; most of the code was generated by them (see above). What I did myself:

- **Requirements and scope:** used `PROJECT_SPEC.md` as the build contract and checked every step against it. I asked for repeated spec-compliance audits and decided what to fix. I chose to implement the optional MQTT bonus and to keep Docker as a database fallback only (as the spec asks), rather than containerizing the whole app.
- **Database setup:** created and configured the Supabase project (region `ap-southeast-2`), set up the session-pooler connection and `backend/.env`, reset the database password when the first connection failed, and ran the migrations and seed against it.
- **Manual testing in the UI:** ran the full stack (`npm run dev`) and exercised the operator console by hand, including sending NACKs from the controller panel (which put Junction A into `DEGRADED`) and recovering it with AUTO + "Reset from DEGRADED".
- **Problems I found by using the app:**
  - The DEGRADED banner was always visible and too technical. I asked for plain wording that still matches the spec, which led to the current banner text and next-step hints.
  - Signals stayed all-red with no green. Investigating this showed that Supabase's round-trip latency (~150 ms, ~2 s per step) was exceeding the command timeout, so Junction A's `command_timeout_ms` was raised to 10 s, and tick coalescing / no-op tick skipping were added (README §1, "High-Latency Databases").
  - Asked how the YELLOW/GREEN cycle is supposed to look, to check the behaviour against the spec's state machine.
- **Review and release:** reviewed the audit findings before having them fixed, kept `.env` and `PROJECT_SPEC.md` out of git, and asked for the milestone commits.

### How AI output was verified
- `npm --prefix backend run build` (`tsc`) and `npm --prefix backend run lint` (ESLint, including the domain-isolation `no-restricted-imports` rule).
- **Backend: 14 test files, 62 tests, all passing.**
  - Domain (`backend/tests/domain/`, 10 files, no DB): transition matrix, state machine timing with `FakeClock`, scoring (incl. max-green and tie-break), telemetry ordering, emergency (every row of the §9.2 table), manual (incl. audited rejections), controller (NACK, heartbeat in DEGRADED), 200 randomized `fast-check` sequences, and `fixes.test.ts` regression tests for the bugs listed above.
  - HTTP validation (`backend/tests/http/validation.test.ts`, no DB).
  - Integration (`backend/tests/integration/api.test.ts`, `api-extra.test.ts`, `mqtt.test.ts`): run against a real PostgreSQL 17 instance (embedded), passing — telemetry dedupe/conflict/out-of-order/404/422, INV-3 rejection and < 200 ms response, controller ACK/NACK/OFFLINE/delayed flow, history filters + `before_id` pagination, Junction B creation/independence and audit immutability, cross-junction `event_id`/`command_id` races, concurrent load (each event recorded exactly once, no conflicting greens), restart recovery, and MQTT ingestion/redelivery/mismatch/404.
- **Frontend: 8 spec files, 37 tests, all passing** (`npm --prefix frontend run test -- --watch=false`, Vitest via `ng test`), plus `ng build`.
- Manual review of the domain modules against the invariants and of the docs against the route/schema code.

### Where AI was wrong / what was corrected
- **Integration test timing assumption:** a generated test assumed `junction-a` was already GREEN ~350 ms after boot and immediately requested a manual green for another phase. In reality startup runs a full ALL_RED (2 s) first, so the request was correctly rejected with `409 TRANSITION_IN_PROGRESS`; the test now waits for a settled GREEN (`waitForSettledGreen`).
- **Same-phase emergencies:** an AI audit initially claimed emergencies for the already-served phase were handled; a regression test showed that a later emergency vehicle in the already-green phase, queued behind a conflicting emergency, made the junction switch away before serving it; this was fixed (`fixes.test.ts`).
- **Formatting churn:** a Prettier run switched quote style across files, producing a noisy diff unrelated to the task; it had to be corrected.
- **Stale documentation:** this README previously said the integration suite had never been run and gave outdated test counts, and the local Docker example pointed `DATABASE_URL_TEST` at the dev database (which the tests wipe). These were corrected.
- **Domain issues caught by unit tests during the first build:** `RETURN_TO_AUTOMATIC` from `DEGRADED` had to pass through `ALL_RED` before `GREEN`, and `decideNextPhase` auto-triggered immediately after telemetry ingestion.

---

## Contributors

| Contributor | Role |
|---|---|
| **Sajiboahid007** (author) | Project owner: requirements and scope, Supabase setup, manual testing, review of all changes, and submission (see §6, "My own work"). |
| **Claude Code** (Anthropic, Claude Opus 5.5) | AI pair programmer: spec-compliance audits, bug fixes, MQTT adapter, frontend features, tests, and documentation (see §6, "Tools"). |
| **Antigravity coding agent** (Gemini 4 Hydrogen) | First implementation of the backend, frontend, tests and docs (see §6, "Tools"). |

Commits made with Claude Code carry a `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` trailer, so GitHub lists Claude as a co-author on them.
