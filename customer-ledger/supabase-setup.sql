-- Run in the dedicated Supabase project for the customer-ledger app.
-- Do not run this in the existing shared-ledger project.

create table if not exists public.customer_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  first_name text not null,
  last_name text not null,
  email text not null,
  username text not null unique,
  created_at timestamptz not null default now(),
  constraint customer_profiles_username_format
    check (username = lower(username) and username ~ '^[a-z0-9._-]{3,30}$')
);

create table if not exists public.customer_subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null check (status in ('trialing', 'active', 'expired')),
  plan text check (plan in ('monthly', 'quarterly', 'yearly')),
  trial_ends_at timestamptz not null,
  current_period_end timestamptz,
  is_exempt boolean not null default false,
  exemption_ends_at timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.customer_subscriptions
  add column if not exists is_exempt boolean not null default false,
  add column if not exists exemption_ends_at timestamptz;

create table if not exists public.customer_exemption_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  reason text not null check (char_length(trim(reason)) between 10 and 2000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  requested_at timestamptz not null default now(),
  decided_at timestamptz
);

create index if not exists customer_exemption_requests_status_date_idx
  on public.customer_exemption_requests (status, requested_at desc);

create table if not exists public.customer_login_activity (
  user_id uuid primary key references auth.users(id) on delete cascade,
  first_logged_in_at timestamptz not null default now(),
  last_logged_in_at timestamptz not null default now()
);

insert into public.customer_login_activity (user_id, first_logged_in_at, last_logged_in_at)
select id, coalesce(last_sign_in_at, created_at), coalesce(last_sign_in_at, created_at)
from auth.users
where last_sign_in_at is not null
on conflict (user_id) do update
set first_logged_in_at = least(
      public.customer_login_activity.first_logged_in_at,
      excluded.first_logged_in_at
    ),
    last_logged_in_at = greatest(
      public.customer_login_activity.last_logged_in_at,
      excluded.last_logged_in_at
    );

create table if not exists public.customer_ledgers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null check (revision > 0),
  ledger_data jsonb not null,
  updated_at timestamptz not null default now(),
  constraint customer_ledgers_max_size check (octet_length(ledger_data::text) <= 5000000)
);

create table if not exists public.payment_orders (
  reference text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  plan text not null check (plan in ('monthly', 'quarterly', 'yearly')),
  amount numeric(8, 2) not null,
  poll_url text,
  status text not null default 'pending' check (status in ('pending', 'paid')),
  created_at timestamptz not null default now(),
  constraint payment_orders_plan_price check (
    (plan = 'monthly' and amount = 3)
    or (plan = 'quarterly' and amount = 10)
    or (plan = 'yearly' and amount = 20)
  )
);

create table if not exists public.username_login_limits (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null default now(),
  attempts integer not null default 1 check (attempts > 0)
);

create index if not exists username_login_limits_window_idx
  on public.username_login_limits (window_started_at);

create or replace function public.create_customer_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile_username text := lower(coalesce(new.raw_user_meta_data ->> 'username', ''));
begin
  if trim(coalesce(new.raw_user_meta_data ->> 'first_name', '')) = ''
    or trim(coalesce(new.raw_user_meta_data ->> 'last_name', '')) = ''
    or profile_username !~ '^[a-z0-9._-]{3,30}$'
    or new.email is null then
    raise exception 'A valid first name, surname, email, and username are required.'
      using errcode = '22023';
  end if;
  if profile_username = 'tina2001' then
    raise exception 'This owner username is reserved for the existing owner account.' using errcode = '42501';
  end if;

  insert into public.customer_profiles (user_id, first_name, last_name, email, username)
  values (
    new.id,
    trim(coalesce(new.raw_user_meta_data ->> 'first_name', '')),
    trim(coalesce(new.raw_user_meta_data ->> 'last_name', '')),
    lower(new.email),
    profile_username
  );

  insert into public.customer_subscriptions (user_id, status, trial_ends_at)
  values (new.id, 'trialing', now() + interval '7 days');

  return new;
end;
$$;

revoke all on function public.create_customer_account() from public, anon, authenticated;

