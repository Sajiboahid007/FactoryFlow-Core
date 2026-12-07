export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | string = '2026-12-07T08:00:00.000Z') {
    this.currentMs = initial instanceof Date ? initial.getTime() : Date.parse(initial);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advance(ms: number): Date {
    this.currentMs += ms;
    return this.now();
  }
}
