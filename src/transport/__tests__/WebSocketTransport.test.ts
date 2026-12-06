import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketTransport, WS_STABLE_AFTER_MS, WS_TICKET_TIMEOUT_MS } from '../WebSocketTransport';

class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  closed = false;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send() {}
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const last = <T,>(list: T[]): T => list[list.length - 1];

let tickets: Array<(init?: RequestInit) => Promise<Response>>;
const ticketOk = () => Promise.resolve(new Response(JSON.stringify({ ticket: 't-ü-🚗', expires_in: 30 }), { status: 200 }));
const ticketRefused = () => Promise.resolve(new Response('{}', { status: 502 }));
const ticketUnauthorized = () => Promise.resolve(new Response('{}', { status: 401 }));
const ticketHangs = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));

function transport() {
  return new WebSocketTransport({ baseUrl: 'https://app.example/api/auth/client', wsUrl: 'https://api.example', reconnect: { baseDelay: 1000, maxDelay: 30_000 } });
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  tickets = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => (tickets.shift() ?? ticketOk)(init)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('WebSocketTransport', () => {
  it('opens nothing when disconnect() runs while the ticket is on its way', async () => {
    let release!: (r: Response) => void;
    tickets.push(() => new Promise<Response>((resolve) => (release = resolve)));
    const t = transport();
    const pending = t.connect();
    t.disconnect();
    release(new Response(JSON.stringify({ ticket: 'late' }), { status: 200 }));
    await pending;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(0);
    expect(t.getStatus()).toBe('disconnected');
  });

  it('asks for a ticket again after a refused one, with backoff, and connects', async () => {
    tickets.push(ticketRefused, ticketRefused);
    const t = transport();
    const errors: string[] = [];
    t.on('error', (e) => errors.push(e.message));
    await t.connect();
    expect(t.getStatus()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1_400); // first retry: ~1 s
    await vi.advanceTimersByTimeAsync(2_700); // second retry: ~2 s
    expect(errors).toHaveLength(2);
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.all[0].url).toContain('ticket=t-%C3%BC-%F0%9F%9A%97');
    FakeSocket.all[0].open();
    expect(t.getStatus()).toBe('connected');
    t.disconnect();
  });

  it('keeps backing off while each socket opens and drops at once, and starts over after a stable connection', async () => {
    const t = transport();
    const attempts: number[] = [];
    t.on('reconnecting', ({ attempt }) => attempts.push(attempt));
    await t.connect();
    for (let i = 0; i < 4; i++) {
      last(FakeSocket.all).open();
      last(FakeSocket.all).drop();
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(attempts).toEqual([1, 2, 3, 4]);
    last(FakeSocket.all).open();
    await vi.advanceTimersByTimeAsync(WS_STABLE_AFTER_MS + 10);
    last(FakeSocket.all).drop();
    expect(last(attempts)).toBe(1);
    t.disconnect();
  });

  it('disconnect() closes an open socket and schedules nothing', async () => {
    const t = transport();
    await t.connect();
    FakeSocket.all[0].open();
    t.disconnect();
    expect(FakeSocket.all[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('opens one socket when disconnect() and connect() both run during one ticket request', async () => {
    const releases: Array<(r: Response) => void> = [];
    const slow = () => new Promise<Response>((resolve) => releases.push(resolve));
    tickets.push(slow, slow);
    const t = transport();
    const first = t.connect();
    t.disconnect();
    const second = t.connect();
    releases.forEach((release, i) => release(new Response(JSON.stringify({ ticket: `t${i}` }), { status: 200 })));
    await Promise.all([first, second]);
    expect(FakeSocket.all).toHaveLength(1);
    expect(FakeSocket.all[0].url).toContain('ticket=t1');
    t.disconnect();
  });

  it('counts a ticket request that never answers as failed after the timeout, and asks again', async () => {
    tickets.push(ticketHangs);
    const t = transport();
    const pending = t.connect();
    expect(t.getStatus()).toBe('connecting');
    await vi.advanceTimersByTimeAsync(WS_TICKET_TIMEOUT_MS + 10);
    await pending;
    expect(t.getStatus()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(FakeSocket.all).toHaveLength(1);
    t.disconnect();
  });

  it('leaves no retry behind when connect() runs while reconnecting and then disconnect()', async () => {
    tickets.push(ticketRefused, ticketRefused);
    const t = transport();
    await t.connect();
    expect(t.getStatus()).toBe('reconnecting');
    await t.connect(); // a host asking again while a retry is scheduled
    t.disconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.all).toHaveLength(0);
    expect(t.getStatus()).toBe('disconnected');
  });

  it('stops after a 401 ticket (not signed in) and reports the status', async () => {
    tickets.push(ticketUnauthorized);
    const t = transport();
    const errors: Array<{ message: string; status?: number }> = [];
    t.on('error', (e) => errors.push(e));
    await t.connect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.getStatus()).toBe('disconnected');
    expect(errors).toEqual([{ message: 'Failed to obtain WS ticket', status: 401 }]);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    // The host connecting again (after signing in) works.
    await t.connect();
    expect(FakeSocket.all).toHaveLength(1);
    t.disconnect();
  });

  it('counts a getToken() that never answers against the same timeout', async () => {
    const t = new WebSocketTransport({ baseUrl: 'https://app.example', getToken: () => new Promise<string | null>(() => {}) });
    const pending = t.connect();
    await vi.advanceTimersByTimeAsync(WS_TICKET_TIMEOUT_MS + 10);
    await pending;
    expect(t.getStatus()).toBe('reconnecting');
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    t.disconnect();
  });

  it('closes the socket on token_expiring and reconnects once; the old socket can do nothing', async () => {
    const t = transport();
    await t.connect();
    const old = FakeSocket.all[0];
    old.open();
    old.onmessage?.({ data: JSON.stringify({ type: 'token_expiring' }) });
    expect(old.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(FakeSocket.all).toHaveLength(2);
    last(FakeSocket.all).open();
    old.onclose?.(); // a late close of the replaced socket
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(t.getStatus()).toBe('connected');
    t.disconnect();
  });
});
