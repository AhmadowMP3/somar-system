import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type * as Leaflet from 'leaflet';
import { Bell, Bus, CheckCircle2, Crosshair, Loader2, MapPinPlus, MessageSquareText, Radio, Settings2, Trash2 } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { formatDateTime, formatPhoneDisplay, formatTime } from '@somar/shared';
import { ConfirmDialog, Dialog, useToast } from '@/components/ui/overlay';
import { Badge, Button, Card, CardTitle, Field, Input, Select } from '@/components/ui/primitives';
import { EmptyState, PageHeader, QueryState } from '@/components/ui/states';
import { t } from '@/i18n/ar';
import { api, ApiClientError } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { readStream, type StreamEvent } from '@/lib/stream';
import { cn } from '@/lib/utils';
import { WithUniversity } from './common';

type Position = {
  lat: number;
  lng: number;
  speed_kmh: number;
  course: number;
  fix_time: string;
  server_time: string;
  valid: boolean;
  ignition: boolean | null;
  motion: boolean | null;
  alarm: string | null;
  satellites: number | null;
  power: number | null;
};

type TrackedBus = {
  id: string;
  bus_number: string;
  plate_number: string;
  is_active: boolean;
  tracker_imei: string | null;
  tracker_sim: string | null;
  speed_limit_kmh: number | null;
  tracker: { device_id: number; status: string; last_update: string | null; position: Position | null } | null;
};

type Zone = { id: number; name: string; circle: { lat: number; lng: number; radius: number } };
type TrackingData = { server_time: string; buses: TrackedBus[]; geofences: Zone[] };
type TrackEvent = {
  id: number;
  type: string;
  time: string;
  bus_id: string | null;
  bus_number: string | null;
  alarm: string | null;
  speed_kmh: number | null;
  geofence: string | null;
};

type BusState = 'moving' | 'stopped' | 'offline' | 'stale' | 'noGps' | 'noFix';

/** A position older than this is shown as old: the bus is not where the map says any more. */
const STALE_MS = 10 * 60_000;
/** Without the live feed the page polls; with it, a slow poll only keeps devices in step. */
const POLL_MS = 10_000;
const LIVE_POLL_MS = 60_000;
/** A marker glides to its new position instead of jumping. */
const GLIDE_MS = 1200;
const INTERVALS = [5, 10, 15, 20, 30, 60, 120, 300];
const COLORS: Record<BusState, string> = {
  moving: '#12805C',
  stopped: '#2B2F36',
  offline: '#8A8F98',
  stale: '#B7791F',
  noGps: '#8A8F98',
  noFix: '#8A8F98',
};

export function busState(bus: TrackedBus, now: number): BusState {
  const p = bus.tracker?.position;
  if (!bus.tracker || !p) return 'noFix';
  if (bus.tracker.status !== 'online') return 'offline';
  // connected but without a satellite fix: the point is only the last known place
  if (!p.valid) return 'noGps';
  if (now - new Date(p.fix_time).getTime() > STALE_MS) return 'stale';
  return p.speed_kmh >= 3 ? 'moving' : 'stopped';
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

export default function TrackingPage() {
  return <WithUniversity>{(universityId) => <TrackingBody universityId={universityId} />}</WithUniversity>;
}

/** A clock for "x minutes ago" and the stale check, ticking every few seconds. */
function useNow(stepMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), stepMs);
    return () => clearInterval(id);
  }, [stepMs]);
  return now;
}

/**
 * Keeps the tracking data live: positions, online state and new alerts arrive from the API's event
 * stream and are merged into the cached page data. Reconnects with backoff.
 */
