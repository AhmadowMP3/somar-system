import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { writeAudit } from '../lib/audit.js';
import { authOf, clientIp, type AppContext } from '../lib/auth.js';
import { ApiError, badRequest, notFound } from '../lib/errors.js';
import {
  circleArea,
  createTraccarClient,
  KNOTS_TO_KMH,
  parseCircle,
  TraccarError,
  type TraccarClient,
  type TraccarDevice,
  type TraccarPosition,
} from '../services/traccar.js';
import { nodeSocket, TraccarLive, type LiveMessage, type SocketFactory } from '../services/traccar-live.js';
import { createSmsGateway, SmsGatewayError, trackerSetupTexts, type SmsGateway } from '../services/sms-gateway.js';

/** Commands the platform may send. Engine stop/resume and raw text are left out on purpose (owner's decision). */
export const ALLOWED_COMMANDS = ['positionPeriodic', 'alarmArm', 'alarmDisarm'] as const;

/** Events shown on the tracking page. */
const EVENT_TYPES = new Set([
  'alarm',
  'deviceOverspeed',
  'ignitionOn',
  'ignitionOff',
  'geofenceEnter',
  'geofenceExit',
  'deviceOnline',
  'deviceOffline',
]);

/** The university a geofence belongs to is kept in its attributes. */
const GEOFENCE_UNIVERSITY = 'somarUniversityId';

type BusRow = {
  id: string;
  university_id: string;
  bus_number: string;
  plate_number: string;
  is_active: boolean;
  tracker_imei: string | null;
  tracker_sim: string | null;
  speed_limit_kmh: number | null;
};

const knotsLimit = (kmh: number | null) => (kmh == null ? null : Math.round((kmh / KNOTS_TO_KMH) * 100) / 100);

function positionView(p: TraccarPosition | undefined) {
  if (!p) return null;
  const a = p.attributes ?? {};
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    lat: p.latitude,
    lng: p.longitude,
    speed_kmh: Math.round(p.speed * KNOTS_TO_KMH),
    course: p.course,
    fix_time: p.fixTime,
    server_time: p.serverTime,
    valid: p.valid,
    ignition: bool(a.ignition),
    motion: bool(a.motion),
    alarm: typeof a.alarm === 'string' ? a.alarm : null,
    satellites: num(a.sat),
    power: num(a.power),
  };
}

function trackingError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  if (e instanceof TraccarError) return new ApiError(502, 'TRACKING_UNREACHABLE');
  throw e;
}

/** How often a live page re-reads which trackers belong to its university. */
const STREAM_MAP_REFRESH_MS = 60_000;
const STREAM_HEARTBEAT_MS = 20_000;

