import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ConnectionService } from '../core/services/connection.service';
import { LiveJunctionService } from '../core/services/live-junction.service';
import { ErrorBannerComponent } from './error-banner.component';

describe('ErrorBannerComponent (UI-4e)', () => {
  const snapshot = signal<unknown>(null);
  const online = signal(true);
  const dbStatus = signal<'ok' | 'down'>('ok');

  beforeEach(() => {
    online.set(true);
    dbStatus.set('ok');
  });

  function setup(snap: Record<string, unknown>) {
    snapshot.set(snap);
    TestBed.configureTestingModule({
      providers: [
        { provide: LiveJunctionService, useValue: { snapshot, connection: () => 'sse' } },
        { provide: ConnectionService, useValue: { online, dbStatus } },
      ],
    });
    const fixture = TestBed.createComponent(ErrorBannerComponent);
    fixture.detectChanges();
    return { cmp: fixture.componentInstance, el: fixture.nativeElement as HTMLElement };
  }

  const degraded = (over: Record<string, unknown> = {}, controller: Record<string, unknown> = {}) => ({
    mode: 'DEGRADED',
    phase_state: 'ALL_RED',
    degraded_reason: 'COMMAND_TIMEOUT',
    emergency: null,
    controller: { status: 'ONLINE', ack_mode: 'AUTO', pending_command: null, ...controller },
    ...over,
  });

  it('shows nothing outside DEGRADED', () => {
    const { el } = setup({ ...degraded(), mode: 'AUTOMATIC' });
    expect(el.textContent).not.toContain('Safety stop');
  });

  it('explains the reason in plain words and keeps the reason code', () => {
    const { el } = setup(degraded());
    expect(el.textContent).toContain('Safety stop — all lights red');
    expect(el.textContent).toContain('did not answer in time');
    expect(el.textContent).toContain('COMMAND_TIMEOUT');
  });

  it('tells the operator to bring an offline PLC back first', () => {
    const { cmp } = setup(degraded({}, { status: 'OFFLINE', ack_mode: 'MANUAL' }));
    expect(cmp.nextStep()).toContain('click AUTO');
  });

  it('asks to wait while a command is pending in AUTO mode', () => {
    const { cmp } = setup(degraded({}, { pending_command: { command_id: 'x' } }));
    expect(cmp.nextStep()).toContain('Wait');
  });

  it('says to reset once safe', () => {
    const { cmp } = setup(degraded());
    expect(cmp.nextStep()).toContain('Reset from DEGRADED');
  });

  it('reminds to switch the PLC to AUTO before resetting in MANUAL ack mode', () => {
    const { cmp } = setup(degraded({}, { ack_mode: 'MANUAL' }));
    expect(cmp.nextStep()).toContain('Click AUTO');
    expect(cmp.nextStep()).toContain('Reset from DEGRADED');
  });

  it('shows the emergency alert during DEGRADED', () => {
    const { el } = setup(degraded({ emergency: { queue: [{ vehicle_id: 'AMB-1' }] } }));
    expect(el.textContent).toContain('Emergency vehicle is waiting');
  });

  it('says the database is not responding when health reports db down', () => {
    online.set(false);
    dbStatus.set('down');
    const { el } = setup({ ...degraded(), mode: 'AUTOMATIC' });
    expect(el.textContent).toContain('Database not responding');
    expect(el.textContent).not.toContain("Can't reach the server");
  });

  it('says the backend is offline when the server is unreachable', () => {
    online.set(false);
    const { el } = setup({ ...degraded(), mode: 'AUTOMATIC' });
    expect(el.textContent).toContain("Can't reach the server");
  });
});
