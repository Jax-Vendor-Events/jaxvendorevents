-- Jax Vendor Events · market workspace (23 Nov 2026)
-- Two-sided marketplace: organizers publish an application program for a market, vendors apply,
-- decisions and booth capacity run themselves, and every vendor keeps a season itinerary.
-- Run once in the Supabase SQL editor (or `supabase db push`). Every statement is safe to re-run.

-- gen_random_uuid() is core Postgres 13+; no extension is needed here on purpose, so this file also
-- applies to a bare Postgres (a WASM build without contrib, a test cluster) and not just Supabase.

-- ---------------------------------------------------------------------------
-- 0. helpers
-- ---------------------------------------------------------------------------
create or replace function public.jve_touch() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;

create or replace function public.jve_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins a where a.user_id = auth.uid());
$$;

-- a live plan for this login (active, inside its dates). Admins count as every plan.
create or replace function public.jve_has_tier(t text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.jve_is_admin() or exists (
    select 1 from public.memberships m
    where m.user_id = auth.uid()
      and m.tier = t
      and m.status = 'active'
      and (m.until is null or m.until >= current_date)
      and (m.starts_on is null or m.starts_on <= current_date));
$$;

grant execute on function public.jve_has_tier(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. organizer programs: one application window per listed market
-- ---------------------------------------------------------------------------
create table if not exists public.market_programs (
  id            uuid primary key default gen_random_uuid(),
  event_id      text not null,
  organizer_id  uuid not null default auth.uid() references auth.users(id) on delete cascade,
  event_name    text,
  is_open       boolean not null default true,
  opens_on      date,
  closes_on     date,
  event_date    date,
  booth_capacity int not null default 0 check (booth_capacity >= 0),  -- 0 = unlimited
  fee_cents     int not null default 0 check (fee_cents >= 0),
  booth_types   text[] not null default array['10x10','10x20','other'],
  questions     jsonb not null default '[]'::jsonb,
  auto_waitlist boolean not null default true,   -- full? approve becomes "waitlisted"
  auto_approve  boolean not null default false,  -- applications are approved until booths run out
  instructions  text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (organizer_id, event_id)
);
create index if not exists market_programs_event_idx on public.market_programs (event_id);
create index if not exists market_programs_org_idx on public.market_programs (organizer_id);

drop trigger if exists market_programs_touch on public.market_programs;
create trigger market_programs_touch before update on public.market_programs
  for each row execute function public.jve_touch();

-- what a logged-out visitor may see: the form, the fee, the deadline. No contacts, no notes.
create or replace view public.market_programs_public as
  select p.id, p.event_id, coalesce(p.event_name, 'Vendor market') as event_name,
         p.is_open, p.opens_on, p.closes_on, p.event_date, p.booth_capacity, p.fee_cents,
         p.booth_types, p.questions, p.auto_waitlist, p.instructions,
         nullif(coalesce(pr.business_name, pr.full_name), '') as organizer_name
  from public.market_programs p
  left join public.profiles pr on pr.id = p.organizer_id;

grant select on public.market_programs_public to anon, authenticated;

-- The application INSERT policy has to ask "is this program open?" — but a vendor cannot read
-- market_programs (only the organizer can). This definer function answers that one question without
-- widening what the vendor can see; without it every application would be refused by RLS.
create or replace function public.jve_program_open(pid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.market_programs p where p.id = pid and p.is_open);
$$;
grant execute on function public.jve_program_open(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. vendor applications
-- ---------------------------------------------------------------------------
create table if not exists public.market_applications (
  id            uuid primary key default gen_random_uuid(),
  program_id    uuid not null references public.market_programs(id) on delete cascade,
  event_id      text not null,
  event_name    text,
  event_date    date,
  organizer_id  uuid not null,
  vendor_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  status        text not null default 'submitted' check (status in
                 ('draft','submitted','reviewing','approved','waitlisted','declined','withdrawn','expired','attended')),
  booth_type    text,
  fee_cents     int not null default 0,
  answers       jsonb not null default '{}'::jsonb,
  contact_name  text,
  business_name text,
  email         text,
  phone         text,
  kit           jsonb,                     -- snapshot of the vendor's apply kit at submit time
  decision_note text,
  decided_at    timestamptz,
  offer_expires_at timestamptz,
  paid_at       timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (program_id, vendor_id)
);
create index if not exists market_applications_prog_idx on public.market_applications (program_id, status);
create index if not exists market_applications_vendor_idx on public.market_applications (vendor_id);
create index if not exists market_applications_org_idx on public.market_applications (organizer_id);
create index if not exists market_applications_offer_idx on public.market_applications (offer_expires_at)
  where status = 'approved';

drop trigger if exists market_applications_touch on public.market_applications;
create trigger market_applications_touch before update on public.market_applications
  for each row execute function public.jve_touch();

-- The program owns the event, fee and organizer (a vendor cannot edit them), applications
-- close on the deadline, and a booth limit turns the next approval into a waitlist place.
create or replace function public.jve_app_before() returns trigger
language plpgsql security definer set search_path = public as $$
declare p public.market_programs; taken int;
begin
  select * into p from public.market_programs where id = new.program_id;
  if not found then raise exception 'That application form no longer exists.'; end if;

  new.event_id     := p.event_id;
  new.organizer_id := p.organizer_id;
  new.event_name   := coalesce(p.event_name, new.event_name);
  new.event_date   := p.event_date;

  if tg_op = 'INSERT' then
    -- a signed-in vendor is always the applicant; the service role may import one for a vendor
    if auth.uid() is not null then new.vendor_id := auth.uid(); end if;
    new.fee_cents := p.fee_cents;
    if not p.is_open then raise exception 'Applications for this market are closed.'; end if;
    if p.closes_on is not null and p.closes_on < current_date then
      raise exception 'The application deadline has passed.';
    end if;
    if exists (select 1 from public.market_applications a
                where a.program_id = p.id and a.vendor_id = new.vendor_id) then
      raise exception 'You already applied to this market.' using errcode = '23505';
    end if;
    -- a signed-in vendor can never approve themselves; the service role may import a decided row
    if auth.uid() is not null then
      if new.status not in ('draft','submitted') then new.status := 'submitted'; end if;
      if p.auto_approve then
        select count(*) into taken from public.market_applications a
          where a.program_id = p.id and a.status = 'approved';
        new.status := case when p.booth_capacity = 0 or taken < p.booth_capacity
                           then 'approved' else 'waitlisted' end;
        if new.status = 'approved' then
          new.decided_at := now();
          new.offer_expires_at := now() + interval '7 days';
        else
          new.decision_note := 'Booths are full — you are first in line when a spot opens.';
        end if;
      end if;
    end if;
  end if;

  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    if not (public.jve_is_admin()
            or auth.uid() is null                 -- the service role (automation jobs)
            or coalesce(current_setting('jve.promote', true), '') = '1'  -- a waitlist promotion
            or auth.uid() = old.organizer_id
            or (auth.uid() = old.vendor_id and new.status = 'withdrawn')) then
      raise exception 'Only the organizer can change this decision.';
    end if;
    if new.status = 'approved' then
      select count(*) into taken from public.market_applications a
        where a.program_id = new.program_id and a.status = 'approved' and a.id <> new.id;
      if p.booth_capacity > 0 and taken >= p.booth_capacity then
        if p.auto_waitlist then
          new.status := 'waitlisted';
          new.decision_note := coalesce(new.decision_note,
            'Booths are full — you are first in line when a spot opens.');
        else
          raise exception 'All % booths are already approved.', p.booth_capacity;
        end if;
      end if;
    end if;
    new.decided_at := now();
    if new.status = 'approved' then
      new.offer_expires_at := coalesce(new.offer_expires_at, now() + interval '7 days');
    else
      new.offer_expires_at := null;
    end if;
  end if;

  if new.status = 'attended' then new.paid_at := coalesce(new.paid_at, now()); end if;
  return new;
end $$;

drop trigger if exists market_applications_before on public.market_applications;
create trigger market_applications_before before insert or update on public.market_applications
  for each row execute function public.jve_app_before();

-- Move the next person on the waitlist into a free booth. Called automatically when an
-- approval is given up, and by the hourly automation job.
create or replace function public.jve_promote_waitlist(p_program uuid) returns int
language plpgsql security definer set search_path = public as $$
declare p public.market_programs; taken int; nxt public.market_applications; moved int := 0;
begin
  select * into p from public.market_programs where id = p_program;
  if not found or p.booth_capacity = 0 then return 0; end if;
  -- lets the promotion update rows even when the caller was the vendor who withdrew
  perform set_config('jve.promote', '1', true);
  loop
    select count(*) into taken from public.market_applications
      where program_id = p_program and status = 'approved';
    exit when taken >= p.booth_capacity;
    select * into nxt from public.market_applications
      where program_id = p_program and status = 'waitlisted'
      order by created_at limit 1;
    exit when not found;
    update public.market_applications
       set status = 'approved',
           decision_note = 'A booth opened up — you are in.',
           decided_at = now(),
           offer_expires_at = now() + interval '7 days'
     where id = nxt.id;
    moved := moved + 1;
  end loop;
  perform set_config('jve.promote', '', true);
  return moved;
end $$;
revoke all on function public.jve_promote_waitlist(uuid) from public;

-- ---------------------------------------------------------------------------
-- 3. the notification outbox (the autonomous jobs write it, the site reads it)
-- ---------------------------------------------------------------------------
create table if not exists public.market_outbox (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references auth.users(id) on delete cascade,
  user_email  text,
  kind        text not null,
  subject     text not null,
  body        text not null,
  href        text,
  dedupe_key  text unique,
  send_after  timestamptz not null default now(),
  sent_at     timestamptz,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists market_outbox_user_idx on public.market_outbox (user_id, read_at);

create or replace function public.jve_app_after() returns trigger
language plpgsql security definer set search_path = public as $$
declare label text; who text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then return new; end if;
  if tg_op = 'INSERT' and new.status = 'draft' then return new; end if;
  label := coalesce(new.event_name, 'Vendor market');
  who   := coalesce(nullif(new.business_name, ''), nullif(new.contact_name, ''), 'A vendor');

  if tg_op = 'INSERT' then
    insert into public.market_outbox (user_id, kind, subject, body, href, dedupe_key)
    values (new.organizer_id, 'application_received', 'New application: ' || label,
            who || ' applied to ' || label || '. Review it in your organizer desk.',
            'desk.html', 'app:' || new.id || ':received')
    on conflict (dedupe_key) do nothing;
    insert into public.market_outbox (user_id, user_email, kind, subject, body, href, dedupe_key)
    values (new.vendor_id, new.email,
            case when new.status = 'approved' then 'application_approved' else 'application_sent' end,
            case when new.status = 'approved' then 'You are in: ' || label else 'Application sent: ' || label end,
            case when new.status = 'approved'
                 then 'Your booth is held until ' || to_char(coalesce(new.offer_expires_at, now() + interval '7 days'), 'Mon DD') || '. Pay the organizer directly.'
                 else 'Your application is in. Track it on your applications page.' end,
            'applications.html', 'app:' || new.id || ':sent')
    on conflict (dedupe_key) do nothing;
  else
    insert into public.market_outbox (user_id, user_email, kind, subject, body, href, dedupe_key)
    values (new.vendor_id, new.email, 'application_' || new.status,
            'Application ' || new.status || ': ' || label,
            case new.status
              when 'approved'  then 'You are in for ' || label || ' — your booth is held until ' ||
                                    to_char(coalesce(new.offer_expires_at, now()), 'Mon DD') || '.'
              when 'waitlisted' then 'You are on the waitlist for ' || label || '. We promote you automatically when a booth opens.'
              when 'declined'   then 'The organizer passed on this one for ' || label || '. ' ||
                                    coalesce(new.decision_note, '') || ' Plenty more markets are open.'
              when 'expired'    then 'Your booth offer for ' || label || ' expired and went to the waitlist.'
              else 'Your application for ' || label || ' is now ' || new.status || '.'
            end,
            'applications.html', 'app:' || new.id || ':' || new.status || ':' || extract(epoch from new.updated_at)::bigint)
    on conflict (dedupe_key) do nothing;
  end if;

  -- gave up an approved booth: hand it to the waitlist right away
  if tg_op = 'UPDATE' and old.status = 'approved'
     and new.status in ('declined','withdrawn','expired') then
    perform public.jve_promote_waitlist(new.program_id);
  end if;
  return new;
end $$;

drop trigger if exists market_applications_after on public.market_applications;
create trigger market_applications_after after insert or update on public.market_applications
  for each row execute function public.jve_app_after();

-- ---------------------------------------------------------------------------
-- 4. itineraries: a vendor's season, day by day
-- ---------------------------------------------------------------------------
create table if not exists public.itineraries (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null default 'My season' check (char_length(name) between 1 and 80),
  season     text,
  notes      text,
  is_public  boolean not null default false,
  share_slug text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists itineraries_owner_idx on public.itineraries (owner_id);

drop trigger if exists itineraries_touch on public.itineraries;
create trigger itineraries_touch before update on public.itineraries
  for each row execute function public.jve_touch();

create table if not exists public.itinerary_stops (
  id             uuid primary key default gen_random_uuid(),
  itinerary_id   uuid not null references public.itineraries(id) on delete cascade,
  owner_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  application_id uuid references public.market_applications(id) on delete set null,
  event_id       text,
  title          text not null check (char_length(title) between 1 and 120),
  city           text,
  on_date        date not null,
  end_date       date,
  start_time     time,
  end_time       time,
  booth          text,
  fee_cents      int not null default 0,
  status         text not null default 'planned'
                 check (status in ('planned','applied','confirmed','paid','done')),
  notes          text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists itinerary_stops_trip_idx on public.itinerary_stops (itinerary_id, on_date);
create index if not exists itinerary_stops_owner_idx on public.itinerary_stops (owner_id, on_date);

drop trigger if exists itinerary_stops_touch on public.itinerary_stops;
create trigger itinerary_stops_touch before update on public.itinerary_stops
  for each row execute function public.jve_touch();

-- free plan: one itinerary, three stops, no public link. Vendor Pro lifts both limits.
create or replace function public.jve_itinerary_limits() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- no JWT = the service role / SQL editor: plan limits apply to members, not to backend imports
  if public.jve_has_tier('vendor-pro') or auth.uid() is null then
    -- a slug is minted the first time the itinerary becomes public, on insert or on update
    if new.is_public and new.share_slug is null then
      new.share_slug := lower(substr(md5(random()::text || clock_timestamp()::text || new.id::text), 1, 20));
    end if;
    return new;
  end if;
  if new.is_public then
    raise exception 'Sharing an itinerary link is part of Vendor Pro.'
      using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' and (select count(*) from public.itineraries where owner_id = auth.uid()) >= 1 then
    raise exception 'The free plan keeps one itinerary. Vendor Pro adds unlimited seasons.'
      using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists itineraries_limits on public.itineraries;
create trigger itineraries_limits before insert or update on public.itineraries
  for each row execute function public.jve_itinerary_limits();

create or replace function public.jve_stop_limits() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- members are pinned to their own itinerary and to the plan's stop limit; the service role is not
  if auth.uid() is not null then
    new.owner_id := auth.uid();
    if not exists (select 1 from public.itineraries i
                    where i.id = new.itinerary_id and i.owner_id = auth.uid()) then
      raise exception 'That itinerary is not yours.';
    end if;
  end if;
  if auth.uid() is not null and not public.jve_has_tier('vendor-pro') then
    if (select count(*) from public.itinerary_stops where owner_id = auth.uid()) >= 3 then
      raise exception 'The free plan keeps three itinerary stops. Vendor Pro makes it unlimited.'
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists itinerary_stops_limits on public.itinerary_stops;
create trigger itinerary_stops_limits before insert on public.itinerary_stops
  for each row execute function public.jve_stop_limits();

-- the read side of a shared itinerary: date, market, town, booth, status. Nothing private.
create or replace view public.itinerary_public as
  select i.share_slug, i.name, i.season, i.notes,
         s.title, s.city, s.on_date, s.end_date, s.start_time, s.end_time, s.booth, s.status
  from public.itineraries i
  join public.itinerary_stops s on s.itinerary_id = i.id
  where i.is_public and i.share_slug is not null;

grant select on public.itinerary_public to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. row level security
-- ---------------------------------------------------------------------------
alter table public.market_programs      enable row level security;
alter table public.market_applications  enable row level security;
alter table public.market_outbox        enable row level security;
alter table public.itineraries          enable row level security;
alter table public.itinerary_stops      enable row level security;

-- programs: the organizer reads and edits their own. Organizer Plus (or admin) may create.
drop policy if exists mp_read on public.market_programs;
create policy mp_read on public.market_programs for select
  using (organizer_id = auth.uid() or public.jve_is_admin());
drop policy if exists mp_write on public.market_programs;
create policy mp_write on public.market_programs for insert
  with check (organizer_id = auth.uid() and (public.jve_has_tier('organizer-plus') or public.jve_is_admin()));
drop policy if exists mp_edit on public.market_programs;
create policy mp_edit on public.market_programs for update
  using (organizer_id = auth.uid() or public.jve_is_admin())
  with check (organizer_id = auth.uid() and (public.jve_has_tier('organizer-plus') or public.jve_is_admin()));
drop policy if exists mp_delete on public.market_programs;
create policy mp_delete on public.market_programs for delete
  using (organizer_id = auth.uid() or public.jve_is_admin());

-- applications: the vendor sees their own, the organizer sees the ones sent to them.
drop policy if exists ma_read on public.market_applications;
create policy ma_read on public.market_applications for select
  using (vendor_id = auth.uid() or organizer_id = auth.uid() or public.jve_is_admin());
drop policy if exists ma_insert on public.market_applications;
create policy ma_insert on public.market_applications for insert
  with check (vendor_id = auth.uid() and public.jve_program_open(program_id));
drop policy if exists ma_update on public.market_applications;
create policy ma_update on public.market_applications for update
  using (vendor_id = auth.uid() or organizer_id = auth.uid() or public.jve_is_admin())
  with check (vendor_id = auth.uid() or organizer_id = auth.uid() or public.jve_is_admin());
drop policy if exists ma_delete on public.market_applications;
create policy ma_delete on public.market_applications for delete
  using ((vendor_id = auth.uid() and status = 'draft') or public.jve_is_admin());

-- outbox: members read their own notifications and mark them read.
drop policy if exists mo_read on public.market_outbox;
create policy mo_read on public.market_outbox for select using (user_id = auth.uid());
drop policy if exists mo_update on public.market_outbox;
create policy mo_update on public.market_outbox for update
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- itineraries: the owner only. The public link is served by itinerary_public above.
drop policy if exists it_read on public.itineraries;
create policy it_read on public.itineraries for select
  using (owner_id = auth.uid() or public.jve_is_admin());
drop policy if exists it_write on public.itineraries;
create policy it_write on public.itineraries for insert with check (owner_id = auth.uid());
drop policy if exists it_edit on public.itineraries;
create policy it_edit on public.itineraries for update
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists it_delete on public.itineraries;
create policy it_delete on public.itineraries for delete using (owner_id = auth.uid());

drop policy if exists is_read on public.itinerary_stops;
create policy is_read on public.itinerary_stops for select
  using (owner_id = auth.uid() or public.jve_is_admin());
drop policy if exists is_write on public.itinerary_stops;
create policy is_write on public.itinerary_stops for insert with check (owner_id = auth.uid());
drop policy if exists is_edit on public.itinerary_stops;
create policy is_edit on public.itinerary_stops for update
  using (owner_id = auth.uid()) with check (owner_id = auth.uid());
drop policy if exists is_delete on public.itinerary_stops;
create policy is_delete on public.itinerary_stops for delete using (owner_id = auth.uid());

-- automation bookkeeping (service key only)
create table if not exists public.automation_runs (
  id       uuid primary key default gen_random_uuid(),
  job      text not null,
  ran_at   timestamptz not null default now(),
  changed  int not null default 0,
  note     text
);
alter table public.automation_runs enable row level security;
drop policy if exists ar_read on public.automation_runs;
create policy ar_read on public.automation_runs for select using (public.jve_is_admin());

-- Handy for the site: one call that says which plan the login has and how much room is left.
create or replace function public.my_plan() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'vendor_pro', public.jve_has_tier('vendor-pro'),
    'organizer_plus', public.jve_has_tier('organizer-plus'),
    'admin', public.jve_is_admin(),
    'itineraries', (select count(*) from public.itineraries where owner_id = auth.uid()),
    'stops', (select count(*) from public.itinerary_stops where owner_id = auth.uid()),
    'applications', (select count(*) from public.market_applications where vendor_id = auth.uid()),
    'inbox', (select count(*) from public.market_outbox where user_id = auth.uid() and read_at is null));
$$;
grant execute on function public.my_plan() to authenticated;

-- ---------------------------------------------------------------------------
-- 6. booth fee collection (Nov 24 2026)
--    An approved vendor pays the organizer the way that organizer already takes money (Square,
--    PayPal, Venmo, Cash App, Zelle, a card link, cash at the door) and records it here. The
--    organizer confirms it in the desk, which stamps paid_at and makes the booth count as paid.
--    We never hold the money: this table is the record both sides agree on. Writes go through the
--    two functions below only, so amount, market and organizer can never be invented by a browser.
-- ---------------------------------------------------------------------------
create table if not exists public.booth_payments (
  id             uuid primary key default gen_random_uuid(),
  application_id uuid not null unique references public.market_applications(id) on delete cascade,
  program_id     uuid not null references public.market_programs(id) on delete cascade,
  event_id       text not null,
  event_name     text,
  organizer_id   uuid not null,
  vendor_id      uuid not null references auth.users(id) on delete cascade,
  amount_cents   int  not null check (amount_cents >= 0),
  method         text not null default 'other' check (method in
                   ('square','paypal','venmo','cashapp','zelle','link','card','cash','other')),
  reference      text,
  status         text not null default 'claimed' check (status in ('claimed','confirmed','disputed')),
  claimed_at     timestamptz not null default now(),
  confirmed_at   timestamptz,
  updated_at     timestamptz not null default now()
);
create index if not exists booth_payments_org_idx on public.booth_payments (organizer_id, status);

drop trigger if exists booth_payments_touch on public.booth_payments;
create trigger booth_payments_touch before update on public.booth_payments
  for each row execute function public.jve_touch();

create or replace function public.booth_fee_claim(p_app uuid, p_method text default 'other', p_reference text default null)
returns json language plpgsql security definer set search_path = public as $$
declare a public.market_applications; pa public.booth_payments; m text;
begin
  select * into a from public.market_applications where id = p_app;
  if not found then raise exception 'That application no longer exists.'; end if;
  if a.vendor_id <> auth.uid() then raise exception 'That application is not yours.'; end if;
  if a.status not in ('approved','attended') then
    raise exception 'The organizer has not approved this booth yet.';
  end if;
  if coalesce(a.fee_cents,0) <= 0 then raise exception 'This market has no booth fee to collect.'; end if;
  m := lower(coalesce(nullif(trim(p_method),''),'other'));
  if m not in ('square','paypal','venmo','cashapp','zelle','link','card','cash','other') then m := 'other'; end if;

  insert into public.booth_payments as bp
    (application_id, program_id, event_id, event_name, organizer_id, vendor_id, amount_cents, method, reference)
  values (a.id, a.program_id, a.event_id, a.event_name, a.organizer_id, a.vendor_id, a.fee_cents, m,
          nullif(left(coalesce(p_reference,''),120),''))
  on conflict (application_id) do update
    set method = excluded.method,
        reference = excluded.reference,
        status = case when bp.status = 'confirmed' then 'confirmed' else 'claimed' end,
        claimed_at = case when bp.status = 'confirmed' then bp.claimed_at else now() end,
        updated_at = now()
  returning * into pa;
  return json_build_object('id', pa.id, 'status', pa.status, 'amount_cents', pa.amount_cents,
                           'method', pa.method, 'reference', pa.reference,
                           'claimed_at', pa.claimed_at, 'confirmed_at', pa.confirmed_at);
end $$;
grant execute on function public.booth_fee_claim(uuid, text, text) to authenticated;

create or replace function public.booth_fee_confirm(p_id uuid, p_ok boolean default true)
returns json language plpgsql security definer set search_path = public as $$
declare pa public.booth_payments;
begin
  select * into pa from public.booth_payments where id = p_id;
  if not found then raise exception 'That payment no longer exists.'; end if;
  if pa.organizer_id <> auth.uid() and not public.jve_is_admin() then
    raise exception 'Only the organizer on this market can confirm its booth fees.';
  end if;
  update public.booth_payments
     set status = case when p_ok then 'confirmed' else 'disputed' end,
         confirmed_at = case when p_ok then now() else null end,
         updated_at = now()
   where id = pa.id returning * into pa;
  if p_ok then
    update public.market_applications set paid_at = now() where id = pa.application_id;
  else
    update public.market_applications set paid_at = null where id = pa.application_id;
  end if;
  return json_build_object('id', pa.id, 'status', pa.status, 'confirmed_at', pa.confirmed_at);
end $$;
grant execute on function public.booth_fee_confirm(uuid, boolean) to authenticated;

alter table public.booth_payments enable row level security;
drop policy if exists bp_read on public.booth_payments;
create policy bp_read on public.booth_payments for select
  using (vendor_id = auth.uid() or organizer_id = auth.uid() or public.jve_is_admin());

-- live availability: a program opened or closed at noon should reach tabs that are already
-- open (apply-btn.js listens for these changes and re-reads the public view).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (select 1 from pg_publication_tables
                    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'market_programs') then
      alter publication supabase_realtime add table public.market_programs;
    end if;
  end if;
end $$;
