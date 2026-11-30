-- StudyBuddy Supabase schema: private user data and per-user file storage.
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null default 'Student' check (char_length(name) between 1 and 60),
  email text not null default '' check (char_length(email) <= 254),
  created_ms bigint not null default ((extract(epoch from clock_timestamp()) * 1000)::bigint)
);

create table public.tasks (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  title text not null check (char_length(title) between 1 and 100),
  subject text not null default '' check (char_length(subject) <= 40),
  due text not null default '' check (due = '' or due ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  priority text not null default 'Medium' check (priority in ('High', 'Medium', 'Low')),
  status text not null default 'Pending' check (status in ('Pending', 'In Progress', 'Completed')),
  description text not null default '' check (char_length(description) <= 240),
  created_ms bigint not null default ((extract(epoch from clock_timestamp()) * 1000)::bigint),
  primary key (user_id, id)
);

create table public.study_sessions (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  title text not null check (char_length(title) between 1 and 80),
  subject text not null default '' check (char_length(subject) <= 40),
  session_date text not null check (session_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  start_time text not null check (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_time text not null check (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  done boolean not null default false,
  primary key (user_id, id),
  check (end_time > start_time)
);

create table public.activity (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  message text not null check (char_length(message) between 1 and 300),
  time_ms bigint not null check (time_ms >= 0),
  primary key (user_id, id)
);

create table public.user_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  theme text not null default 'light' check (theme in ('light', 'dark')),
  week_start text not null default 'Monday' check (week_start in ('Monday', 'Sunday'))
);

create or replace function public.studybuddy_create_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, name, email)
  values (
    new.id,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'name', ''),
      nullif(new.raw_user_meta_data ->> 'full_name', ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      'Student'
    ),
    coalesce(new.email, '')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger studybuddy_auth_user_profile
  after insert on auth.users
  for each row execute function public.studybuddy_create_profile();

alter table public.profiles enable row level security;
alter table public.tasks enable row level security;
alter table public.study_sessions enable row level security;
alter table public.activity enable row level security;
alter table public.user_settings enable row level security;

grant select, insert, update on public.profiles to authenticated;
grant select, insert, update, delete on public.tasks to authenticated;
grant select, insert, update, delete on public.study_sessions to authenticated;
grant select, insert, update, delete on public.activity to authenticated;
grant select, insert, update, delete on public.user_settings to authenticated;

create policy "profiles_select_own" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated with check ((select auth.uid()) = id);
create policy "profiles_update_own" on public.profiles
  for update to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create policy "tasks_manage_own" on public.tasks
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "study_sessions_manage_own" on public.study_sessions
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "activity_manage_own" on public.activity
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
create policy "user_settings_manage_own" on public.user_settings
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'studybuddy-files',
  'studybuddy-files',
  false,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
)
on conflict (id) do nothing;

create policy "studybuddy_files_select_own" on storage.objects
  for select to authenticated
  using (bucket_id = 'studybuddy-files' and (storage.foldername(name))[1] = (select auth.uid()::text));
create policy "studybuddy_files_insert_own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'studybuddy-files' and (storage.foldername(name))[1] = (select auth.uid()::text));
create policy "studybuddy_files_update_own" on storage.objects
  for update to authenticated
  using (bucket_id = 'studybuddy-files' and (storage.foldername(name))[1] = (select auth.uid()::text))
  with check (bucket_id = 'studybuddy-files' and (storage.foldername(name))[1] = (select auth.uid()::text));
create policy "studybuddy_files_delete_own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'studybuddy-files' and (storage.foldername(name))[1] = (select auth.uid()::text));
