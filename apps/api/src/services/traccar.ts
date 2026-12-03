/**
 * Thin client for the Traccar GPS server (https://www.traccar.org/api-reference/).
 * The platform keeps which tracker (IMEI) sits on which bus; Traccar keeps devices, positions,
 * events and geofences. The configured user must be a Traccar administrator.
 */

export const KNOTS_TO_KMH = 1.852;

export type TraccarDevice = {
  id: number;
  name: string;
  uniqueId: string;
  status: 'online' | 'offline' | 'unknown' | string;
  lastUpdate: string | null;
  positionId: number;
  disabled: boolean;
  attributes: Record<string, unknown>;
  [key: string]: unknown;
};

export type TraccarPosition = {
  id: number;
  deviceId: number;
  fixTime: string;
  serverTime: string;
  valid: boolean;
  latitude: number;
  longitude: number;
  speed: number; // knots
  course: number;
  attributes: Record<string, unknown>;
};

export type TraccarEvent = {
  id: number;
  type: string;
  eventTime: string;
  deviceId: number;
  positionId: number;
  geofenceId: number;
  attributes: Record<string, unknown>;
};

export type TraccarGeofence = {
  id: number;
  name: string;
  area: string;
  attributes: Record<string, unknown>;
  [key: string]: unknown;
};

export class TraccarError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type TraccarOptions = { url: string; user: string; password: string; timeoutMs?: number };

export type TraccarClient = ReturnType<typeof createTraccarClient>;

export function createTraccarClient(opts: TraccarOptions) {
  const base = opts.url.replace(/\/+$/, '');
  const auth = `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString('base64')}`;
  const timeoutMs = opts.timeoutMs ?? 8000;

  async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: auth,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new TraccarError(0, `traccar unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new TraccarError(res.status, `traccar ${method} ${path.split('?')[0]} → ${res.status}: ${text.slice(0, 200)}`);
    return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
  }

  const qs = (params: [string, string | number][]) => params.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');

  return {
    /** Every device on the server (administrator view). */
    async devices(): Promise<TraccarDevice[]> {
      return (await call<TraccarDevice[]>('GET', '/api/devices?all=true')).data;
    },

    async createDevice(device: { name: string; uniqueId: string; attributes: Record<string, unknown> }): Promise<TraccarDevice> {
      return (await call<TraccarDevice>('POST', '/api/devices', device)).data;
    },

    async updateDevice(device: TraccarDevice): Promise<TraccarDevice> {
      return (await call<TraccarDevice>('PUT', `/api/devices/${device.id}`, device)).data;
    },

    /** Positions by id (each device carries the id of its latest position). */
    async positions(ids: number[]): Promise<TraccarPosition[]> {
      const wanted = ids.filter((id) => id > 0);
      if (!wanted.length) return [];
      return (await call<TraccarPosition[]>('GET', `/api/positions?${qs(wanted.map((id) => ['id', id]))}`)).data;
    },

    async events(deviceIds: number[], from: Date, to: Date): Promise<TraccarEvent[]> {
      if (!deviceIds.length) return [];
      const params: [string, string | number][] = [
        ...deviceIds.map((id) => ['deviceId', id] as [string, number]),
        ['from', from.toISOString()],
        ['to', to.toISOString()],
      ];
      return (await call<TraccarEvent[]>('GET', `/api/reports/events?${qs(params)}`)).data;
    },

    /** Command types the device's protocol accepts over the data connection. */
    async commandTypes(deviceId: number): Promise<string[]> {
      const rows = (await call<{ type: string }[]>('GET', `/api/commands/types?deviceId=${deviceId}`)).data;
      return rows.map((r) => r.type);
    },

    /** Sends a command; `queued` when the device is offline and Traccar will deliver it on reconnect. */
    async sendCommand(deviceId: number, type: string, attributes: Record<string, unknown> = {}): Promise<{ queued: boolean }> {
      const res = await call<unknown>('POST', '/api/commands/send', { deviceId, type, attributes });
      return { queued: res.status === 202 };
    },

    async geofences(): Promise<TraccarGeofence[]> {
      return (await call<TraccarGeofence[]>('GET', '/api/geofences?all=true')).data;
    },

    async createGeofence(g: { name: string; area: string; attributes: Record<string, unknown> }): Promise<TraccarGeofence> {
      return (await call<TraccarGeofence>('POST', '/api/geofences', g)).data;
    },

    async deleteGeofence(id: number): Promise<void> {
      await call('DELETE', `/api/geofences/${id}`);
    },

    /** The Traccar id of the configured user (looked up by its e-mail). */
    async ownUserId(): Promise<number> {
      const users = (await call<{ id: number; email: string }[]>('GET', '/api/users')).data;
      const me = users.find((u) => u.email.toLowerCase() === opts.user.toLowerCase());
      if (!me) throw new TraccarError(404, 'traccar user not found');
      return me.id;
    },

    /** Devices linked to the configured user: only these reach its live feed. */
    async linkedDeviceIds(): Promise<number[]> {
      return (await call<{ id: number }[]>('GET', '/api/devices')).data.map((d) => d.id);
    },

    async linkDevice(userId: number, deviceId: number): Promise<void> {
      try {
        await call('POST', '/api/permissions', { userId, deviceId });
      } catch (e) {
        if (!(e instanceof TraccarError) || e.status !== 400) throw e;
      }
    },

    /** Opens a web session (cookie) for the live WebSocket feed. */
    async sessionCookie(): Promise<string> {
      let res: Response;
      try {
        res = await fetch(`${base}/api/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ email: opts.user, password: opts.password }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw new TraccarError(0, `traccar unreachable: ${(e as Error).message}`);
      }
      if (!res.ok) throw new TraccarError(res.status, `traccar session → ${res.status}`);
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      if (!cookie) throw new TraccarError(500, 'traccar session without cookie');
      return cookie;
    },

    socketUrl(): string {
      return `${base.replace(/^http/, 'ws')}/api/socket`;
    },

    /** Links a geofence to a device so Traccar raises enter/exit events for it. Already linked = fine. */
    async linkGeofence(deviceId: number, geofenceId: number): Promise<void> {
      try {
        await call('POST', '/api/permissions', { deviceId, geofenceId });
      } catch (e) {
        if (!(e instanceof TraccarError) || e.status !== 400) throw e;
      }
    },
  };
}

/** WKT circle as Traccar stores it: CIRCLE (lat lon, radius_m). */
export function circleArea(lat: number, lng: number, radiusM: number): string {
  return `CIRCLE (${lat} ${lng}, ${Math.round(radiusM)})`;
}

export function parseCircle(area: string): { lat: number; lng: number; radius: number } | null {
  const m = /^\s*CIRCLE\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*,\s*([\d.]+)\s*\)\s*$/i.exec(area);
  if (!m) return null;
  return { lat: Number(m[1]), lng: Number(m[2]), radius: Number(m[3]) };
}
