-- MUI Messages: minimal one-to-one messaging schema.
-- This schema is already applied to project floepzzxcpcuojzdzxot.

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique,
  display_name text not null,
  created_at timestamptz not null default now(),
  constraint profiles_username_format check (username ~ '^[a-z0-9_]{3,24}$'),
  constraint profiles_display_name_length check (char_length(btrim(display_name)) between 1 and 40)
);

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  requested_username text := lower(coalesce(new.raw_user_meta_data ->> 'username', ''));
  requested_display_name text := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    requested_username
  );
begin
  insert into public.profiles (id, username, display_name)
  values (new.id, requested_username, requested_display_name);
  return new;
end;
$$;

revoke all on function public.create_profile_for_new_user() from public, anon, authenticated;

create trigger on_auth_user_created_create_profile
  after insert on auth.users
  for each row execute function public.create_profile_for_new_user();

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references public.profiles (id) on delete cascade,
  user_b uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  moderation_mode text not null default 'protected',
  unrestricted_requested_by uuid,
  unrestricted_requested_at timestamptz,
  constraint conversations_distinct_users check (user_a < user_b),
  constraint conversations_unique_pair unique (user_a, user_b),
  constraint conversations_moderation_mode_check check (moderation_mode in ('protected', 'unrestricted')),
  constraint conversations_unrestricted_request_check check (
    (unrestricted_requested_by is null and unrestricted_requested_at is null)
    or (
      unrestricted_requested_by is not null
      and unrestricted_requested_by in (user_a, user_b)
      and unrestricted_requested_at is not null
      and moderation_mode = 'protected'
    )
  )
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  constraint messages_body_length check (char_length(btrim(body)) between 1 and 4000)
);

create index messages_conversation_created_idx
  on public.messages (conversation_id, created_at);

alter table public.profiles enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;

grant select on public.profiles to authenticated;
grant select, insert on public.conversations to authenticated;
grant select, insert on public.messages to authenticated;

create policy "Signed-in users can view profiles"
  on public.profiles for select to authenticated using (true);

create policy "Conversation members can view their conversations"
  on public.conversations for select to authenticated
  using ((select auth.uid()) = user_a or (select auth.uid()) = user_b);

create policy "Users can start conversations they belong to"
  on public.conversations for insert to authenticated
  with check (
    ((select auth.uid()) = user_a or (select auth.uid()) = user_b)
    and moderation_mode = 'protected'
    and unrestricted_requested_by is null
    and unrestricted_requested_at is null
  );