drop trigger if exists create_customer_account_after_signup on auth.users;
create trigger create_customer_account_after_signup
  after insert on auth.users
  for each row execute function public.create_customer_account();

alter table public.customer_profiles enable row level security;
alter table public.customer_subscriptions enable row level security;
alter table public.customer_ledgers enable row level security;
alter table public.payment_orders enable row level security;
alter table public.customer_exemption_requests enable row level security;
alter table public.customer_login_activity enable row level security;
alter table public.username_login_limits enable row level security;

revoke all on public.customer_profiles, public.customer_subscriptions,
  public.customer_ledgers, public.payment_orders, public.username_login_limits,
  public.customer_exemption_requests, public.customer_login_activity
  from anon, authenticated;

grant select on public.customer_profiles, public.customer_subscriptions,
  public.customer_ledgers, public.payment_orders to authenticated;

grant select on public.customer_profiles to service_role;
grant select, insert, update, delete on public.payment_orders to service_role;

drop policy if exists "Users can read their own profile" on public.customer_profiles;
create policy "Users can read their own profile"
  on public.customer_profiles for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Users can read their own subscription" on public.customer_subscriptions;
create policy "Users can read their own subscription"
  on public.customer_subscriptions for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "Users can read their own ledger" on public.customer_ledgers;
create policy "Users can read their own ledger"
  on public.customer_ledgers for select to authenticated
  using (
    user_id = (select auth.uid())
    and (
      exists (
        select 1 from public.customer_profiles p
        where p.user_id = (select auth.uid()) and lower(p.username) = 'tina2001'
      )
      or exists (
        select 1 from public.customer_subscriptions s
        where s.user_id = (select auth.uid())
          and (
            (s.status = 'trialing' and s.trial_ends_at > now())
            or (s.status = 'active' and s.current_period_end > now())
            or (s.is_exempt and (s.exemption_ends_at is null or s.exemption_ends_at > now()))
          )
      )
    )
  );

drop policy if exists "Users can read their own payment orders" on public.payment_orders;
create policy "Users can read their own payment orders"
  on public.payment_orders for select to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.save_customer_ledger(
  p_expected_revision bigint,
  p_ledger_data jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  saved_revision bigint;
begin
  if current_user_id is null then
    raise exception 'Sign in is required to save your ledger.' using errcode = '42501';
  end if;

  if p_ledger_data is null or octet_length(p_ledger_data::text) > 5000000 then
    raise exception 'Invalid ledger data.' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.customer_profiles p
    where p.user_id = current_user_id and lower(p.username) = 'tina2001'
  ) and not exists (
    select 1
    from public.customer_subscriptions s
    where s.user_id = current_user_id
      and (
        (s.status = 'trialing' and s.trial_ends_at > now())
        or (s.status = 'active' and s.current_period_end > now())
        or (s.is_exempt and (s.exemption_ends_at is null or s.exemption_ends_at > now()))
      )
  ) then
    raise exception 'Your trial, subscription, or exemption has ended. Choose a plan or request an exemption to continue.'
      using errcode = '42501';
  end if;

  if p_expected_revision = 0 then
    insert into public.customer_ledgers (user_id, revision, ledger_data)
    values (current_user_id, 1, p_ledger_data)
    on conflict (user_id) do nothing
    returning revision into saved_revision;

    if saved_revision is null then
      raise exception 'Your ledger changed in another session. Reload the latest data.'
        using errcode = '40001';
    end if;
  else
    update public.customer_ledgers
    set revision = revision + 1,
        ledger_data = p_ledger_data,
        updated_at = now()
    where user_id = current_user_id and revision = p_expected_revision
    returning revision into saved_revision;

    if saved_revision is null then
      raise exception 'Your ledger changed in another session. Reload the latest data.'
        using errcode = '40001';
    end if;
  end if;

  return saved_revision;
end;
$$;

revoke all on function public.save_customer_ledger(bigint, jsonb) from public, anon;
grant execute on function public.save_customer_ledger(bigint, jsonb) to authenticated;

