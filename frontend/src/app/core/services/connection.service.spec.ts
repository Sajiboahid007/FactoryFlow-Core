import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { errorInterceptor } from '../interceptors/error.interceptor';
import { ConnectionService } from './connection.service';

describe('ConnectionService health check', () => {
  let connection: ConnectionService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    vi.useFakeTimers();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([errorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    connection = TestBed.inject(ConnectionService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    connection.markOnline();
    httpMock.verify();
    vi.useRealTimers();
  });

  it('treats a 503 health response as "server reachable, database down"', () => {
    connection.markOffline(false);
    vi.advanceTimersByTime(5000);

    httpMock
      .expectOne((r) => r.url.endsWith('/api/health'))
      .flush(
        { status: 'ok', db: 'down', db_latency_ms: 0, uptime_s: 1, junctions: [] },
        { status: 503, statusText: 'Service Unavailable' },
      );

    expect(connection.online()).toBe(false);
    expect(connection.dbStatus()).toBe('down');
  });

  it('treats a network error on health as backend offline (db status not blamed)', () => {
    connection.markOffline(true);
    vi.advanceTimersByTime(5000);

    httpMock
      .expectOne((r) => r.url.endsWith('/api/health'))
      .error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown Error' });

    expect(connection.online()).toBe(false);
    expect(connection.dbStatus()).toBe('ok');
  });

  it('goes back online when health reports db ok', () => {
    connection.markOffline(true);
    vi.advanceTimersByTime(5000);

    httpMock
      .expectOne((r) => r.url.endsWith('/api/health'))
      .flush({
        status: 'ok',
        db: 'ok',
        db_latency_ms: 1,
        uptime_s: 1,
        junctions: [],
      });

    expect(connection.online()).toBe(true);
    expect(connection.dbStatus()).toBe('ok');
  });
});