create policy "Conversation members can view messages"
  on public.messages for select to authenticated
  using (
    exists (
      select 1 from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create policy "Conversation members can send their own messages"
  on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'messages'
     ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end;
$$;


-- Typing indicators and read receipts.
-- Read state is stored once per participant per conversation.
create table if not exists public.conversation_reads (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  last_read_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);

alter table public.conversation_reads enable row level security;

grant select, insert, update on public.conversation_reads to authenticated;

create policy "Conversation members can view read receipts"
  on public.conversation_reads for select to authenticated
  using (
    exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create policy "Users can create their own read receipts"
  on public.conversation_reads for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create policy "Users can update their own read receipts"
  on public.conversation_reads for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

-- SECURITY INVOKER keeps the caller's grants and RLS policies in force.
create or replace function public.mark_conversation_read(p_conversation_id uuid)
returns timestamptz
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_read_at timestamptz := pg_catalog.clock_timestamp();
begin
  insert into public.conversation_reads (conversation_id, user_id, last_read_at)
  values (p_conversation_id, (select auth.uid()), v_read_at)
  on conflict (conversation_id, user_id)
  do update
    set last_read_at = greatest(
      public.conversation_reads.last_read_at,
      excluded.last_read_at
    )
  returning last_read_at into v_read_at;

  return v_read_at;
end;
$$;

revoke all on function public.mark_conversation_read(uuid) from public, anon;
grant execute on function public.mark_conversation_read(uuid) to authenticated;

-- Private conversation channels use this topic format: conversation:<conversation UUID>.
-- Only conversation members can publish or receive Presence payloads (typing state).
create policy "Conversation members can receive typing presence"
  on realtime.messages for select to authenticated
  using (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create policy "Conversation members can send typing presence"
  on realtime.messages for insert to authenticated
  with check (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'conversation_reads'
     ) then
    alter publication supabase_realtime add table public.conversation_reads;
  end if;
end;
$$;


-- Message editing and deletion.
alter table public.messages
  add column if not exists edited_at timestamptz;

-- Users may edit only the message body; ownership and conversation identity
-- cannot be changed through the client. Deletion is restricted by its own RLS policy.
grant update (body), delete on public.messages to authenticated;

create policy "Users can edit their own messages"
  on public.messages for update to authenticated
  using (
    sender_id = (select auth.uid())
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  )
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create policy "Users can delete their own messages"
  on public.messages for delete to authenticated
  using (
    sender_id = (select auth.uid())
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

create or replace function public.set_message_edited_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.edited_at := pg_catalog.clock_timestamp();
  return new;
end;
$$;

revoke all on function public.set_message_edited_at() from public, anon, authenticated;

drop trigger if exists set_message_edited_at on public.messages;
create trigger set_message_edited_at
  before update of body on public.messages
  for each row
  execute function public.set_message_edited_at();


-- User blocking.
-- Each row represents a one-way block: blocker_id blocks blocked_id.
create table if not exists public.user_blocks (
  blocker_id uuid not null references public.profiles(id) on delete cascade,
  blocked_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint user_blocks_distinct_users check (blocker_id <> blocked_id)
);

create index if not exists user_blocks_blocked_idx
  on public.user_blocks (blocked_id, blocker_id);

alter table public.user_blocks enable row level security;
grant select, insert, delete on public.user_blocks to authenticated;

create policy "Users can view blocks involving them"
  on public.user_blocks for select to authenticated
  using (
    blocker_id = (select auth.uid())
    or blocked_id = (select auth.uid())
  );

create policy "Users can block other users"
  on public.user_blocks for insert to authenticated
  with check (
    blocker_id = (select auth.uid())
    and blocked_id <> (select auth.uid())
  );

create policy "Users can unblock people they blocked"
  on public.user_blocks for delete to authenticated
  using (blocker_id = (select auth.uid()));

-- Existing conversations remain readable, but new conversations cannot be
-- created while either person has blocked the other.
drop policy if exists "Users can start conversations they belong to" on public.conversations;
drop policy if exists "Users can start protected conversations they belong to" on public.conversations;
create policy "Users can start protected conversations they belong to"
  on public.conversations for insert to authenticated
  with check (
    ((select auth.uid()) = user_a or (select auth.uid()) = user_b)
    and exists (
      select 1 from public.profiles a
      where a.id = conversations.user_a and a.is_deleted = false
    )
    and exists (
      select 1 from public.profiles b
      where b.id = conversations.user_b and b.is_deleted = false
    )
    and not exists (
      select 1
      from public.user_blocks b
      where (b.blocker_id = user_a and b.blocked_id = user_b)
         or (b.blocker_id = user_b and b.blocked_id = user_a)
    )
    and moderation_mode = 'protected'
    and unrestricted_requested_by is null
    and unrestricted_requested_at is null
  );

-- Enforce blocks at the database level so clients cannot bypass the UI.
drop policy if exists "Conversation members can send their own messages" on public.messages;
create policy "Conversation members can send their own messages"
  on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
        and not exists (
          select 1
          from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

-- Editing also stops while either person has blocked the other.
drop policy if exists "Users can edit their own messages" on public.messages;
create policy "Users can edit their own messages"
  on public.messages for update to authenticated
  using (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  )
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      where c.id = conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

-- A block prevents typing presence in either direction.
drop policy if exists "Conversation members can receive typing presence" on realtime.messages;
create policy "Conversation members can receive typing presence"
  on realtime.messages for select to authenticated
  using (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

drop policy if exists "Conversation members can send typing presence" on realtime.messages;
create policy "Conversation members can send typing presence"
  on realtime.messages for insert to authenticated
  with check (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'user_blocks'
     ) then
    alter publication supabase_realtime add table public.user_blocks;
  end if;
end;
$$;

-- Editable public profiles.
-- Only display_name, bio, and avatar_path can be changed by signed-in users.
alter table public.profiles
  add column if not exists bio text not null default '',
  add column if not exists avatar_path text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'profiles_bio_length'
      and conrelid = 'public.profiles'::regclass
  ) then
    alter table public.profiles
      add constraint profiles_bio_length
      check (char_length(btrim(bio)) <= 280);
  end if;
end;
$$;

revoke update on table public.profiles from public, anon, authenticated;
grant update (display_name, bio, avatar_path) on table public.profiles to authenticated;

drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
  on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- A trigger rejects username changes even when an update is executed outside
-- the normal browser Data API permissions.
create or replace function public.prevent_profile_username_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.username is distinct from old.username then
    raise exception 'Usernames cannot be changed.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function public.prevent_profile_username_change() from public, anon, authenticated;
drop trigger if exists prevent_profile_username_change on public.profiles;
create trigger prevent_profile_username_change
  before update of username on public.profiles
  for each row
  execute function public.prevent_profile_username_change();

-- Initial avatar bucket declaration. The final security section converts it to private
-- and applies block-aware download policies. Upload and deletion remain owner-only.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'avatars',
  'avatars',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users can upload their own profile avatars" on storage.objects;
create policy "Users can upload their own profile avatars"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );


drop policy if exists "Users can view their own profile avatars" on storage.objects;
create policy "Users can view their own profile avatars"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

drop policy if exists "Users can delete their own profile avatars" on storage.objects;
create policy "Users can delete their own profile avatars"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- Initial publication setup; the final security section replaces raw profile events
-- with the block-aware profile_details publication.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'profiles'
     ) then
    alter publication supabase_realtime add table public.profiles;
  end if;
end;
$$;

-- Block-aware public profiles.
-- profiles is a username-only directory; profile_details is filtered by RLS.
create table if not exists public.profile_details (
  id uuid primary key references public.profiles(id) on delete cascade,
  display_name text not null,
  bio text not null default '',
  avatar_path text,
  constraint profile_details_display_name_length
    check (char_length(btrim(display_name)) between 1 and 40),
  constraint profile_details_bio_length
    check (char_length(btrim(bio)) <= 280)
);

insert into public.profile_details (id, display_name, bio, avatar_path)
select id, display_name, coalesce(bio, ''), avatar_path
from public.profiles
on conflict (id) do update
set display_name = excluded.display_name,
    bio = excluded.bio,
    avatar_path = excluded.avatar_path;

alter table public.profile_details enable row level security;
revoke all on public.profile_details from public, anon, authenticated;
grant select on public.profile_details to authenticated;
grant update (display_name, bio, avatar_path) on public.profile_details to authenticated;

drop policy if exists "Users can view profile details unless blocked" on public.profile_details;
create policy "Users can view profile details unless blocked"
  on public.profile_details for select to authenticated
  using (
    id = (select auth.uid())
    or not exists (
      select 1
      from public.user_blocks b
      where b.blocker_id = id
        and b.blocked_id = (select auth.uid())
    )
  );

drop policy if exists "Users can update their own profile details" on public.profile_details;
create policy "Users can update their own profile details"
  on public.profile_details for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

drop policy if exists "Signed-in users can view profiles" on public.profiles;
drop policy if exists "Users can view usernames" on public.profiles;
create policy "Users can view usernames"
  on public.profiles for select to authenticated
  using (true);

drop policy if exists "Users can update their own profile" on public.profiles;
revoke select on table public.profiles from public, anon, authenticated;
grant select (id, username) on table public.profiles to authenticated;

-- The sign-up trigger now creates the username row and protected details row together.
create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  requested_username text := lower(coalesce(new.raw_user_meta_data ->> 'username', ''));
  requested_display_name text := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    requested_username
  );
begin
  insert into public.profiles (id, username)
  values (new.id, requested_username);

  insert into public.profile_details (id, display_name)
  values (new.id, requested_display_name);

  return new;
end;
$$;

revoke all on function public.create_profile_for_new_user() from public, anon, authenticated;

-- Legacy profile columns are removed only after their values have been copied.
alter table public.profiles
  drop column if exists display_name,
  drop column if exists bio,
  drop column if exists avatar_path;

-- Avatar files must be private because public buckets bypass download RLS.
update storage.buckets
set public = false,
    file_size_limit = 5242880,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
where id = 'avatars';

drop policy if exists "Users can view their own profile avatars" on storage.objects;
drop policy if exists "Users can view profile avatars unless blocked" on storage.objects;
create policy "Users can view profile avatars unless blocked"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'avatars'
    and not exists (
      select 1
      from public.user_blocks b
      where b.blocker_id::text = (storage.foldername(name))[1]
        and b.blocked_id = (select auth.uid())
    )
  );

-- Do not publish raw profile table rows. Profile detail changes are RLS-filtered.
do $$
begin
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'profiles'
  ) then
    alter publication supabase_realtime drop table public.profiles;
  end if;
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'profile_details'
     ) then
    alter publication supabase_realtime add table public.profile_details;
  end if;
