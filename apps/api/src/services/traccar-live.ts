import { EventEmitter } from 'node:events';
import type { TraccarClient, TraccarDevice, TraccarEvent, TraccarPosition } from './traccar.js';

/** What Traccar pushes on /api/socket. */
export type LiveMessage = { positions?: TraccarPosition[]; devices?: TraccarDevice[]; events?: TraccarEvent[] };

/** The part of a WebSocket the feed uses (Node's built-in one, or a test double). */
export type SocketLike = {
  onopen: (() => void) | null;
  onmessage: ((m: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((e: unknown) => void) | null;
  close: () => void;
};

export type SocketFactory = (url: string, cookie: string) => SocketLike;

export const nodeSocket: SocketFactory = (url, cookie) =>
  // Node's WebSocket (undici) accepts extra headers; the cookie carries the Traccar session.
  new WebSocket(url, { headers: { cookie } } as unknown as string[]) as unknown as SocketLike;

const MAX_BACKOFF_MS = 30_000;
const IDLE_CLOSE_MS = 30_000;

/**
 * One shared connection to Traccar's live feed for the whole API process. It opens when the first
 * page subscribes, reconnects with backoff, and closes a while after the last page leaves.
 */
export class TraccarLive {
  private readonly emitter = new EventEmitter();
  private socket: SocketLike | null = null;
  private subscribers = 0;
  private backoff = 1000;
  private retryTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private connecting = false;
  private open = false;

  constructor(
    private readonly client: () => TraccarClient,
    private readonly socketFactory: SocketFactory = nodeSocket,
    private readonly log: (msg: string) => void = () => undefined,
  ) {
    this.emitter.setMaxListeners(0);
  }

  /** Called with true when the Traccar socket opens and false when it drops. */
  onStatus(listener: (up: boolean) => void): () => void {
    this.emitter.on('status', listener);
    return () => this.emitter.off('status', listener);
  }

  subscribe(listener: (msg: LiveMessage) => void): () => void {
    this.emitter.on('message', listener);
    this.subscribers += 1;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.socket && !this.connecting && !this.retryTimer) void this.connect();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.emitter.off('message', listener);
      this.subscribers -= 1;
      if (this.subscribers === 0) this.idleTimer = setTimeout(() => this.stop(), IDLE_CLOSE_MS);
    };
  }

  /** True while the Traccar socket is open. */
  get connected(): boolean {
    return this.open;
  }

  stop(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.retryTimer = null;
    this.idleTimer = null;
    const s = this.socket;
    this.socket = null;
    this.open = false;
    if (s) {
      s.onclose = null;
      s.close();
    }
  }

  private async connect(): Promise<void> {
    this.connecting = true;
    try {
      const tc = this.client();
      const cookie = await tc.sessionCookie();
      if (this.subscribers === 0) return;
      const socket = this.socketFactory(tc.socketUrl(), cookie);
      socket.onopen = () => {
        this.backoff = 1000;
        this.open = true;
        this.emitter.emit('status', true);
      };
      socket.onmessage = (m) => {
        try {
          const msg = JSON.parse(String(m.data)) as LiveMessage;
          this.emitter.emit('message', msg);
        } catch {
          // Traccar sends only JSON; anything else is ignored
        }
      };
      socket.onerror = () => undefined;
      socket.onclose = () => {
        if (this.socket === socket) this.socket = null;
        if (this.open) {
          this.open = false;
          this.emitter.emit('status', false);
        }
        this.scheduleRetry();
      };
      this.socket = socket;
    } catch (e) {
      this.log(`traccar live feed: ${(e as Error).message}`);
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  private scheduleRetry(): void {
    if (this.subscribers === 0 || this.retryTimer) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.subscribers > 0 && !this.socket) void this.connect();
    }, wait);
  }
}