create or replace function public.complete_paynow_order(p_reference text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  order_row public.payment_orders%rowtype;
  subscription_row public.customer_subscriptions%rowtype;
  period_start timestamptz;
  period_length interval;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Payment confirmation is restricted to the payment service.'
      using errcode = '42501';
  end if;

  select * into order_row
  from public.payment_orders
  where reference = p_reference
  for update;

  if not found then
    raise exception 'Payment order was not found.' using errcode = 'P0002';
  end if;

  if order_row.status = 'paid' then
    return false;
  end if;

  select * into subscription_row
  from public.customer_subscriptions
  where user_id = order_row.user_id
  for update;

  if not found then
    raise exception 'Customer subscription was not found.' using errcode = 'P0002';
  end if;

  period_start := greatest(
    now(),
    coalesce(subscription_row.current_period_end, '-infinity'::timestamptz),
    coalesce(subscription_row.trial_ends_at, '-infinity'::timestamptz)
  );

  period_length := case order_row.plan
    when 'monthly' then interval '1 month'
    when 'quarterly' then interval '3 months'
    when 'yearly' then interval '1 year'
  end;

  update public.customer_subscriptions
  set status = 'active',
      plan = order_row.plan,
      current_period_end = period_start + period_length,
      updated_at = now()
  where user_id = order_row.user_id;

  update public.payment_orders
  set status = 'paid'
  where reference = p_reference;

  return true;
end;
$$;

revoke all on function public.complete_paynow_order(text) from public, anon, authenticated;
grant execute on function public.complete_paynow_order(text) to service_role;

create or replace function public.consume_username_login_attempt(p_fingerprint text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  attempt_count integer;
begin
  if coalesce(auth.role(), '') <> 'service_role'
    or p_fingerprint is null
    or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid login attempt request.' using errcode = '42501';
  end if;

  delete from public.username_login_limits
  where window_started_at < now() - interval '1 hour';

  insert into public.username_login_limits (fingerprint, window_started_at, attempts)
  values (p_fingerprint, now(), 1)
  on conflict (fingerprint) do update
  set window_started_at = case
        when public.username_login_limits.window_started_at < now() - interval '15 minutes' then now()
        else public.username_login_limits.window_started_at
      end,
      attempts = case
        when public.username_login_limits.window_started_at < now() - interval '15 minutes' then 1
        else public.username_login_limits.attempts + 1
      end
  returning attempts into attempt_count;

  return attempt_count <= 10;
end;
$$;

revoke all on function public.consume_username_login_attempt(text) from public, anon, authenticated;
grant execute on function public.consume_username_login_attempt(text) to service_role;

create or replace function public.clear_username_login_attempt(p_fingerprint text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
    or p_fingerprint is null
    or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid login attempt request.' using errcode = '42501';
  end if;

  delete from public.username_login_limits where fingerprint = p_fingerprint;
end;
$$;

revoke all on function public.clear_username_login_attempt(text) from public, anon, authenticated;
grant execute on function public.clear_username_login_attempt(text) to service_role;

create or replace function public.record_customer_login_activity()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
begin
  if current_user_id is null then
    raise exception 'Sign in is required.' using errcode = '42501';
  end if;

  insert into public.customer_login_activity (user_id, first_logged_in_at, last_logged_in_at)
  values (current_user_id, now(), now())
  on conflict (user_id) do update
  set last_logged_in_at = excluded.last_logged_in_at;
end;
$$;

revoke all on function public.record_customer_login_activity() from public, anon;
grant execute on function public.record_customer_login_activity() to authenticated;

create or replace function public.is_customer_ledger_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.customer_profiles p
    where p.user_id = auth.uid() and lower(p.username) = 'tina2001'
  );
$$;

revoke all on function public.is_customer_ledger_owner() from public, anon;
grant execute on function public.is_customer_ledger_owner() to authenticated;

create or replace function public.get_customer_exemption_status()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  request_row public.customer_exemption_requests%rowtype;
  subscription_row public.customer_subscriptions%rowtype;
begin
  if current_user_id is null then
    raise exception 'Sign in is required.' using errcode = '42501';
  end if;

  select * into request_row
  from public.customer_exemption_requests
  where user_id = current_user_id
  order by requested_at desc
  limit 1;

  select * into subscription_row
  from public.customer_subscriptions
  where user_id = current_user_id;

  return jsonb_build_object(
    'request_status', request_row.status,
    'request_reason', request_row.reason,
    'requested_at', request_row.requested_at,
    'is_exempt', coalesce(subscription_row.is_exempt, false)
      and (subscription_row.exemption_ends_at is null or subscription_row.exemption_ends_at > now()),
    'exemption_ends_at', subscription_row.exemption_ends_at
  );
end;
$$;

revoke all on function public.get_customer_exemption_status() from public, anon;
grant execute on function public.get_customer_exemption_status() to authenticated;

create or replace function public.submit_customer_exemption_request(p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  new_request_id uuid;
begin
  if current_user_id is null then
    raise exception 'Sign in is required.' using errcode = '42501';
  end if;
  if p_reason is null or char_length(trim(p_reason)) < 10 or char_length(trim(p_reason)) > 2000 then
    raise exception 'Please explain your request in 10 to 2000 characters.' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.customer_exemption_requests
    where user_id = current_user_id and status = 'pending'
  ) then
    raise exception 'You already have an exemption request awaiting a decision.' using errcode = '23505';
  end if;

  insert into public.customer_exemption_requests (user_id, reason)
  values (current_user_id, trim(p_reason))
  returning id into new_request_id;
  return new_request_id;
end;
$$;

revoke all on function public.submit_customer_exemption_request(text) from public, anon;
grant execute on function public.submit_customer_exemption_request(text) to authenticated;

create or replace function public.get_customer_owner_dashboard()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  dashboard jsonb;
begin
  if not public.is_customer_ledger_owner() then
    raise exception 'Owner access is required.' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'total_users', (select count(*) from public.customer_profiles),
    'logged_in_users', (select count(*) from public.customer_login_activity),
    'total_requests', (select count(*) from public.customer_exemption_requests),
    'pending_requests_count', (select count(*) from public.customer_exemption_requests where status = 'pending'),
    'pending_requests', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id,
        'first_name', p.first_name,
        'last_name', p.last_name,
        'username', p.username,
        'email', p.email,
        'reason', r.reason,
        'requested_at', r.requested_at,
        'is_exempt', coalesce(s.is_exempt, false)
          and (s.exemption_ends_at is null or s.exemption_ends_at > now()),
        'exemption_ends_at', s.exemption_ends_at
      ) order by r.requested_at)
      from public.customer_exemption_requests r
      join public.customer_profiles p on p.user_id = r.user_id
      left join public.customer_subscriptions s on s.user_id = r.user_id
      where r.status = 'pending'
    ), '[]'::jsonb)
  ) into dashboard;
  return dashboard;