end;
$$;

-- Permanent account deletion.
-- auth.users is removed, but profiles retains the username-only identity so
-- conversations and messages that reference profiles continue to exist.
alter table public.profiles
  drop constraint if exists profiles_id_fkey;

alter table public.profiles
  add column if not exists is_deleted boolean not null default false;

alter table public.profiles
  drop column if exists created_at;

comment on column public.profiles.is_deleted is
  'System flag: the related Auth account was deleted. Username and conversation history are retained.';

revoke select on table public.profiles from public, anon, authenticated;
grant select (id, username, is_deleted) on table public.profiles to authenticated;

create or replace function public.preserve_conversations_after_auth_user_deletion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.user_blocks
  where blocker_id = old.id or blocked_id = old.id;

  delete from public.conversation_reads
  where user_id = old.id;

  delete from public.profile_details
  where id = old.id;

  update public.profiles
  set is_deleted = true
  where id = old.id;

  return old;
end;
$$;

revoke all on function public.preserve_conversations_after_auth_user_deletion()
  from public, anon, authenticated;

drop trigger if exists on_auth_user_deleted_preserve_conversations on auth.users;
create trigger on_auth_user_deleted_preserve_conversations
  before delete on auth.users
  for each row
  execute function public.preserve_conversations_after_auth_user_deletion();