function useLiveTracking(universityId: string, enabled: boolean): boolean {
  const qc = useQueryClient();
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let ctrl: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = 1000;
    const key = ['tracking', universityId];
    const patch = (busId: string, fn: (b: TrackedBus) => TrackedBus) =>
      qc.setQueryData<TrackingData>(key, (old) => (old ? { ...old, buses: old.buses.map((b) => (b.id === busId && b.tracker ? fn(b) : b)) } : old));
    const onEvent = ({ event, data }: StreamEvent) => {
      if (event === 'ready') {
        backoff = 1000;
      } else if (event === 'feed') {
        setLive((data as { up: boolean }).up);
      } else if (event === 'position') {
        const { bus_id, position } = data as { bus_id: string; position: Position | null };
        if (!position) return;
        patch(bus_id, (b) => {
          const prev = b.tracker?.position;
          if (prev && prev.fix_time > position.fix_time) return b; // an older point from the tracker's memory
          return { ...b, tracker: { ...b.tracker!, position, last_update: position.server_time } };
        });
      } else if (event === 'device') {
        const { bus_id, status, last_update } = data as { bus_id: string; status: string; last_update: string | null };
        patch(bus_id, (b) => ({ ...b, tracker: { ...b.tracker!, status, last_update } }));
      } else if (event === 'alert') {
        void qc.invalidateQueries({ queryKey: ['tracking-events', universityId] });
      }
    };
    const connect = () => {
      ctrl = new AbortController();
      readStream(`/tracking/stream?university_id=${universityId}`, onEvent, ctrl.signal)
        .catch(() => undefined)
        .finally(() => {
          setLive(false);
          if (stopped) return;
          timer = setTimeout(connect, backoff);
          backoff = Math.min(backoff * 2, 30_000);
        });
    };
    connect();
    return () => {
      stopped = true;
      ctrl?.abort();
      if (timer) clearTimeout(timer);
    };
  }, [universityId, enabled, qc]);
  return live;
}

function TrackingBody({ universityId }: { universityId: string }) {
  const tr = t.admin.tracking;
  const [streamOn, setStreamOn] = useState(false);
  const live = useLiveTracking(universityId, streamOn);
  const query = useQuery({
    queryKey: ['tracking', universityId],
    queryFn: () => api.get<TrackingData>(`/tracking?university_id=${universityId}`),
    refetchInterval: live ? LIVE_POLL_MS : POLL_MS,
    refetchIntervalInBackground: false,
    retry: (count, e) => !(e instanceof ApiClientError && e.code === 'TRACKING_OFF') && count < 2,
  });

  const hasTrackers = Boolean(query.data?.buses.some((b) => b.tracker_imei));
  useEffect(() => setStreamOn(hasTrackers), [hasTrackers]);

  if (query.error instanceof ApiClientError && query.error.code === 'TRACKING_OFF') {
    return (
      <div className="space-y-4">
        <PageHeader title={tr.title} />
        <EmptyState title={tr.off} hint={tr.offHint} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title={tr.title}
        subtitle={tr.intro}
        actions={
          hasTrackers ? (
            <Badge tone={live ? 'success' : 'warning'} data-testid="track-live">
              <Radio className={cn('h-4 w-4', live && 'animate-pulse')} aria-hidden />
              {live ? tr.live : tr.reconnecting}
            </Badge>
          ) : null
        }
      />
      <QueryState
        query={query}
        empty={(data) =>
          data.buses.some((b) => b.tracker_imei) ? null : (
            <EmptyState
              title={tr.noTrackers}
              hint={tr.noTrackersHint}
              action={
                <Button asChild variant="secondary">
                  <Link to="/admin/buses">{tr.goBuses}</Link>
                </Button>
              }
            />
          )
        }
      >
        {(data) => <Tracking universityId={universityId} data={data} />}
      </QueryState>
    </div>
  );
}

function Tracking({ universityId, data }: { universityId: string; data: TrackingData }) {
  const tr = t.admin.tracking;
  const tracked = useMemo(() => data.buses.filter((b) => b.tracker_imei), [data.buses]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<{ id: string; at: number } | null>(null);
  const [commandsFor, setCommandsFor] = useState<TrackedBus | null>(null);
  // kept by id so the dialog sees the bus's live state (it waits for the tracker to connect)
  const [setupFor, setSetupFor] = useState<string | null>(null);
  const setupBus = setupFor ? tracked.find((b) => b.id === setupFor) : undefined;
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<{ lat: number; lng: number } | null>(null);
  const shown = tracked.filter((b) => !hidden.has(b.id));
  const now = useNow();

  const toggle = (id: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-bold">{tr.filter}</p>
          <span className="flex gap-2">
            <Button size="sm" onClick={() => setHidden(new Set())} data-testid="track-all">
              {tr.all}
            </Button>
            <Button size="sm" onClick={() => setHidden(new Set(tracked.map((b) => b.id)))} data-testid="track-none">
              {tr.none}
            </Button>
          </span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label={tr.filter}>
          {tracked.map((bus) => {
            const on = !hidden.has(bus.id);
            const state = busState(bus, now);
            return (
              <button
                key={bus.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(bus.id)}
                className={cn(
                  'inline-flex min-h-[42px] items-center gap-2 rounded-full border-2 px-4 text-sm font-bold transition-colors',
                  on ? 'border-brand-ink bg-brand-ink text-on-ink' : 'border-border bg-bg text-muted',
                )}
                data-testid="track-chip"
              >
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: COLORS[state] }} aria-hidden />
                <span className="num">{bus.bus_number}</span>
              </button>
            );
          })}
        </div>
      </Card>

      <Card className="overflow-hidden p-0">
        {picking ? (
          <div className="flex items-center justify-between gap-2 bg-brand-ink px-4 py-2 text-sm font-bold text-on-ink">
            <span>{tr.addZonePick}</span>
            <Button size="sm" variant="ghost" className="text-on-ink" onClick={() => setPicking(false)}>
              {tr.cancelPick}
            </Button>
          </div>
        ) : null}
        <TrackingMap
          buses={shown}
          zones={data.geofences}
          now={now}
          focus={focus}
          picking={picking}
          draft={draft}
          onPick={(p) => {
            setPicking(false);
            setDraft(p);
          }}
        />
      </Card>

      <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="track-list">
        {shown.map((bus) => (
          <li key={bus.id}>
            <BusTrackCard
              bus={bus}
              now={now}
              onFocus={() => setFocus({ id: bus.id, at: Date.now() })}
              onCommands={() => setCommandsFor(bus)}
              onSetup={() => setSetupFor(bus.id)}
            />
          </li>
        ))}
      </ul>

      <div className="grid gap-4 lg:grid-cols-2">
        <EventsCard universityId={universityId} busIds={new Set(shown.map((b) => b.id))} />
        <ZonesCard universityId={universityId} zones={data.geofences} onAdd={() => setPicking(true)} />
      </div>

      {commandsFor ? <CommandsDialog bus={commandsFor} universityId={universityId} onClose={() => setCommandsFor(null)} /> : null}
      {setupBus ? <SetupDialog bus={setupBus} onClose={() => setSetupFor(null)} /> : null}
      {draft ? <ZoneDialog universityId={universityId} point={draft} onClose={() => setDraft(null)} /> : null}
    </div>
  );
}

