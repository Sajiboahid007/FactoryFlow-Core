import { Direction, PhaseConfig } from '../../core/models/api.models';
import { buildPhases, PhasePreset, phasePresetError } from './create-junction-dialog.component';

/** Mirrors backend validateJunctionConfig's phase rules. */
function isValidForBackend(dirs: Direction[], phases: PhaseConfig[]): boolean {
  if (dirs.length < 2 || phases.length < 2) return false;
  const ids = new Set(phases.map((p) => p.id));
  if (ids.size !== phases.length) return false;
  const assigned = new Set<Direction>();
  for (const phase of phases) {
    if (phase.directions.length === 0) return false;
    for (const d of phase.directions) {
      if (!dirs.includes(d) || assigned.has(d)) return false;
      assigned.add(d);
    }
  }
  return assigned.size === dirs.length;
}

describe('create junction phase presets', () => {
  const all: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

  it('defaults to N+S / E+W axis phases', () => {
    expect(buildPhases(all)).toEqual([
      { id: 'NS', directions: ['NORTH', 'SOUTH'] },
      { id: 'EW', directions: ['EAST', 'WEST'] },
    ]);
    expect(phasePresetError(all, 'axis')).toBeNull();
  });

  it('builds one phase per direction for the single preset', () => {
    const phases = buildPhases(all, 'single');
    expect(phases.map((p) => p.id)).toEqual(['N', 'S', 'E', 'W']);
    expect(isValidForBackend(all, phases)).toBe(true);
  });

  it('builds a through road + side road for a 3-way T', () => {
    const dirs: Direction[] = ['EAST', 'NORTH', 'WEST'];
    expect(buildPhases(dirs, 'tee')).toEqual([
      { id: 'MAIN', directions: ['EAST', 'WEST'] },
      { id: 'SIDE', directions: ['NORTH'] },
    ]);
    expect(phasePresetError(dirs, 'tee')).toBeNull();
  });

  it('rejects the T preset unless exactly 3 directions are ticked', () => {
    expect(phasePresetError(all, 'tee')).toContain('exactly 3');
    expect(phasePresetError(['NORTH', 'EAST'], 'tee')).toContain('exactly 3');
  });

  it('flags single-axis selections for the axis preset but allows them one-at-a-time', () => {
    const dirs: Direction[] = ['NORTH', 'SOUTH'];
    expect(phasePresetError(dirs, 'axis')).toContain('at least 2 signal phases');
    expect(phasePresetError(dirs, 'single')).toBeNull();
    expect(isValidForBackend(dirs, buildPhases(dirs, 'single'))).toBe(true);
  });

  it('produces backend-valid phases whenever no client error is reported', () => {
    const presets: PhasePreset[] = ['axis', 'single', 'tee'];
    // Every subset of the four directions.
    for (let mask = 0; mask < 16; mask++) {
      const dirs = all.filter((_, i) => mask & (1 << i));
      for (const preset of presets) {
        const valid = isValidForBackend(dirs, buildPhases(dirs, preset));
        expect(phasePresetError(dirs, preset) === null).toBe(valid);
      }
    }
  });
});