drop policy if exists "Conversation members can view their conversations" on public.conversations;
create policy "Conversation members can view their conversations"
  on public.conversations for select to authenticated
  using (
    ((select auth.uid()) = user_a or (select auth.uid()) = user_b)
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid())
        and me.is_deleted = false
    )
  );

drop policy if exists "Users can start conversations they belong to" on public.conversations;
create policy "Users can start conversations they belong to"
  on public.conversations for insert to authenticated
  with check (
    ((select auth.uid()) = user_a or (select auth.uid()) = user_b)
    and exists (select 1 from public.profiles a where a.id = user_a and a.is_deleted = false)
    and exists (select 1 from public.profiles b where b.id = user_b and b.is_deleted = false)
    and not exists (
      select 1 from public.user_blocks blocked
      where (blocked.blocker_id = user_a and blocked.blocked_id = user_b)
         or (blocked.blocker_id = user_b and blocked.blocked_id = user_a)
    )
  );

drop policy if exists "Conversation members can view messages" on public.messages;
create policy "Conversation members can view messages"
  on public.messages for select to authenticated
  using (
    exists (
      select 1
      from public.conversations c
      join public.profiles me on me.id = (select auth.uid())
      where c.id = conversation_id
        and (c.user_a = me.id or c.user_b = me.id)
        and me.is_deleted = false
    )
  );

drop policy if exists "Conversation members can send their own messages" on public.messages;
create policy "Conversation members can send their own messages"
  on public.messages for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      join public.profiles sender on sender.id = (select auth.uid())
      join public.profiles peer on peer.id =
        case when c.user_a = sender.id then c.user_b else c.user_a end
      where c.id = conversation_id
        and (c.user_a = sender.id or c.user_b = sender.id)
        and sender.is_deleted = false
        and peer.is_deleted = false
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

drop policy if exists "Users can edit their own messages" on public.messages;
create policy "Users can edit their own messages"
  on public.messages for update to authenticated
  using (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      join public.profiles sender on sender.id = (select auth.uid())
      join public.profiles peer on peer.id =
        case when c.user_a = sender.id then c.user_b else c.user_a end
      where c.id = conversation_id
        and (c.user_a = sender.id or c.user_b = sender.id)
        and sender.is_deleted = false
        and peer.is_deleted = false
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  )
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      join public.profiles sender on sender.id = (select auth.uid())
      join public.profiles peer on peer.id =
        case when c.user_a = sender.id then c.user_b else c.user_a end
      where c.id = conversation_id
        and (c.user_a = sender.id or c.user_b = sender.id)
        and sender.is_deleted = false
        and peer.is_deleted = false
        and not exists (
          select 1 from public.user_blocks b
          where (b.blocker_id = c.user_a and b.blocked_id = c.user_b)
             or (b.blocker_id = c.user_b and b.blocked_id = c.user_a)
        )
    )
  );

