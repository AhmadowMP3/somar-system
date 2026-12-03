import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraccarClient } from '../../src/services/traccar.js';
import { TraccarLive, type LiveMessage, type SocketLike } from '../../src/services/traccar-live.js';

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  closed = false;
  constructor(
    readonly url: string,
    readonly cookie: string,
  ) {}
  close() {
    this.closed = true;
  }
  push(msg: unknown) {
    this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  }
  drop() {
    this.onclose?.();
  }
}

let sockets: FakeSocket[];
let sessions: number;
const client = () =>
  ({
    sessionCookie: async () => {
      sessions += 1;
      return `JSESSIONID=s${sessions}`;
    },
    socketUrl: () => 'wss://gps.example/api/socket',
  }) as unknown as TraccarClient;
const factory = (url: string, cookie: string) => {
  const s = new FakeSocket(url, cookie);
  sockets.push(s);
  return s;
};

beforeEach(() => {
  vi.useFakeTimers();
  sockets = [];
  sessions = 0;
});
afterEach(() => vi.useRealTimers());

describe('traccar live feed', () => {
  it('opens one shared socket on the first subscriber and fans messages out', async () => {
    const live = new TraccarLive(client, factory);
    const a: LiveMessage[] = [];
    const b: LiveMessage[] = [];
    live.subscribe((m) => a.push(m));
    live.subscribe((m) => b.push(m));
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]).toMatchObject({ url: 'wss://gps.example/api/socket', cookie: 'JSESSIONID=s1' });
    sockets[0]!.push({ positions: [{ id: 1, deviceId: 7 }] });
    sockets[0]!.push('not json');
    expect(a).toEqual([{ positions: [{ id: 1, deviceId: 7 }] }]);
    expect(b).toEqual(a);
    live.stop();
  });

  it('reconnects with a fresh session after the socket drops', async () => {
    const live = new TraccarLive(client, factory);
    live.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.cookie).toBe('JSESSIONID=s2');
    live.stop();
  });

  it('closes a while after the last subscriber leaves, and not before', async () => {
    const live = new TraccarLive(client, factory);
    const off = live.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    off();
    off(); // twice is harmless
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets[0]?.closed).toBe(false);
    live.subscribe(() => undefined); // back before the timeout: same socket
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closed).toBe(false);
    live.stop();
    expect(sockets[0]?.closed).toBe(true);
  });

  it('retries when Traccar cannot be reached', async () => {
    let fail = true;
    const flaky = () =>
      ({
        sessionCookie: async () => {
          if (fail) throw new Error('down');
          return 'JSESSIONID=ok';
        },
        socketUrl: () => 'wss://gps.example/api/socket',
      }) as unknown as TraccarClient;
    const live = new TraccarLive(flaky, factory);
    live.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);
    live.stop();
  });
});
