-- Factory Floor Traffic & Bay Interlock System
-- Schema: interlock (private, not exposed over Supabase Data API)

CREATE SCHEMA IF NOT EXISTS interlock;
SET search_path TO interlock;

CREATE TABLE IF NOT EXISTS interlock.schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS interlock.junctions (
  id          TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{2,40}$'),
  name        TEXT NOT NULL,
  config      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS interlock.junction_state (
  junction_id           TEXT PRIMARY KEY REFERENCES interlock.junctions(id) ON DELETE RESTRICT,
  mode                  TEXT NOT NULL CHECK (mode IN ('AUTOMATIC','MANUAL','EMERGENCY','DEGRADED')),
  phase_state           TEXT NOT NULL CHECK (phase_state IN ('GREEN','YELLOW','ALL_RED')),
  current_phase         TEXT,
  target_phase          TEXT,
  desired_signals       JSONB NOT NULL,
  actual_signals        JSONB NOT NULL,
  fail_safe             BOOLEAN NOT NULL DEFAULT false,
  phase_entered_at      TIMESTAMPTZ,
  phase_confirmed_at    TIMESTAMPTZ,
  last_green_end        JSONB NOT NULL DEFAULT '{}'::jsonb,
  pending_command_id    TEXT,
  controller_status     TEXT NOT NULL CHECK (controller_status IN ('ONLINE','OFFLINE','UNKNOWN')),
  manual                JSONB,
  emergency             JSONB,
  degraded_reason       TEXT,
  sim_ack_mode          TEXT NOT NULL DEFAULT 'AUTO' CHECK (sim_ack_mode IN ('AUTO','MANUAL')),
  sim_auto_ack_delay_ms INTEGER NOT NULL DEFAULT 200,
  version               BIGINT NOT NULL DEFAULT 0,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS interlock.vehicle_presence (
  junction_id      TEXT NOT NULL REFERENCES interlock.junctions(id),
  vehicle_id       TEXT NOT NULL,
  direction        TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
  vehicle_type     TEXT NOT NULL CHECK (vehicle_type IN ('EMERGENCY','TRUCK','FORKLIFT','EMPLOYEE_VEHICLE')),
  status           TEXT NOT NULL CHECK (status IN ('PRESENT','CLEARED')),
  last_sequence_no BIGINT NOT NULL CHECK (last_sequence_no >= 0),
  arrived_at       TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (junction_id, vehicle_id)
);
CREATE INDEX IF NOT EXISTS idx_presence_queue
  ON interlock.vehicle_presence (junction_id, status, direction);

CREATE TABLE IF NOT EXISTS interlock.telemetry_events (
  event_id     TEXT PRIMARY KEY,
  junction_id  TEXT NOT NULL REFERENCES interlock.junctions(id),
  payload      JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('ACCEPTED','STALE_IGNORED')),
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS interlock.operator_commands (
  command_id  TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES interlock.junctions(id),
  type        TEXT NOT NULL,
  payload     JSONB NOT NULL,
  result      JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS interlock.controller_commands (
  command_id       TEXT PRIMARY KEY,
  junction_id      TEXT NOT NULL REFERENCES interlock.junctions(id),
  signals          JSONB NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PENDING','ACKED','NACKED','TIMED_OUT','FAILED_OFFLINE','ABANDONED')),
  issued_at        TIMESTAMPTZ NOT NULL,
  timeout_at       TIMESTAMPTZ NOT NULL,
  resolved_at      TIMESTAMPTZ,
  response         TEXT,
  reported_signals JSONB,
  late_ack_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cmd_pending
  ON interlock.controller_commands (junction_id, status);

CREATE TABLE IF NOT EXISTS interlock.audit_log (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  junction_id    TEXT NOT NULL REFERENCES interlock.junctions(id),
  ts             TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_type     TEXT NOT NULL,
  direction      TEXT,
  mode           TEXT NOT NULL,
  phase_state    TEXT,
  from_state     JSONB,
  to_state       JSONB,
  actor          TEXT NOT NULL,
  correlation_id TEXT,
  details        JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_filter
  ON interlock.audit_log (junction_id, event_type, direction, mode, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_ts
  ON interlock.audit_log (junction_id, ts DESC);

-- Immutability (AUD-1): append-only enforced inside PostgreSQL
CREATE OR REPLACE FUNCTION interlock.audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (% not allowed)', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS audit_no_update ON interlock.audit_log;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON interlock.audit_log
  FOR EACH ROW EXECUTE FUNCTION interlock.audit_log_immutable();

DROP TRIGGER IF EXISTS audit_no_delete ON interlock.audit_log;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON interlock.audit_log
  FOR EACH ROW EXECUTE FUNCTION interlock.audit_log_immutable();

DROP TRIGGER IF EXISTS audit_no_truncate ON interlock.audit_log;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON interlock.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION interlock.audit_log_immutable();

-- Supabase hardening: lock down Data API roles
ALTER TABLE interlock.junctions           ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.junction_state      ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.vehicle_presence    ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.telemetry_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.operator_commands   ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.controller_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.audit_log           ENABLE ROW LEVEL SECURITY;
ALTER TABLE interlock.schema_migrations   ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  REVOKE ALL ON SCHEMA interlock FROM anon, authenticated;
  REVOKE ALL ON ALL TABLES IN SCHEMA interlock FROM anon, authenticated;
EXCEPTION
  WHEN undefined_object THEN NULL;
END $$;