drop policy if exists "Users can delete their own messages" on public.messages;
create policy "Users can delete their own messages"
  on public.messages for delete to authenticated
  using (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.conversations c
      join public.profiles sender on sender.id = (select auth.uid())
      where c.id = conversation_id
        and (c.user_a = sender.id or c.user_b = sender.id)
        and sender.is_deleted = false
    )
  );

drop policy if exists "Conversation members can view read receipts" on public.conversation_reads;
create policy "Conversation members can view read receipts"
  on public.conversation_reads for select to authenticated
  using (
    exists (
      select 1
      from public.conversations c
      join public.profiles me on me.id = (select auth.uid())
      where c.id = conversation_reads.conversation_id
        and (c.user_a = me.id or c.user_b = me.id)
        and me.is_deleted = false
    )
  );

drop policy if exists "Users can create their own read receipts" on public.conversation_reads;
create policy "Users can create their own read receipts"
  on public.conversation_reads for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_reads.conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

drop policy if exists "Users can update their own read receipts" on public.conversation_reads;
create policy "Users can update their own read receipts"
  on public.conversation_reads for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_reads.conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
    and exists (
      select 1 from public.conversations c
      where c.id = conversation_reads.conversation_id
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

drop policy if exists "Users can block other users" on public.user_blocks;
create policy "Users can block other users"
  on public.user_blocks for insert to authenticated
  with check (
    blocker_id = (select auth.uid())
    and blocked_id <> (select auth.uid())
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
  );

drop policy if exists "Users can unblock people they blocked" on public.user_blocks;
create policy "Users can unblock people they blocked"
  on public.user_blocks for delete to authenticated
  using (
    blocker_id = (select auth.uid())
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
  );

drop policy if exists "Users can upload their own profile avatars" on storage.objects;
create policy "Users can upload their own profile avatars"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
  );

drop policy if exists "Users can delete their own profile avatars" on storage.objects;
create policy "Users can delete their own profile avatars"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.profiles me
      where me.id = (select auth.uid()) and me.is_deleted = false
    )
  );

drop policy if exists "Users can view profile avatars unless blocked" on storage.objects;
create policy "Users can view profile avatars unless blocked"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'avatars'
    and exists (
      select 1 from public.profiles owner_profile
      where owner_profile.id::text = (storage.foldername(name))[1]
        and owner_profile.is_deleted = false
    )
    and exists (
      select 1 from public.profiles viewer
      where viewer.id = (select auth.uid())
        and viewer.is_deleted = false
    )
    and not exists (
      select 1
      from public.user_blocks b
      where b.blocker_id::text = (storage.foldername(name))[1]
        and b.blocked_id = (select auth.uid())
    )
  );

drop policy if exists "Conversation members can receive typing presence" on realtime.messages;
create policy "Conversation members can receive typing presence"
  on realtime.messages for select to authenticated
  using (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      join public.profiles a on a.id = c.user_a
      join public.profiles b on b.id = c.user_b
      join public.profiles viewer on viewer.id = (select auth.uid())
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and (viewer.id = c.user_a or viewer.id = c.user_b)
        and a.is_deleted = false
        and b.is_deleted = false
        and viewer.is_deleted = false
        and not exists (
          select 1 from public.user_blocks blocks
          where (blocks.blocker_id = c.user_a and blocks.blocked_id = c.user_b)
             or (blocks.blocker_id = c.user_b and blocks.blocked_id = c.user_a)
        )
    )
  );

drop policy if exists "Conversation members can send typing presence" on realtime.messages;
create policy "Conversation members can send typing presence"
  on realtime.messages for insert to authenticated
  with check (
    extension = 'presence'
    and exists (
      select 1
      from public.conversations c
      join public.profiles a on a.id = c.user_a
      join public.profiles b on b.id = c.user_b
      join public.profiles viewer on viewer.id = (select auth.uid())
      where ('conversation:' || c.id::text) = (select realtime.topic())
        and (viewer.id = c.user_a or viewer.id = c.user_b)
        and a.is_deleted = false
        and b.is_deleted = false
        and viewer.is_deleted = false
        and not exists (
          select 1 from public.user_blocks blocks
          where (blocks.blocker_id = c.user_a and blocks.blocked_id = c.user_b)
             or (blocks.blocker_id = c.user_b and blocks.blocked_id = c.user_a)
        )
    )
  );

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'profiles'
     ) then
    alter publication supabase_realtime add table public.profiles;
  end if;
