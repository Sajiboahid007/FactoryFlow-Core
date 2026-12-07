import { TestBed } from '@angular/core/testing';
import { SignalHeadComponent } from './signal-head.component';

describe('SignalHeadComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SignalHeadComponent],
    }).compileComponents();
  });

  it('renders desired vs actual and shows OUT OF SYNC when they diverge', () => {
    const fixture = TestBed.createComponent(SignalHeadComponent);
    fixture.componentRef.setInput('direction', 'NORTH');
    fixture.componentRef.setInput('desired', 'GREEN');
    fixture.componentRef.setInput('actual', 'RED');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('NORTH');
    expect(el.textContent).toContain('OUT OF SYNC');
  });

  it('does not show OUT OF SYNC when desired equals actual', () => {
    const fixture = TestBed.createComponent(SignalHeadComponent);
    fixture.componentRef.setInput('direction', 'EAST');
    fixture.componentRef.setInput('desired', 'RED');
    fixture.componentRef.setInput('actual', 'RED');
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).not.toContain('OUT OF SYNC');
  });
});
