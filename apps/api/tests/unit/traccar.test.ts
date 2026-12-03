import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { circleArea, createTraccarClient, parseCircle, TraccarError } from '../../src/services/traccar.js';

type Seen = { method: string; url: string; auth: string | undefined; body: unknown };
let server: Server;
let seen: Seen[] = [];
let reply: (req: IncomingMessage) => { status: number; body?: unknown } = () => ({ status: 200, body: [] });
let client: ReturnType<typeof createTraccarClient>;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      const r = reply(req);
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(r.body === undefined ? '' : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  client = createTraccarClient({ url: `http://127.0.0.1:${port}/`, user: 'platform@x', password: 'secret' });
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  seen = [];
  reply = () => ({ status: 200, body: [] });
});

describe('traccar client', () => {
  it('authenticates with basic auth and lists every device', async () => {
    reply = () => ({ status: 200, body: [{ id: 1, uniqueId: '867232056978381' }] });
    const devices = await client.devices();
    expect(devices[0]?.uniqueId).toBe('867232056978381');
    expect(seen[0]?.url).toBe('/api/devices?all=true');
    expect(seen[0]?.auth).toBe(`Basic ${Buffer.from('platform@x:secret').toString('base64')}`);
  });

  it('reads positions by id and skips devices without one', async () => {
    expect(await client.positions([0])).toEqual([]);
    expect(seen).toHaveLength(0);
    await client.positions([5, 0, 9]);
    expect(seen[0]?.url).toBe('/api/positions?id=5&id=9');
  });

  it('asks events for several devices within a window', async () => {
    await client.events([1, 2], new Date('2026-12-03T00:00:00Z'), new Date('2026-12-03T06:00:00Z'));
    expect(seen[0]?.url).toBe(
      '/api/reports/events?deviceId=1&deviceId=2&from=2026-12-03T00%3A00%3A00.000Z&to=2026-12-03T06%3A00%3A00.000Z',
    );
  });

  it('reports a queued command when the device is offline (202)', async () => {
    reply = () => ({ status: 202, body: { id: 0 } });
    expect(await client.sendCommand(1, 'positionPeriodic', { frequency: 30 })).toEqual({ queued: true });
    expect(seen[0]?.body).toEqual({ deviceId: 1, type: 'positionPeriodic', attributes: { frequency: 30 } });
    reply = () => ({ status: 200, body: { id: 0 } });
    expect(await client.sendCommand(1, 'alarmArm')).toEqual({ queued: false });
  });

  it('turns HTTP failures into TraccarError with the status', async () => {
    reply = () => ({ status: 401 });
    await expect(client.devices()).rejects.toMatchObject({ status: 401 });
    await expect(client.devices()).rejects.toBeInstanceOf(TraccarError);
  });

  it('treats an existing geofence link as done', async () => {
    reply = () => ({ status: 400, body: 'Duplicate entry' });
    await expect(client.linkGeofence(1, 2)).resolves.toBeUndefined();
    expect(seen[0]?.body).toEqual({ deviceId: 1, geofenceId: 2 });
  });

  it('reports an unreachable server as status 0', async () => {
    const dead = createTraccarClient({ url: 'http://127.0.0.1:1', user: 'u', password: 'p', timeoutMs: 1000 });
    await expect(dead.devices()).rejects.toMatchObject({ status: 0 });
  });
});

describe('circles', () => {
  it('round-trips the WKT circle Traccar stores', () => {
    const area = circleArea(36.2133, 37.1556, 299.6);
    expect(area).toBe('CIRCLE (36.2133 37.1556, 300)');
    expect(parseCircle(area)).toEqual({ lat: 36.2133, lng: 37.1556, radius: 300 });
    expect(parseCircle('POLYGON ((1 2, 3 4, 5 6, 1 2))')).toBeNull();
  });
});