const glides = new WeakMap<Leaflet.Marker, number>();

/** Moves a marker smoothly to a new point (a jump when it is far, e.g. after a long gap). */
function glide(marker: Leaflet.Marker, to: [number, number]) {
  const from = marker.getLatLng();
  const dLat = to[0] - from.lat;
  const dLng = to[1] - from.lng;
  if (Math.abs(dLat) < 1e-7 && Math.abs(dLng) < 1e-7) return;
  const running = glides.get(marker);
  if (running) cancelAnimationFrame(running);
  if (Math.abs(dLat) > 0.05 || Math.abs(dLng) > 0.05 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    marker.setLatLng(to);
    return;
  }
  const start = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - start) / GLIDE_MS);
    const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    marker.setLatLng([from.lat + dLat * e, from.lng + dLng * e]);
    if (k < 1) glides.set(marker, requestAnimationFrame(step));
    else glides.delete(marker);
  };
  glides.set(marker, requestAnimationFrame(step));
}

function TrackingMap({
  buses,
  zones,
  now,
  focus,
  picking,
  draft,
  onPick,
}: {
  buses: TrackedBus[];
  zones: Zone[];
  now: number;
  focus: { id: string; at: number } | null;
  picking: boolean;
  draft: { lat: number; lng: number } | null;
  onPick: (p: { lat: number; lng: number }) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const lib = useRef<typeof Leaflet | null>(null);
  const map = useRef<Leaflet.Map | null>(null);
  const busLayer = useRef<Leaflet.LayerGroup | null>(null);
  const zoneLayer = useRef<Leaflet.LayerGroup | null>(null);
  const markers = useRef(new Map<string, Leaflet.Marker>());
  const icons = useRef(new Map<string, string>());
  const fitted = useRef(false);
  const pickRef = useRef({ picking, onPick });
  pickRef.current = { picking, onPick };
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let disposed = false;
    void Promise.all([import('leaflet'), import('leaflet/dist/leaflet.css')]).then(([L]) => {
      if (disposed || !ref.current) return;
      lib.current = L;
      const m = L.map(ref.current, { zoomControl: true }).setView([36.2, 37.15], 12);
      m.attributionControl.setPrefix(false);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(m);
      zoneLayer.current = L.layerGroup().addTo(m);
      busLayer.current = L.layerGroup().addTo(m);
      m.on('click', (e: Leaflet.LeafletMouseEvent) => {
        if (pickRef.current.picking) pickRef.current.onPick({ lat: e.latlng.lat, lng: e.latlng.lng });
      });
      map.current = m;
      setReady(true);
    });
    return () => {
      disposed = true;
      map.current?.remove();
      map.current = null;
    };
  }, []);

  useEffect(() => {
    const L = lib.current;
    const layer = busLayer.current;
    if (!ready || !L || !layer || !map.current) return;
    const seen = new Set<string>();
    const points: [number, number][] = [];
    for (const bus of buses) {
      const p = bus.tracker?.position;
      if (!p) continue;
      seen.add(bus.id);
      const state = busState(bus, now);
      const color = COLORS[state];
      const sos = p.alarm === 'sos';
      const unsure = state === 'noGps' || state === 'offline' || state === 'stale';
      const arrow =
        state === 'moving'
          ? `<span style="display:inline-block;transform:rotate(${p.course}deg);margin-inline-start:4px">&#x25B2;</span>`
          : '';
      const html = `<span style="display:inline-flex;align-items:center;white-space:nowrap;padding:4px 10px;border-radius:9999px;background:${color};color:#fff;font:700 13px/1 system-ui,sans-serif;border:2px solid ${sos ? '#B0121D' : '#fff'};box-shadow:0 1px 5px rgba(0,0,0,.4);opacity:${unsure ? 0.7 : 1};${state === 'noGps' ? 'border-style:dashed;' : ''}transform:translate(-50%,-50%)">&#x1F68C; ${escapeHtml(bus.bus_number)}${arrow}</span>`;
      const popup =
        `<div dir="rtl" style="text-align:right"><b>${escapeHtml(bus.bus_number)}</b> · ${escapeHtml(bus.plate_number)}<br/>` +
        `${escapeHtml(t.admin.tracking.speed)}: ${p.speed_kmh} · ${escapeHtml(formatTime(p.fix_time))}</div>`;
      const existing = markers.current.get(bus.id);
      if (existing) {
        if (icons.current.get(bus.id) !== html) {
          existing.setIcon(L.divIcon({ className: 'bus-marker', html, iconSize: [0, 0] }));
          icons.current.set(bus.id, html);
        }
        existing.setPopupContent(popup);
        glide(existing, [p.lat, p.lng]);
      } else {
        const marker = L.marker([p.lat, p.lng], { icon: L.divIcon({ className: 'bus-marker', html, iconSize: [0, 0] }), title: bus.bus_number })
          .bindPopup(popup)
          .addTo(layer);
        markers.current.set(bus.id, marker);
        icons.current.set(bus.id, html);
      }
      points.push([p.lat, p.lng]);
    }
    for (const [id, marker] of markers.current) {
      if (seen.has(id)) continue;
      layer.removeLayer(marker);
      markers.current.delete(id);
      icons.current.delete(id);
    }
    if (!fitted.current && points.length) {
      fitted.current = true;
      map.current.fitBounds(L.latLngBounds(points), { padding: [48, 48], maxZoom: 15 });
    }
  }, [ready, buses, now]);

  useEffect(() => {
    const L = lib.current;
    const layer = zoneLayer.current;
    if (!ready || !L || !layer) return;
    layer.clearLayers();
    for (const z of zones) {
      L.circle([z.circle.lat, z.circle.lng], { radius: z.circle.radius, color: '#2B2F36', weight: 2, fillOpacity: 0.08 })
        .bindTooltip(z.name, { direction: 'center', permanent: false })
        .addTo(layer);
    }
    if (draft) L.circle([draft.lat, draft.lng], { radius: 300, color: '#B0121D', dashArray: '6 6', fillOpacity: 0.1 }).addTo(layer);
  }, [ready, zones, draft]);

  useEffect(() => {
    if (!focus || !map.current) return;
    const marker = markers.current.get(focus.id);
    if (!marker) return;
    map.current.setView(marker.getLatLng(), Math.max(map.current.getZoom(), 15));
    marker.openPopup();
    ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focus]);

  return <div ref={ref} className={cn(
        // isolate keeps Leaflet's own z-indexes (400–1000) inside the map, under dialogs and the app header
        'relative isolate z-0 h-[55dvh] min-h-[300px] w-full sm:h-[60vh] sm:min-h-[360px]',
        picking && 'cursor-crosshair',
      )} data-testid="track-map" />;
}

