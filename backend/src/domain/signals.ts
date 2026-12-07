import {
  ActualSignalMap,
  ALL_DIRECTIONS,
  Direction,
  JunctionConfig,
  PhaseConfig,
  PhaseState,
  SignalMap,
} from './types.js';
import { DomainError } from './errors.js';

export function buildAllRedSignals(config: Pick<JunctionConfig, 'directions'>): SignalMap {
  const map: SignalMap = {};
  for (const dir of config.directions) {
    map[dir] = 'RED';
  }
  return map;
}

export function buildUnknownActualSignals(
  config: Pick<JunctionConfig, 'directions'>
): ActualSignalMap {
  const map: ActualSignalMap = {};
  for (const dir of config.directions) {
    map[dir] = 'UNKNOWN';
  }
  return map;
}

export function buildSignalsForPhase(
  phaseState: PhaseState,
  currentPhase: string | null,
  config: Pick<JunctionConfig, 'directions' | 'phases'>
): SignalMap {
  const map = buildAllRedSignals(config);
  if (phaseState === 'ALL_RED' || !currentPhase) {
    return map;
  }

  const phase = config.phases.find((p) => p.id === currentPhase);
  if (!phase) {
    throw new DomainError('INVALID_PHASE', `Unknown phase "${currentPhase}"`, {
      phase: currentPhase,
    });
  }

  const color = phaseState === 'GREEN' ? 'GREEN' : 'YELLOW';
  for (const dir of phase.directions) {
    map[dir] = color;
  }
  return map;
}

export function findPhaseForDirection(
  direction: Direction,
  config: Pick<JunctionConfig, 'directions' | 'phases'>
): PhaseConfig | undefined {
  if (!config.directions.includes(direction)) {
    return undefined;
  }
  return config.phases.find((p) => p.directions.includes(direction));
}

export function signalsEqual(
  a: SignalMap | ActualSignalMap,
  b: SignalMap | ActualSignalMap,
  directions: readonly Direction[]
): boolean {
  for (const dir of directions) {
    if (a[dir] !== b[dir]) {
      return false;
    }
  }
  return true;
}

export function validateJunctionConfig(config: JunctionConfig): void {
  if (!/^[a-z0-9-]{2,40}$/.test(config.id)) {
    throw new DomainError('INVALID_CONFIG', 'Junction id must match ^[a-z0-9-]{2,40}$');
  }
  if (!config.name || config.name.trim().length === 0) {
    throw new DomainError('INVALID_CONFIG', 'Junction name is required');
  }
  if (config.directions.length < 2) {
    throw new DomainError('INVALID_CONFIG', 'At least 2 directions are required');
  }

  const dirSet = new Set<Direction>();
  for (const dir of config.directions) {
    if (!ALL_DIRECTIONS.includes(dir)) {
      throw new DomainError('INVALID_CONFIG', `Invalid direction "${dir}"`);
    }
    if (dirSet.has(dir)) {
      throw new DomainError('INVALID_CONFIG', `Duplicate direction "${dir}"`);
    }
    dirSet.add(dir);
  }

  if (config.phases.length < 2) {
    throw new DomainError('INVALID_CONFIG', 'At least 2 phases are required');
  }

  const phaseIds = new Set<string>();
  const assignedDirs = new Set<Direction>();
  for (const phase of config.phases) {
    if (!phase.id || phase.id.trim().length === 0) {
      throw new DomainError('INVALID_CONFIG', 'Phase id must be non-empty');
    }
    if (phaseIds.has(phase.id)) {
      throw new DomainError('INVALID_CONFIG', `Duplicate phase id "${phase.id}"`);
    }
    phaseIds.add(phase.id);

    if (phase.directions.length === 0) {
      throw new DomainError('INVALID_CONFIG', `Phase "${phase.id}" must contain at least one direction`);
    }
    for (const dir of phase.directions) {
      if (!dirSet.has(dir)) {
        throw new DomainError(
          'INVALID_CONFIG',
          `Phase "${phase.id}" references unconfigured direction "${dir}"`
        );
      }
      if (assignedDirs.has(dir)) {
        throw new DomainError(
          'INVALID_CONFIG',
          `Direction "${dir}" is assigned to multiple phases`
        );
      }
      assignedDirs.add(dir);
    }
  }

  if (assignedDirs.size !== dirSet.size) {
    throw new DomainError(
      'INVALID_CONFIG',
      'Every configured direction must belong to exactly one phase'
    );
  }

  if (config.timing.min_green_s > config.timing.max_green_s) {
    throw new DomainError('INVALID_CONFIG', 'min_green_s must be <= max_green_s');
  }
  if (config.timing.manual_default_duration_s > config.timing.manual_max_duration_s) {
    throw new DomainError(
      'INVALID_CONFIG',
      'manual_default_duration_s must be <= manual_max_duration_s'
    );
  }
}