end;
$$;

revoke all on function public.get_customer_owner_dashboard() from public, anon;
grant execute on function public.get_customer_owner_dashboard() to authenticated;

create or replace function public.decide_customer_exemption_request(
  p_request_id uuid,
  p_approved boolean,
  p_exemption_ends_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_user_id uuid;
begin
  if not public.is_customer_ledger_owner() then
    raise exception 'Owner access is required.' using errcode = '42501';
  end if;
  if p_request_id is null or p_approved is null then
    raise exception 'A valid request and decision are required.' using errcode = '22023';
  end if;
  if p_approved and p_exemption_ends_at is not null and p_exemption_ends_at <= now() then
    raise exception 'The exemption end date must be in the future.' using errcode = '22023';
  end if;
  if not p_approved and p_exemption_ends_at is not null then
    raise exception 'Declined requests cannot have an exemption end date.' using errcode = '22023';
  end if;

  update public.customer_exemption_requests
  set status = case when p_approved then 'approved' else 'declined' end,
      decided_at = now()
  where id = p_request_id and status = 'pending'
  returning user_id into request_user_id;

  if request_user_id is null then
    raise exception 'This request was already handled or no longer exists.' using errcode = 'P0002';
  end if;

  if p_approved then
    update public.customer_subscriptions
    set is_exempt = true,
        exemption_ends_at = p_exemption_ends_at,
        updated_at = now()
    where user_id = request_user_id;
  end if;
end;
$$;

revoke all on function public.decide_customer_exemption_request(uuid, boolean, timestamptz) from public, anon;
grant execute on function public.decide_customer_exemption_request(uuid, boolean, timestamptz) to authenticated;
