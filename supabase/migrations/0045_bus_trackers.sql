-- Bus GPS trackers (owner's request, 2026-12-03): each bus can carry one GPS tracker, identified by
-- the tracker's IMEI. Positions, events and commands live in the Traccar server; the platform only
-- stores which tracker is on which bus and the bus's speed limit (Traccar raises the overspeed alert).
-- Re-runnable.

alter table public.buses add column if not exists tracker_imei text;
alter table public.buses add column if not exists speed_limit_kmh integer;

alter table public.buses drop constraint if exists buses_tracker_imei_check;
alter table public.buses add constraint buses_tracker_imei_check
  check (tracker_imei is null or tracker_imei ~ '^[0-9]{10,20}$');

alter table public.buses drop constraint if exists buses_speed_limit_check;
alter table public.buses add constraint buses_speed_limit_check
  check (speed_limit_kmh is null or speed_limit_kmh between 10 and 200);

-- one tracker can sit on one bus only (across all universities)
create unique index if not exists buses_tracker_imei_idx on public.buses (tracker_imei) where tracker_imei is not null;
