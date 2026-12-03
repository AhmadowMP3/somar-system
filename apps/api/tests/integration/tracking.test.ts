import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { accessToken, cfg, closeDb, createBus, createStaff, createUniversity, destroyUniversity, service, type Fixture } from './helpers.js';

/** An in-memory stand-in for the Traccar REST API (only what the platform calls). */
type Device = { id: number; name: string; uniqueId: string; status: string; lastUpdate: string | null; positionId: number; disabled: boolean; attributes: Record<string, unknown> };
type Geofence = { id: number; name: string; area: string; attributes: Record<string, unknown> };
const fake = {
  devices: [] as Device[],
  geofences: [] as Geofence[],
  links: [] as { deviceId: number; geofenceId: number }[],
  commands: [] as { deviceId: number; type: string; attributes: Record<string, unknown> }[],
  nextId: 100,
};
let traccar: Server;
let app: FastifyInstance;
let fx: Fixture;
let adminToken: string;
let supervisorToken: string;
const IMEI = `8672${String(Date.now()).slice(-11)}`;

const json = (res: ServerResponse, status: number, body?: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body));

beforeAll(async () => {
  traccar = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = raw ? JSON.parse(raw) : undefined;
      const path = url.pathname;
      if (req.method === 'GET' && path === '/api/devices') return json(res, 200, fake.devices);
      if (req.method === 'POST' && path === '/api/devices') {
        const d: Device = { id: fake.nextId++, status: 'online', lastUpdate: '2026-12-03T08:00:00Z', positionId: 0, disabled: false, ...body };
        fake.devices.push(d);
        return json(res, 200, d);
      }
      if (req.method === 'PUT' && path.startsWith('/api/devices/')) {
        const i = fake.devices.findIndex((d) => d.id === Number(path.split('/')[3]));
        fake.devices[i] = body;
        return json(res, 200, body);
      }
      if (req.method === 'GET' && path === '/api/positions') {
        const ids = url.searchParams.getAll('id').map(Number);
        return json(
          res,
          200,
          ids.map((id) => ({
            id,
            deviceId: fake.devices.find((d) => d.positionId === id)?.id,
            fixTime: '2026-12-03T08:00:00Z',
            serverTime: '2026-12-03T08:00:01Z',
            valid: true,
            latitude: 36.2,
            longitude: 37.15,
            speed: 27, // knots = 50 km/h
            course: 90,
            attributes: { ignition: true, alarm: 'sos', sat: 9 },
          })),
        );
      }
      if (req.method === 'GET' && path === '/api/commands/types')
        return json(res, 200, ['engineStop', 'positionPeriodic', 'custom', 'alarmArm', 'alarmDisarm', 'engineResume'].map((type) => ({ type })));
      if (req.method === 'POST' && path === '/api/commands/send') {
        fake.commands.push(body);
        return json(res, 200, { id: 0 });
      }
      if (req.method === 'GET' && path === '/api/geofences') return json(res, 200, fake.geofences);
      if (req.method === 'POST' && path === '/api/geofences') {
        const g = { id: fake.nextId++, ...body };
        fake.geofences.push(g);
        return json(res, 200, g);
      }
      if (req.method === 'DELETE' && path.startsWith('/api/geofences/')) {
        fake.geofences = fake.geofences.filter((g) => g.id !== Number(path.split('/')[3]));
        return json(res, 204);
      }
      if (req.method === 'POST' && path === '/api/permissions') {
        fake.links.push(body);
        return json(res, 204);
      }
      if (req.method === 'GET' && path === '/api/reports/events') {
        const id = Number(url.searchParams.get('deviceId'));
        return json(res, 200, [
          { id: 1, type: 'alarm', eventTime: '2026-12-03T07:00:00Z', deviceId: id, positionId: 0, geofenceId: 0, attributes: { alarm: 'sos' } },
          { id: 2, type: 'deviceOverspeed', eventTime: '2026-12-03T07:30:00Z', deviceId: id, positionId: 0, geofenceId: 0, attributes: { speed: 54 } },
          { id: 3, type: 'commandResult', eventTime: '2026-12-03T07:40:00Z', deviceId: id, positionId: 0, geofenceId: 0, attributes: {} },
        ]);
      }
      return json(res, 404);
    });
  });
  await new Promise<void>((resolve) => traccar.listen(0, '127.0.0.1', resolve));
  const port = (traccar.address() as AddressInfo).port;
  app = (await buildApp({ ...cfg, TRACCAR_URL: `http://127.0.0.1:${port}`, TRACCAR_USER: 'u', TRACCAR_PASSWORD: 'p' }, { logger: false })).app;
  fx = await createUniversity();
  adminToken = await accessToken((await createStaff(fx, 'admin')).client);
  supervisorToken = await accessToken((await createStaff(fx, 'university_supervisor')).client);
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => traccar.close(() => resolve()));
  if (fx) await destroyUniversity(fx);
  await closeDb();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('bus tracking', () => {
  let busId: string;

  it('is for the admin only', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/tracking?university_id=${fx.universityId}`, headers: auth(supervisorToken) });
    expect(res.statusCode).toBe(403);
  });

  it('registers a bus tracker on Traccar and returns its live state', async () => {
    const bus = await createBus(fx, { busNumber: 'GPS-1' });
    busId = bus.id;
    await service.from('buses').update({ tracker_imei: IMEI, speed_limit_kmh: 60 }).eq('id', bus.id);
    await createBus(fx, { busNumber: 'NO-GPS' });

    const res = await app.inject({ method: 'GET', url: `/api/tracking?university_id=${fx.universityId}`, headers: auth(adminToken) });
    expect(res.statusCode).toBe(200);
    expect(fake.devices).toHaveLength(1);
    expect(fake.devices[0]).toMatchObject({ name: 'GPS-1', uniqueId: IMEI });
    expect(fake.devices[0]?.attributes.speedLimit).toBeCloseTo(60 / 1.852, 2);

    // the device now has a position
    fake.devices[0]!.positionId = 7;
    const again = (await app.inject({ method: 'GET', url: `/api/tracking?university_id=${fx.universityId}`, headers: auth(adminToken) })).json();
    expect(fake.devices).toHaveLength(1); // not created twice
    const tracked = again.buses.find((b: { id: string }) => b.id === bus.id);
    expect(tracked.tracker.position).toMatchObject({ lat: 36.2, lng: 37.15, speed_kmh: 50, ignition: true, alarm: 'sos', satellites: 9 });
    expect(again.buses.find((b: { bus_number: string }) => b.bus_number === 'NO-GPS').tracker).toBeNull();
  });

  it('rejects an IMEI with letters and the same tracker on two buses', async () => {
    const bad = await service.from('buses').update({ tracker_imei: '86723A' }).eq('id', busId);
    expect(bad.error).not.toBeNull();
    const other = await createBus(fx, { busNumber: 'GPS-2' });
    const dup = await service.from('buses').update({ tracker_imei: IMEI }).eq('id', other.id);
    expect(dup.error?.code).toBe('23505');
  });

  it('offers and sends only the allowed commands', async () => {
    const types = (await app.inject({ method: 'GET', url: `/api/tracking/buses/${busId}/commands`, headers: auth(adminToken) })).json();
    expect(types.commands).toEqual(['positionPeriodic', 'alarmArm', 'alarmDisarm']);

    const ok = await app.inject({
      method: 'POST',
      url: `/api/tracking/buses/${busId}/command`,
      headers: auth(adminToken),
      payload: { type: 'positionPeriodic', frequency: 20 },
    });
    expect(ok.statusCode).toBe(200);
    expect(fake.commands.at(-1)).toEqual({ deviceId: fake.devices[0]!.id, type: 'positionPeriodic', attributes: { frequency: 20 } });

    for (const type of ['engineStop', 'engineResume', 'custom']) {
      const res = await app.inject({ method: 'POST', url: `/api/tracking/buses/${busId}/command`, headers: auth(adminToken), payload: { type, data: '#stopoil#123456#' } });
      expect(res.statusCode).toBe(400);
    }
    expect(fake.commands).toHaveLength(1);

    const { data: audit } = await service.from('audit_log').select('action, after').eq('entity_id', busId).eq('action', 'tracker_command');
    expect(audit?.[0]?.after).toMatchObject({ type: 'positionPeriodic', frequency: 20, queued: false });
  });

  it('saves the speed limit and pushes it to the tracker', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/tracking/buses/${busId}/speed-limit`, headers: auth(adminToken), payload: { speed_limit_kmh: 80 } });
    expect(res.statusCode).toBe(200);
    expect(fake.devices[0]?.attributes.speedLimit).toBeCloseTo(80 / 1.852, 2);
    const off = await app.inject({ method: 'POST', url: `/api/tracking/buses/${busId}/speed-limit`, headers: auth(adminToken), payload: { speed_limit_kmh: null } });
    expect(off.statusCode).toBe(200);
    expect(fake.devices[0]?.attributes).not.toHaveProperty('speedLimit');
    const { data } = await service.from('buses').select('speed_limit_kmh').eq('id', busId).single();
    expect(data?.speed_limit_kmh).toBeNull();
  });

  it('creates a zone linked to the university trackers, lists it, deletes it', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tracking/geofences',
      headers: auth(adminToken),
      payload: { university_id: fx.universityId, name: 'الجامعة', lat: 36.21, lng: 37.15, radius: 250 },
    });
    expect(res.statusCode).toBe(200);
    const id = res.json().id as number;
    expect(fake.links).toContainEqual({ deviceId: fake.devices[0]!.id, geofenceId: id });
    const state = (await app.inject({ method: 'GET', url: `/api/tracking?university_id=${fx.universityId}`, headers: auth(adminToken) })).json();
    expect(state.geofences).toEqual([{ id, name: 'الجامعة', circle: { lat: 36.21, lng: 37.15, radius: 250 } }]);
    const del = await app.inject({ method: 'DELETE', url: `/api/tracking/geofences/${id}`, headers: auth(adminToken) });
    expect(del.statusCode).toBe(200);
    expect(fake.geofences).toHaveLength(0);
  });

  it('lists the alerts of the university buses, newest first, without technical events', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/tracking/events?university_id=${fx.universityId}&hours=24`, headers: auth(adminToken) });
    expect(res.statusCode).toBe(200);
    const events = res.json().events;
    expect(events.map((e: { type: string }) => e.type)).toEqual(['deviceOverspeed', 'alarm']);
    expect(events[0]).toMatchObject({ bus_id: busId, bus_number: 'GPS-1', speed_kmh: 100 });
    expect(events[1]).toMatchObject({ alarm: 'sos' });
  });
});