function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'الآن';
  if (min < 60) return `منذ ${min} د`;
  const h = Math.round(min / 60);
  if (h < 48) return `منذ ${h} س`;
  return `منذ ${Math.round(h / 24)} يوم`;
}

function BusTrackCard({
  bus,
  now,
  onFocus,
  onCommands,
  onSetup,
}: {
  bus: TrackedBus;
  now: number;
  onFocus: () => void;
  onCommands: () => void;
  onSetup: () => void;
}) {
  const tr = t.admin.tracking;
  const state = busState(bus, now);
  const p = bus.tracker?.position;
  const tone = state === 'moving' ? 'success' : state === 'stopped' ? 'info' : state === 'stale' || state === 'noGps' ? 'warning' : 'neutral';
  const alarm = p?.alarm ? (tr.alarm[p.alarm] ?? p.alarm) : null;
  return (
    <Card className="space-y-3 p-4" data-testid="track-card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-lg font-extrabold">
            <Bus className="h-5 w-5 shrink-0 text-brand-ink" aria-hidden />
            <span className="num truncate">{bus.bus_number}</span>
          </p>
          <p className="num font-mono text-sm text-muted">{bus.plate_number}</p>
        </div>
        <Badge tone={tone} data-testid="track-state">
          {tr[state]}
        </Badge>
      </div>
      {alarm ? (
        <p className="flex items-center gap-2 rounded-xl bg-danger/10 px-3 py-2 text-sm font-bold text-danger">
          <Bell className="h-4 w-4" aria-hidden />
          {alarm}
        </p>
      ) : null}
      {p ? (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm [&>dd]:text-left">
          <dt className="text-muted">{tr.speed}</dt>
          <dd className="num font-semibold">{tr.kmh(p.speed_kmh)}</dd>
          <dt className="text-muted">{tr.lastFix}</dt>
          {p.valid ? (
            <dd className="num font-semibold" title={formatDateTime(p.fix_time)}>
              {ago(now - new Date(p.fix_time).getTime())}
            </dd>
          ) : (
            <dd className="font-semibold text-warning">{tr.noGpsHint}</dd>
          )}
          {p.ignition != null ? (
            <>
              <dt className="text-muted">{tr.ignition}</dt>
              <dd className="font-semibold">{p.ignition ? tr.ignitionOn : tr.ignitionOff}</dd>
            </>
          ) : null}
          <dt className="text-muted">{tr.speedLimit}</dt>
          <dd className="num font-semibold">{bus.speed_limit_kmh ? tr.kmh(bus.speed_limit_kmh) : tr.speedLimitNone}</dd>
          {bus.tracker?.last_update ? (
            <>
              <dt className="text-muted">{tr.lastContact}</dt>
              <dd className="num font-semibold" title={formatDateTime(bus.tracker.last_update)}>
                {ago(now - new Date(bus.tracker.last_update).getTime())}
              </dd>
            </>
          ) : null}
        </dl>
      ) : (
        <p className="text-sm text-muted">{tr.noFix}</p>
      )}
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        <Button size="sm" onClick={onFocus} disabled={!p} data-testid="track-focus">
          <Crosshair className="h-4 w-4" aria-hidden />
          {tr.showOnMap}
        </Button>
        <Button size="sm" variant="secondary" onClick={onCommands} disabled={!bus.tracker} data-testid="track-commands">
          <Settings2 className="h-4 w-4" aria-hidden />
          {tr.commands}
        </Button>
        <Button
          size="sm"
          // a tracker that never reached the platform needs setting up first
          variant={state === 'noFix' && bus.tracker?.status !== 'online' ? 'secondary' : 'outline'}
          className="col-span-2"
          onClick={onSetup}
          data-testid="track-setup"
        >
          <MessageSquareText className="h-4 w-4" aria-hidden />
          {tr.setup}
        </Button>
      </div>
    </Card>
  );
}

