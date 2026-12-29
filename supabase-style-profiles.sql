create table public.nood_style_profiles (
  customer_id text primary key,
  choices jsonb check (jsonb_typeof(choices) = 'object' and octet_length(choices::text) <= 2048),
  khiel_enabled boolean not null default false,
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  check (choices is not null or not khiel_enabled)
);
alter table public.nood_style_profiles enable row level security;
revoke all on public.nood_style_profiles from public, anon, authenticated;
grant select, insert, update, delete on public.nood_style_profiles to service_role;