export async function trackingRoutes(app: FastifyInstance, ctx: AppContext & { trackingSocket?: SocketFactory }) {
  const { db, cfg, requireRole } = ctx;
  const admin = requireRole('admin');

  const client = (): TraccarClient => {
    if (!cfg.TRACCAR_URL || !cfg.TRACCAR_USER) throw new ApiError(503, 'TRACKING_OFF');
    return createTraccarClient({ url: cfg.TRACCAR_URL, user: cfg.TRACCAR_USER, password: cfg.TRACCAR_PASSWORD });
  };
  const sms = (): SmsGateway => {
    if (!cfg.SMS_GATEWAY_USER || !cfg.TRACKER_SETUP_HOST) throw new ApiError(503, 'SMS_SETUP_OFF');
    return createSmsGateway({ url: cfg.SMS_GATEWAY_URL, user: cfg.SMS_GATEWAY_USER, password: cfg.SMS_GATEWAY_PASSWORD });
  };
  const live = new TraccarLive(client, ctx.trackingSocket ?? nodeSocket, (msg) => app.log.warn(msg));
  app.addHook('onClose', async () => live.stop());

  /** The platform's own Traccar user id: devices must be linked to it to reach the live feed. */
  let ownUserId: number | null = null;

  const universityBuses = async (universityId: string): Promise<BusRow[]> => {
    const { data, error } = await db
      .from('buses')
      .select('id, university_id, bus_number, plate_number, is_active, tracker_imei, tracker_sim, speed_limit_kmh')
      .eq('university_id', universityId)
      .order('bus_number');
    if (error) throw new ApiError(500, 'INTERNAL');
    return (data ?? []) as BusRow[];
  };

  const oneBus = async (id: string): Promise<BusRow> => {
    const { data, error } = await db
      .from('buses')
      .select('id, university_id, bus_number, plate_number, is_active, tracker_imei, tracker_sim, speed_limit_kmh')
      .eq('id', id)
      .maybeSingle();
    if (error) throw new ApiError(500, 'INTERNAL');
    if (!data) throw notFound();
    return data as BusRow;
  };

  const universityGeofenceIds = async (tc: TraccarClient, universityId: string) =>
    (await tc.geofences()).filter((g) => g.attributes?.[GEOFENCE_UNIVERSITY] === universityId).map((g) => g.id);

  /**
   * Makes Traccar match the platform: a device for every bus tracker (named after the bus, with its
   * speed limit). A device created here is linked to the university's geofences. Only changes are written.
   */
  const syncDevices = async (tc: TraccarClient, universityId: string, buses: BusRow[]) => {
    const [devices, linked] = await Promise.all([tc.devices(), tc.linkedDeviceIds()]);
    const byImei = new Map(devices.map((d) => [d.uniqueId, d]));
    const linkedIds = new Set(linked);
    const result = new Map<string, TraccarDevice>();
    let geofenceIds: number[] | null = null;
    for (const bus of buses) {
      if (!bus.tracker_imei) continue;
      const limit = knotsLimit(bus.speed_limit_kmh);
      let device = byImei.get(bus.tracker_imei);
      if (!device) {
        device = await tc.createDevice({
          name: bus.bus_number,
          uniqueId: bus.tracker_imei,
          attributes: limit == null ? {} : { speedLimit: limit },
        });
        geofenceIds ??= await universityGeofenceIds(tc, universityId);
        for (const g of geofenceIds) await tc.linkGeofence(device.id, g);
      } else {
        const currentLimit = typeof device.attributes?.speedLimit === 'number' ? device.attributes.speedLimit : null;
        if (device.name !== bus.bus_number || currentLimit !== limit) {
          const attributes = { ...(device.attributes ?? {}) };
          if (limit == null) delete attributes.speedLimit;
          else attributes.speedLimit = limit;
          device = await tc.updateDevice({ ...device, name: bus.bus_number, attributes });
        }
      }
      if (!linkedIds.has(device.id)) {
        ownUserId ??= await tc.ownUserId();
        await tc.linkDevice(ownUserId, device.id);
        linkedIds.add(device.id);
      }
      result.set(bus.id, device);
    }
    return result;
  };

  const deviceOf = async (tc: TraccarClient, bus: BusRow): Promise<TraccarDevice> => {
    if (!bus.tracker_imei) throw badRequest('NO_TRACKER');
    const device = (await tc.devices()).find((d) => d.uniqueId === bus.tracker_imei);
    if (!device) throw new ApiError(409, 'TRACKER_NOT_READY');
    return device;
  };

  /** Every bus of a university with its tracker's state and latest position, plus the geofences. */
  app.get('/api/tracking', { preHandler: admin }, async (request) => {
    const { university_id } = z.object({ university_id: z.string().uuid() }).parse(request.query);
    const buses = await universityBuses(university_id);
    const tc = client();
    try {
      const devices = await syncDevices(tc, university_id, buses);
      const positions = await tc.positions([...devices.values()].map((d) => d.positionId));
      const posById = new Map(positions.map((p) => [p.id, p]));
      const geofences = (await tc.geofences())
        .filter((g) => g.attributes?.[GEOFENCE_UNIVERSITY] === university_id)
        .map((g) => ({ id: g.id, name: g.name, circle: parseCircle(g.area) }))
        .filter((g) => g.circle);
      return {
        server_time: new Date().toISOString(),
        buses: buses.map((bus) => {
          const d = devices.get(bus.id);
          return {
            id: bus.id,
            bus_number: bus.bus_number,
            plate_number: bus.plate_number,
            is_active: bus.is_active,
            tracker_imei: bus.tracker_imei,
            tracker_sim: bus.tracker_sim,
            speed_limit_kmh: bus.speed_limit_kmh,
            tracker: d
              ? {
                  device_id: d.id,
                  status: d.status,
                  last_update: d.lastUpdate,
                  position: positionView(posById.get(d.positionId)),
                }
              : null,
          };
        }),
        geofences,
      };
    } catch (e) {
      throw trackingError(e);
    }
  });

  /**
   * Live updates for one university as Server-Sent Events: `position` (a bus moved), `device`
   * (online/offline) and `alert` (a new event; the page re-reads its alert list). Read with fetch so
   * the bearer token can be sent.
   */
  app.get('/api/tracking/stream', { preHandler: admin }, async (request, reply) => {
    const { university_id } = z.object({ university_id: z.string().uuid() }).parse(request.query);
    const tc = client();
    let busByDevice = new Map<number, string>();
    const refreshMap = async () => {
      const buses = (await universityBuses(university_id)).filter((b) => b.tracker_imei);
      const devices = await syncDevices(tc, university_id, buses);
      busByDevice = new Map([...devices].map(([busId, d]) => [d.id, busId]));
    };
    try {
      await refreshMap();
    } catch (e) {
      throw trackingError(e);
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('ready', { at: new Date().toISOString() });
    send('feed', { up: live.connected });
    const offStatus = live.onStatus((up) => send('feed', { up }));

    const unsubscribe = live.subscribe((msg: LiveMessage) => {
      for (const p of msg.positions ?? []) {
        const busId = busByDevice.get(p.deviceId);
        if (busId) send('position', { bus_id: busId, position: positionView(p) });
      }
      for (const d of msg.devices ?? []) {
        const busId = busByDevice.get(d.id);
        if (busId) send('device', { bus_id: busId, status: d.status, last_update: d.lastUpdate });
      }
      if ((msg.events ?? []).some((e) => busByDevice.has(e.deviceId) && EVENT_TYPES.has(e.type))) send('alert', {});
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), STREAM_HEARTBEAT_MS);
    const remap = setInterval(() => void refreshMap().catch(() => undefined), STREAM_MAP_REFRESH_MS);
    request.raw.on('close', () => {
      clearInterval(heartbeat);
      clearInterval(remap);
      offStatus();
      unsubscribe();
    });
  });

  /** Alerts of the university's trackers over the last hours, newest first. */
  app.get('/api/tracking/events', { preHandler: admin }, async (request) => {
    const q = z
      .object({ university_id: z.string().uuid(), hours: z.coerce.number().int().min(1).max(168).default(24) })
      .parse(request.query);
    const buses = (await universityBuses(q.university_id)).filter((b) => b.tracker_imei);
    if (!buses.length) return { events: [] };
    const tc = client();
    try {
      const devices = await tc.devices();
      const busByDevice = new Map<number, BusRow>();
      for (const bus of buses) {
        const d = devices.find((x) => x.uniqueId === bus.tracker_imei);
        if (d) busByDevice.set(d.id, bus);
      }
      if (!busByDevice.size) return { events: [] };
      const to = new Date();
      const from = new Date(to.getTime() - q.hours * 3600_000);
      const [events, geofences] = await Promise.all([tc.events([...busByDevice.keys()], from, to), tc.geofences()]);
      const geofenceName = new Map(geofences.map((g) => [g.id, g.name]));
      return {
        events: events
          .filter((e) => EVENT_TYPES.has(e.type))
          .sort((a, b) => b.eventTime.localeCompare(a.eventTime))
          .slice(0, 300)
          .map((e) => {
            const bus = busByDevice.get(e.deviceId);
            const speed = typeof e.attributes?.speed === 'number' ? Math.round(e.attributes.speed * KNOTS_TO_KMH) : null;
            return {
              id: e.id,
              type: e.type,
              time: e.eventTime,
              bus_id: bus?.id ?? null,
              bus_number: bus?.bus_number ?? null,
              alarm: typeof e.attributes?.alarm === 'string' ? e.attributes.alarm : null,
              speed_kmh: speed,
              geofence: e.geofenceId ? (geofenceName.get(e.geofenceId) ?? null) : null,
            };
          }),
      };
    } catch (e) {
      throw trackingError(e);
    }
  });

  /** The allowed commands this bus's tracker accepts. */
  app.get('/api/tracking/buses/:id/commands', { preHandler: admin }, async (request) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const bus = await oneBus(id);
    const tc = client();
    try {
      const device = await deviceOf(tc, bus);
      const types = await tc.commandTypes(device.id);
      return { commands: ALLOWED_COMMANDS.filter((c) => types.includes(c)) };
    } catch (e) {
      throw trackingError(e);
    }
  });

  app.post('/api/tracking/buses/:id/command', { preHandler: admin }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .discriminatedUnion('type', [
        z.object({ type: z.literal('positionPeriodic'), frequency: z.number().int().min(5).max(3600) }),
        z.object({ type: z.literal('alarmArm') }),
        z.object({ type: z.literal('alarmDisarm') }),
      ])
      .parse(request.body);
    const bus = await oneBus(id);
    const tc = client();
    let queued: boolean;
    try {
      const device = await deviceOf(tc, bus);
      const types = await tc.commandTypes(device.id);
      if (!types.includes(body.type)) throw badRequest('COMMAND_UNSUPPORTED');
      const attributes = body.type === 'positionPeriodic' ? { frequency: body.frequency } : {};
      ({ queued } = await tc.sendCommand(device.id, body.type, attributes));
    } catch (e) {
      throw trackingError(e);
    }
    await writeAudit(db, {
      actor: auth.profile.id,
      universityId: bus.university_id,
      action: 'tracker_command',
      entity: 'bus',
      entityId: bus.id,
      after: { ...body, queued },
      ip: clientIp(request),
    });
    return { ok: true, queued };
  });

  /**
   * Sets up a new tracker by SMS: the phone gateway texts the tracker's SIM the APN and our server
   * address. The tracker's Traccar device is created first so it is known the moment it connects.
   */
  app.post('/api/tracking/buses/:id/setup', { preHandler: admin }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const bus = await oneBus(id);
    if (!bus.tracker_imei) throw badRequest('NO_TRACKER');
    if (!bus.tracker_sim) throw badRequest('NO_TRACKER_SIM');
    const gateway = sms();
    try {
      await syncDevices(client(), bus.university_id, [bus]);
    } catch (e) {
      throw trackingError(e);
    }
    const texts = trackerSetupTexts({
      password: cfg.TRACKER_DEVICE_PASSWORD,
      apn: cfg.TRACKER_SETUP_APN,
      host: cfg.TRACKER_SETUP_HOST,
      port: cfg.TRACKER_SETUP_PORT,
    });
    const sentAt = new Date().toISOString();
    const messages: { id: string; kind: 'apn' | 'server' }[] = [];
    try {
      for (const t of texts) messages.push({ id: (await gateway.send(bus.tracker_sim, t.text)).id, kind: t.kind });
    } catch (e) {
      if (e instanceof SmsGatewayError) throw new ApiError(502, 'SMS_GATEWAY_UNREACHABLE');
      throw e;
    }
    await writeAudit(db, {
      actor: auth.profile.id,
      universityId: bus.university_id,
      action: 'tracker_setup',
      entity: 'bus',
      entityId: bus.id,
      // the texts carry the tracker's password, so only what was sent is kept
      after: { tracker_sim: bus.tracker_sim, messages },
      ip: clientIp(request),
    });
    return { sent_at: sentAt, messages };
  });

  /** Where the setup texts are: Pending, Processed, Sent, Delivered or Failed. */
  app.get('/api/tracking/sms', { preHandler: admin }, async (request) => {
    const q = z
      .object({ id: z.union([z.string().min(1).max(64), z.array(z.string().min(1).max(64)).min(1).max(4)]) })
      .parse(request.query);
    const ids = Array.isArray(q.id) ? q.id : [q.id];
    const gateway = sms();
    try {
      return { messages: await Promise.all(ids.map((i) => gateway.status(i))) };
    } catch (e) {
      if (e instanceof SmsGatewayError) throw new ApiError(502, 'SMS_GATEWAY_UNREACHABLE');
      throw e;
    }
  });

  /** Speed limit of one bus: saved on the bus and pushed to its tracker (Traccar raises the overspeed alert). */
  app.post('/api/tracking/buses/:id/speed-limit', { preHandler: admin }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const { speed_limit_kmh } = z
      .object({ speed_limit_kmh: z.number().int().min(10).max(200).nullable() })
      .parse(request.body);
    const bus = await oneBus(id);
    const { error } = await db.from('buses').update({ speed_limit_kmh }).eq('id', id);
    if (error) throw new ApiError(500, 'INTERNAL');
    if (bus.tracker_imei && cfg.TRACCAR_URL) {
      try {
        await syncDevices(client(), bus.university_id, [{ ...bus, speed_limit_kmh }]);
      } catch (e) {
        throw trackingError(e);
      }
    }
    await writeAudit(db, {
      actor: auth.profile.id,
      universityId: bus.university_id,
      action: 'speed_limit',
      entity: 'bus',
      entityId: bus.id,
      before: { speed_limit_kmh: bus.speed_limit_kmh },
      after: { speed_limit_kmh },
      ip: clientIp(request),
    });
    return { ok: true };
  });

  /** A circular zone; every tracker of the university reports entering and leaving it. */
  app.post('/api/tracking/geofences', { preHandler: admin }, async (request) => {
    const auth = authOf(request);
    const body = z
      .object({
        university_id: z.string().uuid(),
        name: z.string().trim().min(1).max(60),
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        radius: z.number().int().min(30).max(20000),
      })
      .parse(request.body);
    const buses = await universityBuses(body.university_id);
    const tc = client();
    try {
      const geofence = await tc.createGeofence({
        name: body.name,
        area: circleArea(body.lat, body.lng, body.radius),
        attributes: { [GEOFENCE_UNIVERSITY]: body.university_id },
      });
      const devices = await syncDevices(tc, body.university_id, buses);
      for (const d of devices.values()) await tc.linkGeofence(d.id, geofence.id);
      await writeAudit(db, {
        actor: auth.profile.id,
        universityId: body.university_id,
        action: 'create',
        entity: 'geofence',
        after: { ...body, geofence_id: geofence.id },
        ip: clientIp(request),
      });
      return { id: geofence.id };
    } catch (e) {
      throw trackingError(e);
    }
  });

  app.delete('/api/tracking/geofences/:id', { preHandler: admin }, async (request) => {
    const auth = authOf(request);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(request.params);
    const tc = client();
    try {
      const geofence = (await tc.geofences()).find((g) => g.id === id);
      const universityId = geofence?.attributes?.[GEOFENCE_UNIVERSITY];
      if (!geofence || typeof universityId !== 'string') throw notFound();
      await tc.deleteGeofence(id);
      await writeAudit(db, {
        actor: auth.profile.id,
        universityId,
        action: 'delete',
        entity: 'geofence',
        before: { geofence_id: id, name: geofence.name, area: geofence.area },
        ip: clientIp(request),
      });
      return { ok: true };
    } catch (e) {
      throw trackingError(e);
    }
  });
}
