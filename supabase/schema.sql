-- TEMPO PostgreSQL Schema for Unique Usernames, Profile Pictures & Email/Username Login
-- Run this once in Supabase Dashboard -> SQL Editor.

create table if not exists public.profiles (
  id uuid primary key,
  email text not null unique,
  username text,
  username_lower text generated always as (
    case
      when username is null or btrim(username) = '' then null
      else lower(btrim(username))
    end
  ) stored,
  full_name text not null default '',
  avatar_url text not null default '',
  password_hash text not null default '',
  role text not null default 'member' check (role in ('member', 'admin')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists profiles_username_lower_uidx
  on public.profiles (username_lower)
  where username_lower is not null;

alter table public.profiles enable row level security;

drop policy if exists "Authenticated users can view profiles" on public.profiles;
create policy "Authenticated users can view profiles"
  on public.profiles
  for select
  to authenticated
  using (true);

drop policy if exists "Users can insert own profile" on public.profiles;
create policy "Users can insert own profile"
  on public.profiles
  for insert
  to authenticated
  with check (auth.uid() = id);

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles
  for update
  to authenticated
  using (auth.uid() = id)
  with check (auth.uid() = id);

create or replace function public.is_username_available(
  candidate_username text,
  exclude_user_id uuid default null
)
returns boolean
language sql
security definer
set search_path = public
as $$
  select not exists (
    select 1
    from public.profiles
    where username_lower = lower(btrim(candidate_username))
      and (exclude_user_id is null or id <> exclude_user_id)
  );
$$;

create or replace function public.lookup_profile_email(identifier text)
returns text
language sql
security definer
set search_path = public
as $$
  select email
  from public.profiles
  where lower(email) = lower(btrim(identifier))
     or username_lower = lower(btrim(identifier))
  limit 1;
$$;

create or replace function public.verify_profile_login(
  identifier text,
  candidate_password_hash text
)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select to_jsonb(result_row)
  from (
    select
      id,
      email,
      username,
      full_name,
      avatar_url,
      role,
      created_at
    from public.profiles
    where (lower(email) = lower(btrim(identifier)) or username_lower = lower(btrim(identifier)))
      and password_hash <> ''
      and password_hash = candidate_password_hash
    limit 1
  ) as result_row;
$$;

create or replace function public.upsert_my_profile(
  p_username text default null,
  p_full_name text default null,
  p_avatar_url text default null,
  p_password_hash text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_clean_username text := nullif(btrim(coalesce(p_username, '')), '');
  v_role text;
  v_row jsonb;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select email into v_email from auth.users where id = v_uid;
  if v_email is null then
    raise exception 'Authenticated user email not found';
  end if;

  v_role := case
    when lower(btrim(v_email)) in ('ezraambaw@gmail.com', 'axelapr7@gmail.com') then 'admin'
    else 'member'
  end;

  insert into public.profiles (
    id, email, username, full_name, avatar_url, password_hash, role, updated_at
  )
  values (
    v_uid,
    lower(btrim(v_email)),
    v_clean_username,
    coalesce(p_full_name, v_clean_username, ''),
    coalesce(p_avatar_url, ''),
    coalesce(p_password_hash, ''),
    v_role,
    now()
  )
  on conflict (id) do update set
    email = lower(btrim(excluded.email)),
    username = coalesce(v_clean_username, public.profiles.username),
    full_name = case
      when p_full_name is not null then p_full_name
      when v_clean_username is not null and public.profiles.full_name = '' then v_clean_username
      else public.profiles.full_name
    end,
    avatar_url = coalesce(p_avatar_url, public.profiles.avatar_url),
    password_hash = coalesce(nullif(p_password_hash, ''), public.profiles.password_hash),
    role = v_role,
    updated_at = now();

  select to_jsonb(r) into v_row
  from (
    select id, email, username, full_name, avatar_url, role, created_at
    from public.profiles
    where id = v_uid
  ) as r;

  return v_row;
end;
$$;

grant execute on function public.is_username_available(text, uuid) to anon, authenticated;
grant execute on function public.lookup_profile_email(text) to anon, authenticated;
grant execute on function public.verify_profile_login(text, text) to anon, authenticated;
grant execute on function public.upsert_my_profile(text, text, text, text) to authenticated;

-- App installations / active user heartbeats (counts both signed-in & local-only app users)
create table if not exists public.app_clients (
  client_id text primary key,
  runtime text not null default 'web',
  app_version text not null default '1.5.0',
  linked_email text not null default '',
  linked_username text not null default '',
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

alter table public.app_clients enable row level security;

-- Core + dynamically added verified admins
create table if not exists public.admin_allowlist (
  email text primary key,
  username text not null default '',
  added_by text not null default '',
  is_core boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.admin_allowlist enable row level security;

insert into public.admin_allowlist (email, username, added_by, is_core)
values
  ('ezraambaw@gmail.com', '', 'system', true),
  ('axelapr7@gmail.com', '', 'system', true)
on conflict (email) do update set is_core = true;

create or replace function public.is_admin_account(
  p_email text default null,
  p_username text default null
)
returns boolean
language sql
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.admin_allowlist a
    where (p_email is not null and a.email = lower(btrim(p_email)))
       or (
         p_username is not null
         and exists (
           select 1 from public.profiles p
           where p.username_lower = lower(btrim(p_username))
             and lower(p.email) = a.email
         )
       )
  );
$$;

create or replace function public.get_admin_allowlist()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'email', email,
        'username', username,
        'added_by', added_by,
        'is_core', is_core,
        'created_at', created_at
      )
      order by is_core desc, created_at asc
    ),
    '[]'::jsonb
  )
  from public.admin_allowlist;
$$;

create or replace function public.record_app_heartbeat(
  p_client_id text,
  p_runtime text default 'web',
  p_app_version text default '1.5.0',
  p_email text default '',
  p_username text default ''
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(btrim(p_client_id), '') = '' then
    return;
  end if;

  insert into public.app_clients (
    client_id, runtime, app_version, linked_email, linked_username, first_seen_at, last_seen_at
  )
  values (
    btrim(p_client_id),
    coalesce(nullif(btrim(p_runtime), ''), 'web'),
    coalesce(nullif(btrim(p_app_version), ''), '1.5.0'),
    lower(btrim(coalesce(p_email, ''))),
    btrim(coalesce(p_username, '')),
    now(),
    now()
  )
  on conflict (client_id) do update set
    runtime = excluded.runtime,
    app_version = excluded.app_version,
    linked_email = case when excluded.linked_email <> '' then excluded.linked_email else public.app_clients.linked_email end,
    linked_username = case when excluded.linked_username <> '' then excluded.linked_username else public.app_clients.linked_username end,
    last_seen_at = now();
end;
$$;

create or replace function public.admin_get_dashboard_snapshot(p_caller_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller text := lower(btrim(coalesce(p_caller_email, '')));
  v_total_profiles integer := 0;
  v_total_clients integer := 0;
  v_active_24h integer := 0;
  v_profiles jsonb := '[]'::jsonb;
  v_admins jsonb := '[]'::jsonb;
begin
  if not exists (select 1 from public.admin_allowlist where email = v_caller) then
    raise exception 'Unauthorized admin email';
  end if;

  select count(*)::integer into v_total_profiles from public.profiles;
  select count(*)::integer into v_total_clients from public.app_clients;
  select count(*)::integer into v_active_24h
  from public.app_clients
  where last_seen_at >= now() - interval '24 hours';

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', p.id,
        'email', p.email,
        'username', p.username,
        'full_name', p.full_name,
        'avatar_url', p.avatar_url,
        'role', case when exists (select 1 from public.admin_allowlist a where a.email = lower(p.email)) then 'admin' else p.role end,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      )
      order by p.updated_at desc
    ),
    '[]'::jsonb
  ) into v_profiles
  from public.profiles p;

  select public.get_admin_allowlist() into v_admins;

  return jsonb_build_object(
    'total_registered', v_total_profiles,
    'total_clients', v_total_clients,
    'active_24h', v_active_24h,
    'total_users', greatest(v_total_profiles, v_total_clients),
    'profiles', v_profiles,
    'admins', v_admins
  );
