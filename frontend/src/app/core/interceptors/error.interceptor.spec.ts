import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ConnectionService } from '../services/connection.service';
import { ApiHttpError, errorInterceptor } from './error.interceptor';

describe('errorInterceptor', () => {
  let http: HttpClient;
  let httpMock: HttpTestingController;
  let connection: ConnectionService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([errorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    httpMock = TestBed.inject(HttpTestingController);
    connection = TestBed.inject(ConnectionService);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('maps backend error JSON into ApiHttpError', () => {
    let caught: ApiHttpError | null = null;
    http.post('/api/junctions/j-1/commands', {}).subscribe({
      error: (err) => {
        caught = err;
      },
    });

    const req = httpMock.expectOne('/api/junctions/j-1/commands');
    req.flush(
      { error: { code: 'TRANSITION_IN_PROGRESS', message: 'Busy transitioning' } },
      { status: 409, statusText: 'Conflict' }
    );

    expect(caught).toBeInstanceOf(ApiHttpError);
    expect(caught!.apiError.code).toBe('TRANSITION_IN_PROGRESS');
    expect(caught!.apiError.status).toBe(409);
  });

  it('marks ConnectionService offline on network status 0', () => {
    http.get('/api/junctions').subscribe({ error: () => undefined });
    const req = httpMock.expectOne('/api/junctions');
    req.error(new ProgressEvent('error'), { status: 0, statusText: 'Unknown Error' });

    expect(connection.online()).toBe(false);
    connection.markOnline();
  });

  it('does not mark online until an actual response arrives', () => {
    connection.markOffline(false);
    expect(connection.online()).toBe(false);

    http.get('/api/junctions').subscribe();
    const req = httpMock.expectOne('/api/junctions');
    // Request has been sent (HttpEventType.Sent emitted) but no response yet.
    expect(connection.online()).toBe(false);

    req.flush({ data: [], meta: { count: 0 } });
    expect(connection.online()).toBe(true);
  });
});