end;
$$;

-- Additional protections for already-issued access tokens after account deletion.
-- Deleted users can still be authenticated until an existing access JWT expires,
-- so private profile details and new block operations must check the retained marker.
drop policy if exists "Users can view profile details unless blocked" on public.profile_details;
create policy "Users can view profile details unless blocked"
  on public.profile_details for select to authenticated
  using (
    exists (
      select 1 from public.profiles viewer
      where viewer.id = (select auth.uid())
        and viewer.is_deleted = false
    )
    and (
      id = (select auth.uid())
      or not exists (
        select 1
        from public.user_blocks b
        where b.blocker_id = id
          and b.blocked_id = (select auth.uid())
      )
    )
  );

drop policy if exists "Users can block other users" on public.user_blocks;
create policy "Users can block other users"
  on public.user_blocks for insert to authenticated
  with check (
    blocker_id = (select auth.uid())
    and blocked_id <> (select auth.uid())
    and exists (
      select 1 from public.profiles blocker
      where blocker.id = (select auth.uid())
        and blocker.is_deleted = false
    )
    and exists (
      select 1 from public.profiles blocked
      where blocked.id = blocked_id
        and blocked.is_deleted = false
    )
  );

-- The account-deletion Edge Function must look up the reserved username before
-- deleting the Auth user. Keep this grant limited to the public identity columns.
grant select (id, username, is_deleted) on table public.profiles to service_role;

-- Conversation-scoped Presence is used for online status, while typing uses
-- low-latency Broadcast events on the same private conversation topic. Both
-- features use the same participant/active-account/block authorization helper.
create schema if not exists private authorization postgres;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create or replace function private.can_access_conversation_presence()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.conversations c
    join public.profiles viewer
      on viewer.id = (select auth.uid())
     and viewer.is_deleted = false
    join public.profiles peer
      on peer.id = case
        when c.user_a = viewer.id then c.user_b
        else c.user_a
      end
     and peer.is_deleted = false
    where (c.user_a = viewer.id or c.user_b = viewer.id)
      and ('conversation:' || c.id::text) = (select realtime.topic())
      and not exists (
        select 1
        from public.user_blocks b
        where (b.blocker_id = viewer.id and b.blocked_id = peer.id)
           or (b.blocker_id = peer.id and b.blocked_id = viewer.id)
      )
  );
$function$;

revoke all on function private.can_access_conversation_presence() from public, anon, authenticated;
grant execute on function private.can_access_conversation_presence() to authenticated;

drop policy if exists "Conversation members can receive typing presence" on realtime.messages;
drop policy if exists "Conversation members can send typing presence" on realtime.messages;
drop policy if exists "Conversation members can receive typing broadcasts" on realtime.messages;
drop policy if exists "Conversation members can send typing broadcasts" on realtime.messages;
drop policy if exists "Conversation peers can receive online status" on realtime.messages;
drop policy if exists "Users can publish their own online status" on realtime.messages;
drop policy if exists "Conversation partners can read online status" on realtime.messages;
drop policy if exists "Conversation members can receive live status and typing" on realtime.messages;
drop policy if exists "Conversation members can send live status and typing" on realtime.messages;

drop function if exists private.can_read_user_status_presence();
drop function if exists private.can_publish_user_status_presence();

create policy "Conversation members can receive live status and typing"
  on realtime.messages for select to authenticated
  using (
    extension in ('presence', 'broadcast')
    and private.can_access_conversation_presence()
  );

create policy "Conversation members can send live status and typing"
  on realtime.messages for insert to authenticated
  with check (
    extension in ('presence', 'broadcast')
    and private.can_access_conversation_presence()
  );

 
-- Private per-account preferences. The hide-online flag is never readable by other users.
create table if not exists public.user_settings (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  hide_online_status boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;
revoke all on public.user_settings from public, anon, authenticated;
grant select, insert, update on public.user_settings to authenticated;

drop policy if exists "Users can view their own settings" on public.user_settings;
create policy "Users can view their own settings"
  on public.user_settings for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.is_deleted = false
    )
  );

drop policy if exists "Users can create their own settings" on public.user_settings;
create policy "Users can create their own settings"
  on public.user_settings for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.is_deleted = false
    )
  );