end;
$$;

create or replace function public.admin_add_verified_admin(
  p_caller_email text,
  p_identifier text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller text := lower(btrim(coalesce(p_caller_email, '')));
  v_ident text := btrim(coalesce(p_identifier, ''));
  v_target_email text;
  v_target_username text := '';
begin
  if not exists (select 1 from public.admin_allowlist where email = v_caller) then
    raise exception 'Unauthorized admin email';
  end if;
  if v_ident = '' then
    raise exception 'Enter an email address or verified username.';
  end if;

  select p.email, coalesce(p.username, '')
  into v_target_email, v_target_username
  from public.profiles p
  where lower(p.email) = lower(v_ident)
     or p.username_lower = lower(v_ident)
  limit 1;

  if v_target_email is null then
    if position('@' in v_ident) > 1 then
      v_target_email := lower(v_ident);
    else
      raise exception 'Username "%" not found in registered profiles. Use their email or register the username first.', v_ident;
    end if;
  end if;

  insert into public.admin_allowlist (email, username, added_by, is_core)
  values (lower(v_target_email), v_target_username, v_caller, lower(v_target_email) in ('ezraambaw@gmail.com', 'axelapr7@gmail.com'))
  on conflict (email) do update set
    username = case when excluded.username <> '' then excluded.username else public.admin_allowlist.username end;

  update public.profiles
  set role = 'admin', updated_at = now()
  where lower(email) = lower(v_target_email);

  return jsonb_build_object('email', lower(v_target_email), 'username', v_target_username);
end;
$$;

create or replace function public.admin_remove_admin(
  p_caller_email text,
  p_target_email text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller text := lower(btrim(coalesce(p_caller_email, '')));
  v_target text := lower(btrim(coalesce(p_target_email, '')));
begin
  if not exists (select 1 from public.admin_allowlist where email = v_caller) then
    raise exception 'Unauthorized admin email';
  end if;
  if v_target in ('ezraambaw@gmail.com', 'axelapr7@gmail.com') then
    raise exception 'Core founder admin accounts cannot be removed.';
  end if;

  delete from public.admin_allowlist where email = v_target and is_core = false;
  update public.profiles set role = 'member', updated_at = now() where lower(email) = v_target;
end;
$$;

create or replace function public.admin_create_user(
  p_caller_email text,
  p_username text,
  p_email text,
  p_role text default 'member'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller text := lower(btrim(coalesce(p_caller_email, '')));
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_username text := nullif(btrim(coalesce(p_username, '')), '');
  v_role text := case when p_role = 'admin' then 'admin' else 'member' end;
  v_row jsonb;
begin
  if not exists (select 1 from public.admin_allowlist where email = v_caller) then
    raise exception 'Unauthorized admin email';
  end if;
  if v_email = '' or v_username is null then
    raise exception 'Both username and email are required.';
  end if;

  insert into public.profiles (id, email, username, full_name, role, updated_at)
  values (gen_random_uuid(), v_email, v_username, v_username, v_role, now())
  on conflict (email) do update set
    username = coalesce(v_username, public.profiles.username),
    full_name = coalesce(v_username, public.profiles.full_name),
    role = v_role,
    updated_at = now();

  if v_role = 'admin' then
    insert into public.admin_allowlist (email, username, added_by, is_core)
    values (v_email, v_username, v_caller, v_email in ('ezraambaw@gmail.com', 'axelapr7@gmail.com'))
    on conflict (email) do update set username = excluded.username;
  end if;

  select to_jsonb(r) into v_row
  from (
    select id, email, username, full_name, avatar_url, role, created_at
    from public.profiles
    where lower(email) = v_email
  ) as r;

  return v_row;
end;
$$;

grant execute on function public.is_admin_account(text, text) to anon, authenticated;
grant execute on function public.get_admin_allowlist() to anon, authenticated;
grant execute on function public.record_app_heartbeat(text, text, text, text, text) to anon, authenticated;
grant execute on function public.admin_get_dashboard_snapshot(text) to anon, authenticated;
grant execute on function public.admin_add_verified_admin(text, text) to anon, authenticated;
grant execute on function public.admin_remove_admin(text, text) to anon, authenticated;
grant execute on function public.admin_create_user(text, text, text, text) to anon, authenticated;

-- Optional Storage bucket for profile photos
insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do nothing;

drop policy if exists "Public can view avatars" on storage.objects;
create policy "Public can view avatars"
  on storage.objects for select
  to public
  using (bucket_id = 'avatars');

drop policy if exists "Authenticated can upload own avatar" on storage.objects;
create policy "Authenticated can upload own avatar"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'avatars');

drop policy if exists "Authenticated can update own avatar" on storage.objects;
create policy "Authenticated can update own avatar"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'avatars');
