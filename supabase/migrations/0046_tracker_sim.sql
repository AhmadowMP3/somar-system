-- The phone number of the SIM inside each bus's GPS tracker (owner's request, 2026-12-03). The
-- platform texts the tracker its server address and APN through an Android phone gateway, so a new
-- tracker needs no manual SMS setup. Stored in international form (+9639XXXXXXXX). Re-runnable.

alter table public.buses add column if not exists tracker_sim text;

alter table public.buses drop constraint if exists buses_tracker_sim_check;
alter table public.buses add constraint buses_tracker_sim_check
  check (tracker_sim is null or tracker_sim ~ '^\+[1-9][0-9]{7,14}$');

-- one SIM sits in one tracker only
create unique index if not exists buses_tracker_sim_idx on public.buses (tracker_sim) where tracker_sim is not null;