drop policy if exists "Users can update their own settings" on public.user_settings;
create policy "Users can update their own settings"
  on public.user_settings for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.is_deleted = false
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid()) and p.is_deleted = false
    )
  );

insert into public.user_settings (user_id)
select p.id from public.profiles p where p.is_deleted = false
on conflict (user_id) do nothing;

create or replace function private.initialize_user_settings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  insert into public.user_settings (user_id)
  values (new.id)
  on conflict (user_id) do nothing;
  return new;
end;
$function$;

revoke all on function private.initialize_user_settings() from public, anon, authenticated;
drop trigger if exists on_profile_created_initialize_user_settings on public.profiles;
create trigger on_profile_created_initialize_user_settings
  after insert on public.profiles
  for each row execute function private.initialize_user_settings();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'user_settings'
     ) then
    alter publication supabase_realtime add table public.user_settings;
  end if;
end;
$$;


-- Message photos are kept in a private bucket. Browser clients cannot upload
-- directly; upload-message-photo validates and re-encodes still photos first.
alter table public.messages
  add column if not exists image_path text,
  add column if not exists image_content_type text;

alter table public.messages
  drop constraint if exists messages_body_length;

alter table public.messages
  add constraint messages_body_length
  check (
    char_length(btrim(body)) between 1 and 4000
    or (char_length(btrim(body)) = 0 and image_path is not null)
  );

alter table public.messages
  drop constraint if exists messages_photo_metadata_check;

alter table public.messages
  add constraint messages_photo_metadata_check
  check (
    (image_path is null and image_content_type is null)
    or (
      image_path is not null
      and image_content_type = 'image/jpeg'
      and split_part(image_path, '/', 1) = conversation_id::text
      and split_part(image_path, '/', 2) = sender_id::text
      and split_part(image_path, '/', 3) <> ''
      and array_length(string_to_array(image_path, '/'), 1) = 3
      and length(split_part(image_path, '/', 3)) = 40
      and right(split_part(image_path, '/', 3), 4) = '.jpg'
    )
  );

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('message-photos', 'message-photos', false, 10485760, array['image/jpeg']::text[])
on conflict (id) do update
set name = excluded.name,
    public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Conversation participants can view message photos" on storage.objects;
create policy "Conversation participants can view message photos"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'message-photos'
    and exists (
      select 1 from public.profiles viewer
      where viewer.id = (select auth.uid()) and viewer.is_deleted = false
    )
    and exists (
      select 1
      from public.messages m
      join public.conversations c on c.id = m.conversation_id
      where m.image_path = objects.name
        and c.id::text = (storage.foldername(objects.name))[1]
        and m.sender_id::text = (storage.foldername(objects.name))[2]
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );

drop policy if exists "Users can delete their own message photos" on storage.objects;
create policy "Users can delete their own message photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'message-photos'
    and (storage.foldername(objects.name))[2] = (select auth.uid())::text
    and exists (
      select 1 from public.profiles viewer
      where viewer.id = (select auth.uid()) and viewer.is_deleted = false
    )
    and exists (
      select 1 from public.conversations c
      where c.id::text = (storage.foldername(objects.name))[1]
        and ((select auth.uid()) = c.user_a or (select auth.uid()) = c.user_b)
    )
  );


-- Durable cleanup for message photos.
-- The trigger records every deleted message's photo path in the same database
-- transaction, including deletes caused by FK cascades. The Edge Function then
-- removes the object through the Storage API and retries any failures.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists public.message_photo_cleanup (
  object_path text primary key,
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  last_attempt_at timestamptz,
  last_error text
);

create index if not exists message_photo_cleanup_created_at_idx
  on public.message_photo_cleanup (created_at);

alter table public.message_photo_cleanup enable row level security;
revoke all on table public.message_photo_cleanup from public, anon, authenticated;
grant all on table public.message_photo_cleanup to service_role;

create or replace function private.enqueue_deleted_message_photo()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
begin
  if old.image_path is not null then
    insert into public.message_photo_cleanup (object_path)
    values (old.image_path)
    on conflict (object_path) do nothing;
  end if;
  return old;
end;
$function$;

revoke all on function private.enqueue_deleted_message_photo() from public, anon, authenticated;

