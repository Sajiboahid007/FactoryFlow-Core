import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';
import {
  AbstractControl,
  FormBuilder,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { Router } from '@angular/router';
import { ApiHttpError } from '../../core/interceptors/error.interceptor';
import { Direction, PhaseConfig } from '../../core/models/api.models';
import { ApiService } from '../../core/services/api.service';
import { NotificationService } from '../../core/services/notification.service';
import { SpinnerComponent } from '../../shared/spinner.component';

type TimingField =
  | 'min_green_s'
  | 'max_green_s'
  | 'starvation_threshold_s'
  | 'command_timeout_ms'
  | 'manual_default_duration_s'
  | 'manual_max_duration_s'
  | 'emergency_timeout_s';
type FormField = 'name' | 'id' | TimingField;

/** How the selected directions are grouped into signal phases. */
export type PhasePreset = 'axis' | 'single' | 'tee';

export const PHASE_PRESETS: ReadonlyArray<{ value: PhasePreset; label: string }> = [
  { value: 'axis', label: '4-way: N+S / E+W (default)' },
  { value: 'single', label: 'One direction at a time (N / S / E / W)' },
  { value: 'tee', label: '3-way T: through road / side road' },
];

interface AdvancedTimingField {
  key: Exclude<TimingField, 'min_green_s' | 'max_green_s'>;
  label: string;
  min: number;
  max: number;
}

/** Bounds mirror the backend TimingPartialSchema; defaults mirror DEFAULT_TIMING. */
const ADVANCED_TIMING_FIELDS: AdvancedTimingField[] = [
  { key: 'starvation_threshold_s', label: 'Starvation threshold (s)', min: 30, max: 600 },
  { key: 'command_timeout_ms', label: 'PLC command timeout (ms)', min: 500, max: 10_000 },
  { key: 'manual_default_duration_s', label: 'Manual default (s)', min: 10, max: 900 },
  { key: 'manual_max_duration_s', label: 'Manual max (s)', min: 10, max: 900 },
  { key: 'emergency_timeout_s', label: 'Emergency timeout (s)', min: 10, max: 600 },
];

const TIMING_FIELDS: readonly TimingField[] = [
  'min_green_s',
  'max_green_s',
  ...ADVANCED_TIMING_FIELDS.map((f) => f.key),
];

interface ValidationIssue {
  path?: string;
  message?: string;
}

const DIRECTION_ORDER: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
const OPPOSITE_PAIRS: Array<[Direction, Direction]> = [
  ['NORTH', 'SOUTH'],
  ['EAST', 'WEST'],
];

/**
 * Groups the selected directions into phases for a preset. The backend requires
 * >= 2 phases and every configured direction in exactly one phase; presets that
 * can't satisfy that for the given directions return fewer than 2 phases (or [])
 * and are reported by {@link phasePresetError}.
 */
export function buildPhases(dirs: Direction[], preset: PhasePreset = 'axis'): PhaseConfig[] {
  const ordered = DIRECTION_ORDER.filter((d) => dirs.includes(d));
  switch (preset) {
    case 'single':
      return ordered.map((d) => ({ id: d.charAt(0), directions: [d] }));
    case 'tee': {
      if (ordered.length !== 3) return [];
      const through = OPPOSITE_PAIRS.find(([a, b]) => ordered.includes(a) && ordered.includes(b));
      if (!through) return [];
      const side = ordered.filter((d) => !through.includes(d));
      return [
        { id: 'MAIN', directions: [...through] },
        { id: 'SIDE', directions: side },
      ];
    }
    case 'axis':
    default: {
      const ns = ordered.filter((d) => d === 'NORTH' || d === 'SOUTH');
      const ew = ordered.filter((d) => d === 'EAST' || d === 'WEST');
      return [
        ...(ns.length > 0 ? [{ id: 'NS', directions: ns }] : []),
        ...(ew.length > 0 ? [{ id: 'EW', directions: ew }] : []),
      ];
    }
  }
}

/** Client-side check mirroring the backend's junction config rules for a preset. */
export function phasePresetError(dirs: Direction[], preset: PhasePreset): string | null {
  if (dirs.length < 2) return 'Select at least 2 directions.';
  if (preset === 'tee' && dirs.length !== 3) {
    return 'The 3-way T preset needs exactly 3 directions.';
  }
  if (buildPhases(dirs, preset).length < 2) {
    switch (preset) {
      case 'tee':
        return 'The 3-way T preset needs a straight through road (North+South or East+West).';
      case 'axis':
        return 'A junction needs at least 2 signal phases: select at least one North/South and one East/West direction, or use "One direction at a time".';
      default:
        return 'A junction needs at least 2 signal phases.';
    }
  }
  return null;
}

/** Maps a backend issue path (e.g. "timing.min_green_s") to a form control. */
function issuePathToField(path: string): FormField | 'directions' | null {
  const head = path.split('.')[0];
  if (head === 'name' || head === 'id') return head;
  if (head === 'timing') {
    const key = path.split('.')[1] as TimingField;
    return TIMING_FIELDS.includes(key) ? key : null;
  }
  if (head === 'directions' || head === 'phases') return 'directions';
  return null;
}

/** Cross-field rules from backend validateJunctionConfig. */
function timingOrderValidator(group: AbstractControl): ValidationErrors | null {
  const errors: ValidationErrors = {};
  const min = group.get('min_green_s')?.value;
  const max = group.get('max_green_s')?.value;
  if (typeof min === 'number' && typeof max === 'number' && min > max) {
    errors['minGreaterThanMax'] = true;
  }
  const manualDefault = group.get('manual_default_duration_s')?.value;
  const manualMax = group.get('manual_max_duration_s')?.value;
  if (
    typeof manualDefault === 'number' &&
    typeof manualMax === 'number' &&
    manualDefault > manualMax
  ) {
    errors['manualDefaultGreaterThanMax'] = true;
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

@Component({
  selector: 'app-create-junction-dialog',
  standalone: true,
  imports: [ReactiveFormsModule, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="backdrop" (click)="closed.emit()">
      <div class="dialog" (click)="$event.stopPropagation()" role="dialog" aria-modal="true" aria-label="Create Junction">
        <div class="dialog-header">
          <h3>Create New Junction</h3>
          <button type="button" class="close-btn" (click)="closed.emit()">×</button>
        </div>

        <form [formGroup]="form" (ngSubmit)="submit()">
          <label class="field">
            <span>Junction Name *</span>
            <input type="text" formControlName="name" placeholder="e.g. Junction B" />
            @if (form.controls.name.hasError('server')) {
              <small class="err">{{ form.controls.name.getError('server') }}</small>
            } @else if (form.controls.name.touched && form.controls.name.invalid) {
              <small class="err">Name is required (1–80 chars).</small>
            }
          </label>

          <label class="field">
            <span>Slug ID (optional)</span>
            <input type="text" formControlName="id" placeholder="e.g. junction-b" />
            @if (form.controls.id.hasError('server')) {
              <small class="err">{{ form.controls.id.getError('server') }}</small>
            } @else if (form.controls.id.touched && form.controls.id.invalid) {
              <small class="err">Must match ^[a-z0-9-]&#123;2,40&#125;$</small>
            }
          </label>

          <div class="field">
            <span>Directions (min 2)</span>
            <div class="checkbox-row">
              @for (dir of allDirections; track dir) {
                <label class="chk">
                  <input
                    type="checkbox"
                    [checked]="selectedDirs().includes(dir)"
                    (change)="toggleDir(dir)"
                  />
                  {{ dir }}
                </label>
              }
            </div>
          </div>

          <label class="field">
            <span>Phase preset</span>
            <select (change)="setPreset($any($event.target).value)">
              @for (p of presets; track p.value) {
                <option [value]="p.value" [selected]="p.value === preset()">{{ p.label }}</option>
              }
            </select>
            @if (directionsError(); as dirErr) {
              <small class="err">{{ dirErr }}</small>
            } @else if (serverDirectionsError(); as srvDirErr) {
              <small class="err">{{ srvDirErr }}</small>
            } @else {
              <small class="hint">
                Phases:
                @for (ph of phases(); track ph.id; let last = $last) {
                  <b>{{ ph.id }}</b> ({{ ph.directions.join('+') }}){{ last ? '' : ' / ' }}
                }
              </small>
            }
          </label>

          <div class="row-2">
            <label class="field">
              <span>Min Green (s)</span>
              <input type="number" formControlName="min_green_s" min="5" max="120" />
            </label>
            <label class="field">
              <span>Max Green (s)</span>
              <input type="number" formControlName="max_green_s" min="5" max="300" />
            </label>
          </div>
          @if (form.controls.min_green_s.hasError('server')) {
            <small class="err">Min green: {{ form.controls.min_green_s.getError('server') }}</small>
          } @else if (form.controls.min_green_s.invalid) {
            <small class="err">Min green must be between 5 and 120 s.</small>
          }
          @if (form.controls.max_green_s.hasError('server')) {
            <small class="err">Max green: {{ form.controls.max_green_s.getError('server') }}</small>
          } @else if (form.controls.max_green_s.invalid) {
            <small class="err">Max green must be between 5 and 300 s.</small>
          }
          @if (form.hasError('minGreaterThanMax')) {
            <small class="err">min_green_s must be ≤ max_green_s.</small>
          }

          <details class="advanced" [open]="advancedHasError()">
            <summary>Advanced timing</summary>
            <div class="row-2">
              @for (f of advancedFields; track f.key) {
                <label class="field">
                  <span>{{ f.label }}</span>
                  <input type="number" [formControlName]="f.key" [min]="f.min" [max]="f.max" />
                  @if (form.controls[f.key].hasError('server')) {
                    <small class="err">{{ form.controls[f.key].getError('server') }}</small>
                  } @else if (form.controls[f.key].invalid) {
                    <small class="err">{{ f.min }}–{{ f.max }}</small>
                  }
                </label>
              }
            </div>
            @if (form.hasError('manualDefaultGreaterThanMax')) {
              <small class="err">manual_default_duration_s must be ≤ manual_max_duration_s.</small>
            }
          </details>

          @if (serverError()) {
            <div class="server-err">
              {{ serverError() }}
              @if (serverIssues().length > 0) {
                <ul>
                  @for (issue of serverIssues(); track $index) {
                    <li>{{ issue }}</li>
                  }
                </ul>
              }
            </div>
          }

          <div class="actions">
            <button type="button" class="btn-secondary" (click)="closed.emit()">Cancel</button>
            <button type="submit" class="btn-primary" [disabled]="submitting() || form.invalid || directionsError() !== null">
              @if (submitting()) { <app-spinner /> } Create Junction
            </button>
          </div>
        </form>
      </div>
    </div>
  `,
  styles: `
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.78);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1000;
      padding: 1rem;
    }
    .dialog {
      width: 100%;
      max-width: 440px;
      max-height: calc(100vh - 2rem);
      overflow-y: auto;
      background: #111827;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 1.15rem;
      color: #f8fafc;
    }
    .dialog-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem; }
    .dialog-header h3 { margin: 0; font-size: 1rem; }
    .close-btn { background: transparent; border: none; color: #94a3b8; font-size: 1.25rem; cursor: pointer; }
    form { display: flex; flex-direction: column; gap: 0.75rem; }
    .field { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.82rem; }
    .field input[type="text"], .field input[type="number"], .field select {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.45rem 0.6rem;
      color: #f8fafc;
    }
    .checkbox-row { display: flex; gap: 0.75rem; flex-wrap: wrap; }
    .chk { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.8rem; }
    .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0.65rem; }
    .err, .server-err { color: #fca5a5; font-size: 0.76rem; }
    .hint { color: #94a3b8; font-size: 0.74rem; }
    .hint b { color: #e2e8f0; }
    .advanced { font-size: 0.82rem; }
    .advanced summary { cursor: pointer; color: #cbd5e1; margin-bottom: 0.5rem; }
    .server-err { background: rgba(220, 38, 38, 0.15); border: 1px solid #ef4444; padding: 0.45rem; border-radius: 6px; }
    .server-err ul { margin: 0.3rem 0 0; padding-left: 1.1rem; }
    .actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.4rem; }
    .btn-secondary, .btn-primary {
      padding: 0.45rem 0.85rem;
      border-radius: 6px;
      font-size: 0.84rem;
      cursor: pointer;
      border: 1px solid transparent;
    }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border-color: #475569; }
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
  `,
})
export class CreateJunctionDialogComponent {
  private readonly fb = inject(FormBuilder);
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  private readonly notifications = inject(NotificationService);

  readonly closed = output<void>();
  readonly created = output<string>();

  readonly allDirections: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
  readonly selectedDirs = signal<Direction[]>(['NORTH', 'SOUTH', 'EAST', 'WEST']);
  readonly submitting = signal(false);
  readonly serverError = signal<string | null>(null);
  /** Server validation issues that could not be attached to a specific field. */
  readonly serverIssues = signal<string[]>([]);
  readonly serverDirectionsError = signal<string | null>(null);

  readonly presets = PHASE_PRESETS;
  readonly advancedFields = ADVANCED_TIMING_FIELDS;
  readonly preset = signal<PhasePreset>('axis');

  readonly phases = computed(() => buildPhases(this.selectedDirs(), this.preset()));

  /** Client-side check mirroring the backend's junction config rules. */
  readonly directionsError = computed<string | null>(() =>
    phasePresetError(this.selectedDirs(), this.preset())
  );

  readonly form = this.fb.group(
    {
      name: ['', [Validators.required, Validators.maxLength(80)]],
      id: ['', [Validators.pattern(/^[a-z0-9-]{2,40}$/)]],
      min_green_s: [10, [Validators.required, Validators.min(5), Validators.max(120)]],
      max_green_s: [60, [Validators.required, Validators.min(5), Validators.max(300)]],
      starvation_threshold_s: [90, [Validators.required, Validators.min(30), Validators.max(600)]],
      command_timeout_ms: [3000, [Validators.required, Validators.min(500), Validators.max(10_000)]],
      manual_default_duration_s: [
        300,
        [Validators.required, Validators.min(10), Validators.max(900)],
      ],
      manual_max_duration_s: [900, [Validators.required, Validators.min(10), Validators.max(900)]],
      emergency_timeout_s: [180, [Validators.required, Validators.min(10), Validators.max(600)]],
    },
    { validators: timingOrderValidator }
  );

  /** Opens the "Advanced timing" section when something inside it needs attention. */
  advancedHasError(): boolean {
    return (
      this.form.hasError('manualDefaultGreaterThanMax') ||
      this.advancedFields.some((f) => this.form.controls[f.key].invalid)
    );
  }

  setPreset(value: string): void {
    if (PHASE_PRESETS.some((p) => p.value === value)) {
      this.preset.set(value as PhasePreset);
      this.serverDirectionsError.set(null);
    }
  }

  toggleDir(dir: Direction): void {
    this.selectedDirs.update((list) =>
      list.includes(dir) ? list.filter((d) => d !== dir) : [...list, dir]
    );
    this.serverDirectionsError.set(null);
  }

  submit(): void {
    if (this.form.invalid || this.directionsError() !== null || this.submitting()) {
      this.form.markAllAsTouched();
      return;
    }
    this.submitting.set(true);
    this.serverError.set(null);
    this.serverIssues.set([]);
    this.serverDirectionsError.set(null);

    const raw = this.form.getRawValue();
    const dirs = this.selectedDirs();
    const phases = this.phases();

    this.api
      .createJunction({
        ...(raw.id ? { id: raw.id.trim() } : {}),
        name: (raw.name ?? '').trim(),
        directions: dirs,
        phases,
        timing: {
          min_green_s: raw.min_green_s ?? 10,
          max_green_s: raw.max_green_s ?? 60,
          starvation_threshold_s: raw.starvation_threshold_s ?? 90,
          command_timeout_ms: raw.command_timeout_ms ?? 3000,
          manual_default_duration_s: raw.manual_default_duration_s ?? 300,
          manual_max_duration_s: raw.manual_max_duration_s ?? 900,
          emergency_timeout_s: raw.emergency_timeout_s ?? 180,
        },
      })
      .subscribe({
        next: (snap) => {
          this.submitting.set(false);
          this.notifications.show('success', 'Junction Created', `${snap.name} (${snap.id}) is active.`);
          this.created.emit(snap.id);
          void this.router.navigate(['/', snap.id]);
        },
        error: (err: unknown) => {
          this.submitting.set(false);
          if (err instanceof ApiHttpError) {
            this.applyServerError(err, !!raw.id);
          } else {
            this.serverError.set('Failed to create junction');
          }
        },
      });
  }

  private applyServerError(err: ApiHttpError, idProvided: boolean): void {
    const { code, message, details } = err.apiError;

    if (code === 'JUNCTION_ALREADY_EXISTS') {
      this.setFieldError(idProvided ? 'id' : 'name', message);
      this.serverError.set(`${code}: ${message}`);
      return;
    }

    const rawIssues = details?.['issues'];
    const issues: ValidationIssue[] = Array.isArray(rawIssues) ? rawIssues : [];
    const unmapped: string[] = [];
    for (const issue of issues) {
      const path = typeof issue?.path === 'string' ? issue.path : '';
      const msg = typeof issue?.message === 'string' ? issue.message : 'Invalid value';
      const field = issuePathToField(path);
      if (field === 'directions') {
        this.serverDirectionsError.set(msg);
      } else if (field) {
        this.setFieldError(field, msg);
      } else {
        unmapped.push(path ? `${path}: ${msg}` : msg);
      }
    }

    this.serverIssues.set(unmapped);
    this.serverError.set(`${code}: ${message}`);
  }

  private setFieldError(field: FormField, message: string): void {
    const control = this.form.controls[field];
    control.setErrors({ ...(control.errors ?? {}), server: message });
    control.markAsTouched();
  }
}