function CommandsDialog({ bus, universityId, onClose }: { bus: TrackedBus; universityId: string; onClose: () => void }) {
  const tr = t.admin.tracking;
  const toast = useToast();
  const qc = useQueryClient();
  const ids = { interval: useId(), limit: useId() };
  const [frequency, setFrequency] = useState('30');
  const [limit, setLimit] = useState(bus.speed_limit_kmh ? String(bus.speed_limit_kmh) : '');
  const commands = useQuery({
    queryKey: ['tracking-commands', bus.id],
    queryFn: () => api.get<{ commands: string[] }>(`/tracking/buses/${bus.id}/commands`),
  });
  const send = useMutation({
    mutationFn: (body: { type: string; frequency?: number }) => api.post<{ queued: boolean }>(`/tracking/buses/${bus.id}/command`, body),
    onSuccess: (res) => (res.queued ? toast.success(tr.commandQueued) : toast.success(tr.commandSent)),
    onError: (e) => toast.error(errorMessage(e)),
  });
  const limitNum = limit.trim() === '' ? null : Number(limit);
  const limitValid = limitNum === null || (Number.isInteger(limitNum) && limitNum >= 10 && limitNum <= 200);
  const saveLimit = useMutation({
    mutationFn: () => api.post(`/tracking/buses/${bus.id}/speed-limit`, { speed_limit_kmh: limitNum }),
    onSuccess: () => {
      toast.success(tr.speedLimitSaved);
      void qc.invalidateQueries({ queryKey: ['tracking', universityId] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const has = (c: string) => commands.data?.commands.includes(c);
  const submitLimit = (e: FormEvent) => {
    e.preventDefault();
    if (limitValid) saveLimit.mutate();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={tr.commandsTitle(bus.bus_number)}>
      <div className="space-y-5">
        <form className="space-y-2" onSubmit={submitLimit}>
          <Field label={tr.speedLimit} htmlFor={ids.limit} hint={tr.speedLimitHint}>
            <div className="flex gap-2">
              <Input
                id={ids.limit}
                type="number"
                inputMode="numeric"
                min={10}
                max={200}
                className="min-w-0 flex-1 sm:max-w-[10rem] sm:flex-none"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                data-testid="track-speed-limit"
              />
              <Button type="submit" size="sm" variant="secondary" disabled={!limitValid || saveLimit.isPending}>
                {saveLimit.isPending ? t.common.saving : t.common.save}
              </Button>
            </div>
          </Field>
        </form>

        <div className="space-y-3 border-t border-border pt-4">
          <p className="font-bold">{tr.commands}</p>
          {commands.isLoading ? <p className="text-sm text-muted">{tr.commandsLoading}</p> : null}
          {commands.error ? <p className="text-sm text-danger">{errorMessage(commands.error)}</p> : null}
          {commands.data && !commands.data.commands.length ? <p className="text-sm text-muted">{tr.commandsNone}</p> : null}
          {has('positionPeriodic') ? (
            <Field label={tr.positionPeriodic} htmlFor={ids.interval} hint={tr.positionPeriodicHint}>
              <div className="flex gap-2">
                <Select id={ids.interval} className="min-w-0 flex-1 sm:max-w-[12rem] sm:flex-none" value={frequency} onChange={(e) => setFrequency(e.target.value)}>
                  {INTERVALS.map((s) => (
                    <option key={s} value={s}>
                      {tr.seconds(s)}
                    </option>
                  ))}
                </Select>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={send.isPending}
                  onClick={() => send.mutate({ type: 'positionPeriodic', frequency: Number(frequency) })}
                  data-testid="track-send-interval"
                >
                  {tr.send}
                </Button>
              </div>
            </Field>
          ) : null}
          {has('alarmArm') || has('alarmDisarm') ? (
            <div className="space-y-2">
              <p className="text-sm text-muted">{tr.alarmArmHint}</p>
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                {has('alarmArm') ? (
                  <Button size="sm" disabled={send.isPending} onClick={() => send.mutate({ type: 'alarmArm' })}>
                    {tr.alarmArm}
                  </Button>
                ) : null}
                {has('alarmDisarm') ? (
                  <Button size="sm" disabled={send.isPending} onClick={() => send.mutate({ type: 'alarmDisarm' })}>
                    {tr.alarmDisarm}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        <div className="flex justify-end">
          <Button className="w-full sm:w-auto" onClick={onClose}>
            {t.common.close}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type SmsState = 'Pending' | 'Processed' | 'Sent' | 'Delivered' | 'Failed' | 'Cancelling' | 'Cancelled';
type SetupResult = { sent_at: string; messages: { id: string; kind: 'apn' | 'server' }[] };

/** States after which a text will not change any more. */
const SMS_DONE = new Set<SmsState>(['Delivered', 'Failed', 'Cancelled']);
/** After this long without the tracker connecting, the dialog suggests checking it and sending again. */
const SETUP_SLOW_MS = 4 * 60_000;

/**
 * Texts a new tracker its settings through the platform's phone gateway, shows where each text is,
 * then waits for the tracker to reach the platform (read from the live bus state).
 */
function SetupDialog({ bus, onClose }: { bus: TrackedBus; onClose: () => void }) {
  const tr = t.admin.tracking;
  const toast = useToast();
  const [result, setResult] = useState<SetupResult | null>(null);
  const now = useNow();
  const send = useMutation({
    mutationFn: () => api.post<SetupResult>(`/tracking/buses/${bus.id}/setup`),
    onSuccess: setResult,
    onError: (e) => toast.error(errorMessage(e)),
  });
  const ids = result?.messages.map((m) => m.id) ?? [];
  const sms = useQuery({
    queryKey: ['tracking-sms', ...ids],
    enabled: ids.length > 0,
    queryFn: () =>
      api.get<{ messages: { id: string; state: SmsState }[] }>(`/tracking/sms?${ids.map((i) => `id=${encodeURIComponent(i)}`).join('&')}`),
    refetchInterval: (q) => (q.state.data?.messages.every((m) => SMS_DONE.has(m.state)) ? false : 3000),
  });
  const stateOf = (id: string) => sms.data?.messages.find((m) => m.id === id)?.state ?? 'Pending';
  const lastUpdate = bus.tracker?.last_update ? Date.parse(bus.tracker.last_update) : 0;
  const connected = Boolean(result && bus.tracker?.status === 'online' && lastUpdate >= Date.parse(result.sent_at));
  const failed = ids.some((i) => stateOf(i) === 'Failed');
  const slow = Boolean(result && !connected && now - Date.parse(result.sent_at) > SETUP_SLOW_MS);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={tr.setupTitle(bus.bus_number)}>
      <div className="space-y-4" data-testid="setup-dialog">
        {!bus.tracker_sim ? (
          <div className="space-y-3">
            <p className="text-sm">{tr.setupNoSim}</p>
            <Button asChild variant="secondary" className="w-full sm:w-auto">
              <Link to="/admin/buses">{tr.goBuses}</Link>
            </Button>
          </div>
        ) : (
          <>
            <p className="text-sm">{tr.setupIntro(formatPhoneDisplay(bus.tracker_sim))}</p>
            {!result ? <p className="text-sm text-muted">{tr.setupBefore}</p> : null}
            {result ? (
              <ul className="divide-y divide-border rounded-xl border border-border text-sm" data-testid="setup-sms">
                {result.messages.map((m) => {
                  const st = stateOf(m.id);
                  return (
                    <li key={m.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <span className="font-semibold">{tr.setupSms[m.kind]}</span>
                      <span className={cn('font-semibold', st === 'Failed' ? 'text-danger' : st === 'Delivered' ? 'text-success' : 'text-muted')}>
                        {tr.smsState[st] ?? st}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {result && !failed ? (
              connected ? (
                <div className="space-y-1 rounded-xl bg-success/10 px-3 py-2 text-sm" data-testid="setup-connected">
                  <p className="flex items-center gap-2 font-bold text-success">
                    <CheckCircle2 className="h-4 w-4" aria-hidden />
                    {tr.setupConnected}
                  </p>
                  <p>{tr.setupConnectedHint}</p>
                </div>
              ) : (
                <p className="flex items-center gap-2 text-sm text-muted">
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
                  {slow ? tr.setupSlow : tr.setupWaiting}
                </p>
              )
            ) : null}
          </>
        )}
        <div className="grid grid-cols-2 gap-3 sm:flex sm:justify-end">
          <Button onClick={onClose} className={cn(!bus.tracker_sim && 'col-span-2')}>
            {t.common.close}
          </Button>
          {bus.tracker_sim && !connected ? (
            <Button variant="secondary" disabled={send.isPending} onClick={() => send.mutate()} data-testid="setup-send">
              {send.isPending ? t.common.saving : result ? tr.setupResend : tr.setupSend}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

function EventsCard({ universityId, busIds }: { universityId: string; busIds: Set<string> }) {
  const tr = t.admin.tracking;
  const [hours, setHours] = useState(24);
  const id = useId();
  const query = useQuery({
    queryKey: ['tracking-events', universityId, hours],
    queryFn: () => api.get<{ events: TrackEvent[] }>(`/tracking/events?university_id=${universityId}&hours=${hours}`),
    refetchInterval: 30_000,
  });
  const rows = (query.data?.events ?? []).filter((e) => !e.bus_id || busIds.has(e.bus_id));
  const label = (e: TrackEvent) => {
    if (e.type === 'alarm') return e.alarm ? (tr.alarm[e.alarm] ?? e.alarm) : tr.eventType.alarm;
    return tr.eventType[e.type] ?? e.type;
  };
  const danger = (e: TrackEvent) => e.type === 'alarm' || e.type === 'deviceOverspeed';
  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="mb-0">{tr.events}</CardTitle>
        <label className="flex items-center gap-2 text-sm" htmlFor={id}>
          {tr.eventsHours}
          <Select id={id} className="w-auto" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
            {[6, 24, 72, 168].map((h) => (
              <option key={h} value={h}>
                {tr.hours(h)}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <QueryState query={query} empty={() => (rows.length ? null : <p className="text-sm text-muted">{tr.eventsEmpty}</p>)}>
        {() => (
          <ul className="max-h-96 divide-y divide-border overflow-y-auto rounded-xl border border-border text-sm" data-testid="track-events">
            {rows.map((e) => (
              <li key={e.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="min-w-0">
                  <span className={cn('block font-semibold', danger(e) && 'text-danger')}>
                    {label(e)}
                    {e.geofence ? ` «${e.geofence}»` : ''}
                    {e.speed_kmh ? ` — ${tr.kmh(e.speed_kmh)}` : ''}
                  </span>
                  <span className="num text-xs text-muted">{e.bus_number}</span>
                </span>
                <span className="num shrink-0 text-muted">{formatDateTime(e.time)}</span>
              </li>
            ))}
          </ul>
        )}
      </QueryState>
    </Card>
  );
}

function ZonesCard({ universityId, zones, onAdd }: { universityId: string; zones: Zone[]; onAdd: () => void }) {
  const tr = t.admin.tracking;
  const toast = useToast();
  const qc = useQueryClient();
  const [deleting, setDeleting] = useState<Zone | null>(null);
  const remove = useMutation({
    mutationFn: (z: Zone) => api.delete(`/tracking/geofences/${z.id}`),
    onSuccess: () => {
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['tracking', universityId] });
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <CardTitle className="mb-0">{tr.zones}</CardTitle>
        <Button size="sm" variant="secondary" onClick={onAdd} data-testid="zone-add">
          <MapPinPlus className="h-4 w-4" aria-hidden />
          {tr.addZone}
        </Button>
      </div>
      <p className="text-sm text-muted">{tr.zonesHint}</p>
      {zones.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border text-sm" data-testid="zone-list">
          {zones.map((z) => (
            <li key={z.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="font-semibold">
                {z.name} <span className="num text-xs text-muted">({z.circle.radius} م)</span>
              </span>
              <Button size="icon" variant="ghost" className="text-danger" aria-label={t.common.delete} onClick={() => setDeleting(z)}>
                <Trash2 className="h-4 w-4" aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">{tr.zonesEmpty}</p>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={tr.zoneDeleteTitle}
        body={deleting ? tr.zoneDeleteConfirm(deleting.name) : ''}
        confirmLabel={t.common.delete}
        danger
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </Card>
  );
}

function ZoneDialog({ universityId, point, onClose }: { universityId: string; point: { lat: number; lng: number }; onClose: () => void }) {
  const tr = t.admin.tracking;
  const toast = useToast();
  const qc = useQueryClient();
  const ids = { name: useId(), radius: useId() };
  const [name, setName] = useState('');
  const [radius, setRadius] = useState('300');
  const r = Number(radius);
  const valid = name.trim().length > 0 && name.trim().length <= 60 && Number.isInteger(r) && r >= 30 && r <= 20000;
  const save = useMutation({
    mutationFn: () => api.post('/tracking/geofences', { university_id: universityId, name: name.trim(), lat: point.lat, lng: point.lng, radius: r }),
    onSuccess: () => {
      toast.success(tr.zoneSaved);
      void qc.invalidateQueries({ queryKey: ['tracking', universityId] });
      onClose();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) save.mutate();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={tr.addZone}>
      <form className="space-y-4" onSubmit={submit}>
        <Field label={tr.zoneName} htmlFor={ids.name}>
          <Input id={ids.name} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} required data-testid="zone-name" />
        </Field>
        <Field label={tr.zoneRadius} htmlFor={ids.radius}>
          <Input
            id={ids.radius}
            type="number"
            inputMode="numeric"
            min={30}
            max={20000}
            value={radius}
            onChange={(e) => setRadius(e.target.value)}
            required
            data-testid="zone-radius"
          />
        </Field>
        <div className="grid grid-cols-2 gap-3 sm:flex sm:justify-end">
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant="secondary" disabled={!valid || save.isPending} data-testid="zone-save">
            {save.isPending ? t.common.saving : t.common.save}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
