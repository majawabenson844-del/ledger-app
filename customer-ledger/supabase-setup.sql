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
  updated_at timestamptz not null default now()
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
alter table public.username_login_limits enable row level security;

revoke all on public.customer_profiles, public.customer_subscriptions,
  public.customer_ledgers, public.payment_orders, public.username_login_limits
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
    and exists (
      select 1
      from public.customer_subscriptions s
      where s.user_id = (select auth.uid())
        and (
          (s.status = 'trialing' and s.trial_ends_at > now())
          or (s.status = 'active' and s.current_period_end > now())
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
    select 1
    from public.customer_subscriptions s
    where s.user_id = current_user_id
      and (
        (s.status = 'trialing' and s.trial_ends_at > now())
        or (s.status = 'active' and s.current_period_end > now())
      )
  ) then
    raise exception 'Your trial or subscription has ended. Choose a plan to continue.'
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
