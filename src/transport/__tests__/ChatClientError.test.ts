import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatClient } from '../../core/ChatClient';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', class { close() {} send() {} });
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}', { status: 401 }))));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('passes the status of a refused live-connection ticket to the app', async () => {
  const client = new ChatClient({ apiBaseUrl: 'https://app.example/api/auth/client', userId: 'u-Ж-🚗' });
  const errors: Array<{ code: string; message: string; status?: number }> = [];
  client.on('error', (e) => errors.push(e));
  client.connect();
  await vi.advanceTimersByTimeAsync(10);
  expect(errors).toEqual([{ code: 'ws_error', message: 'Failed to obtain WS ticket', status: 401 }]);
  expect(client.status).toBe('disconnected');
  client.destroy();
});