drop trigger if exists enqueue_deleted_message_photo_cleanup on public.messages;
create trigger enqueue_deleted_message_photo_cleanup
  after delete on public.messages
  for each row
  execute function private.enqueue_deleted_message_photo();


-- OpenAI omni-moderation enforcement:
-- Client-side writes are disabled for content that must pass server-side
-- moderation. The authenticated Edge Functions use the server/admin client
-- only after OpenAI returns an unflagged moderation result.
revoke insert, update on public.messages from authenticated;
drop policy if exists "Conversation members can send their own messages" on public.messages;
drop policy if exists "Users can edit their own messages" on public.messages;

revoke update on public.profile_details from authenticated;
drop policy if exists "Users can update their own profile details" on public.profile_details;

drop policy if exists "Users can upload their own profile avatars" on storage.objects;
update storage.buckets
set allowed_mime_types = array['image/jpeg']::text[],
    file_size_limit = 5242880
where id = 'avatars';


-- Conversation-level moderation preferences.
-- Every conversation starts Protected. An Unrestricted mode request is stored
-- until the other participant explicitly accepts it.
alter table public.conversations
  add column if not exists moderation_mode text not null default 'protected',
  add column if not exists unrestricted_requested_by uuid,
  add column if not exists unrestricted_requested_at timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.conversations'::regclass
      and conname = 'conversations_moderation_mode_check'
  ) then
    alter table public.conversations
      add constraint conversations_moderation_mode_check
      check (moderation_mode in ('protected', 'unrestricted'));
  end if;

  alter table public.conversations
    drop constraint if exists conversations_unrestricted_request_check;

  alter table public.conversations
    add constraint conversations_unrestricted_request_check
    check (
      (unrestricted_requested_by is null and unrestricted_requested_at is null)
      or (
        unrestricted_requested_by is not null
        and unrestricted_requested_by in (user_a, user_b)
        and unrestricted_requested_at is not null
        and moderation_mode = 'protected'
      )
    );
end $$;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'conversations'
     ) then
    alter publication supabase_realtime add table public.conversations;
  end if;
end $$;

-- The Edge Functions call these restricted RPCs as service_role. They lock
-- the conversation row shared while checking the mode and writing the message,
-- so a switch back to Protected cannot race with an in-flight send or edit.
create or replace function public.insert_message_with_moderation_mode(
  p_conversation_id uuid,
  p_sender_id uuid,
  p_body text,
  p_image_path text,
  p_image_content_type text,
  p_expected_moderation_mode text
)
returns setof public.messages
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
begin
  select *
  into v_conversation
  from public.conversations c
  where c.id = p_conversation_id
  for share;

  if not found
     or v_conversation.moderation_mode <> p_expected_moderation_mode
     or (p_sender_id <> v_conversation.user_a and p_sender_id <> v_conversation.user_b) then
    return;
  end if;

  insert into public.messages (
    conversation_id, sender_id, body, image_path, image_content_type
  )
  values (
    p_conversation_id, p_sender_id, p_body, p_image_path, p_image_content_type
  )
  returning * into v_message;

  return next v_message;
end;
$$;

create or replace function public.update_message_with_moderation_mode(
  p_message_id uuid,
  p_sender_id uuid,
  p_body text,
  p_expected_moderation_mode text
)
returns setof public.messages
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation public.conversations%rowtype;
  v_conversation_id uuid;
  v_message public.messages%rowtype;
begin
  select m.conversation_id
  into v_conversation_id
  from public.messages m
  where m.id = p_message_id
    and m.sender_id = p_sender_id;

  if not found then
    return;
  end if;

  select *
  into v_conversation
  from public.conversations c
  where c.id = v_conversation_id
  for share;

  if not found
     or v_conversation.moderation_mode <> p_expected_moderation_mode
     or (p_sender_id <> v_conversation.user_a and p_sender_id <> v_conversation.user_b) then
    return;
  end if;

  update public.messages m
  set body = p_body
  where m.id = p_message_id
    and m.sender_id = p_sender_id
  returning * into v_message;

  if found then
    return next v_message;
  end if;
end;
$$;

revoke all on function public.insert_message_with_moderation_mode(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.update_message_with_moderation_mode(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.insert_message_with_moderation_mode(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.update_message_with_moderation_mode(uuid, uuid, text, text) to service_role;


-- Only the authenticated Edge Function's server-role client may change
-- conversation moderation preferences. Browser roles remain read-only.
grant update on table public.conversations to service_role;
