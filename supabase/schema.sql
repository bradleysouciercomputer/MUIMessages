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


-- ============================================================================
-- Group conversations and membership-based authorization.
-- Existing direct conversations are retained and backfilled as two-member chats.
-- Groups start Protected and require consent from every active member to become
-- Unrestricted. Late-added members cannot read history from before joining.
-- ============================================================================

alter table public.conversations
  add column if not exists conversation_type text not null default 'direct',
  add column if not exists title text,
  add column if not exists created_by uuid references public.profiles(id) on delete set null;

alter table public.conversations alter column user_b drop not null;

update public.conversations
set created_by = coalesce(created_by, user_a)
where conversation_type = 'direct' and created_by is null;

alter table public.conversations
  drop constraint if exists conversations_type_check;
alter table public.conversations
  add constraint conversations_type_check
  check (conversation_type in ('direct', 'group'));

alter table public.conversations
  drop constraint if exists conversations_type_shape_check;
alter table public.conversations
  add constraint conversations_type_shape_check
  check (
    (
      conversation_type = 'direct'
      and user_a is not null
      and user_b is not null
      and user_a < user_b
      and title is null
    )
    or
    (
      conversation_type = 'group'
      and user_a is not null
      and user_b is null
      and created_by is not null
      and title is not null
      and char_length(btrim(title)) between 1 and 60
    )
  );

alter table public.conversations
  drop constraint if exists conversations_unrestricted_request_check;
alter table public.conversations
  add constraint conversations_unrestricted_request_check
  check (
    (unrestricted_requested_by is null and unrestricted_requested_at is null)
    or (
      unrestricted_requested_by is not null
      and (
        (conversation_type = 'direct' and unrestricted_requested_by in (user_a, user_b))
        or conversation_type = 'group'
      )
      and unrestricted_requested_at is not null
      and moderation_mode = 'protected'
    )
  );

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null default 'member',
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  added_by uuid references public.profiles(id) on delete set null,
  primary key (conversation_id, user_id),
  constraint conversation_members_role_check check (role in ('owner', 'admin', 'member')),
  constraint conversation_members_leave_time_check check (left_at is null or left_at >= joined_at)
);

create index if not exists conversation_members_user_active_idx
  on public.conversation_members(user_id, conversation_id)
  where left_at is null;
create index if not exists conversation_members_conversation_active_idx
  on public.conversation_members(conversation_id, joined_at)
  where left_at is null;

insert into public.conversation_members (conversation_id, user_id, role, joined_at)
select c.id, participant.user_id, 'member', c.created_at
from public.conversations c
cross join lateral (values (c.user_a), (c.user_b)) as participant(user_id)
where c.conversation_type = 'direct'
  and participant.user_id is not null
on conflict (conversation_id, user_id) do nothing;

alter table public.conversation_members enable row level security;
revoke all on public.conversation_members from public, anon, authenticated;
grant select on public.conversation_members to authenticated;
grant select, insert, update, delete on public.conversation_members to service_role;

create schema if not exists private authorization postgres;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to authenticated;

create or replace function private.is_conversation_member(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.conversation_members cm
    join public.profiles p on p.id = cm.user_id
    where cm.conversation_id = p_conversation_id
      and cm.user_id = (select auth.uid())
      and cm.left_at is null
      and p.is_deleted = false
  );
$function$;
revoke all on function private.is_conversation_member(uuid) from public, anon, authenticated;
grant execute on function private.is_conversation_member(uuid) to authenticated;

create or replace function private.can_read_conversation_message(
  p_conversation_id uuid,
  p_message_created_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.conversation_members cm
    join public.profiles viewer
      on viewer.id = (select auth.uid())
     and viewer.is_deleted = false
    where cm.conversation_id = p_conversation_id
      and cm.user_id = (select auth.uid())
      and cm.left_at is null
      and cm.joined_at <= p_message_created_at
  );
$function$;
revoke all on function private.can_read_conversation_message(uuid, timestamptz) from public, anon, authenticated;
grant execute on function private.can_read_conversation_message(uuid, timestamptz) to authenticated;

drop policy if exists "Conversation members can view their conversations" on public.conversations;
drop policy if exists "Active conversation members can view conversations" on public.conversations;
create policy "Active conversation members can view conversations"
  on public.conversations for select to authenticated
  using (private.is_conversation_member(id));

drop policy if exists "Users can start conversations they belong to" on public.conversations;
drop policy if exists "Users can start protected conversations they belong to" on public.conversations;
drop policy if exists "Users can start protected direct conversations" on public.conversations;
create policy "Users can start protected direct conversations"
  on public.conversations for insert to authenticated
  with check (
    conversation_type = 'direct'
    and user_a is not null
    and user_b is not null
    and ((select auth.uid()) = user_a or (select auth.uid()) = user_b)
    and exists (
      select 1 from public.profiles a
      where a.id = conversations.user_a and a.is_deleted = false
    )
    and exists (
      select 1 from public.profiles b
      where b.id = conversations.user_b and b.is_deleted = false
    )
    and not exists (
      select 1 from public.user_blocks b
      where (b.blocker_id = user_a and b.blocked_id = user_b)
         or (b.blocker_id = user_b and b.blocked_id = user_a)
    )
    and moderation_mode = 'protected'
    and unrestricted_requested_by is null
    and unrestricted_requested_at is null
    and created_by is null
    and title is null
  );

create or replace function private.seed_direct_conversation_members()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.conversation_type = 'direct' then
    insert into public.conversation_members(conversation_id, user_id, role, joined_at)
    values
      (new.id, new.user_a, 'member', new.created_at),
      (new.id, new.user_b, 'member', new.created_at)
    on conflict (conversation_id, user_id) do nothing;
  end if;
  return new;
end;
$function$;
revoke all on function private.seed_direct_conversation_members() from public, anon, authenticated;
drop trigger if exists seed_direct_conversation_members on public.conversations;
create trigger seed_direct_conversation_members
  after insert on public.conversations
  for each row execute function private.seed_direct_conversation_members();

drop policy if exists "Active group members can view active roster" on public.conversation_members;
create policy "Active group members can view active roster"
  on public.conversation_members for select to authenticated
  using (left_at is null and private.is_conversation_member(conversation_id));

drop policy if exists "Conversation members can view messages" on public.messages;
drop policy if exists "Active conversation members can view messages" on public.messages;
drop policy if exists "Active members can view messages from their membership period" on public.messages;
create policy "Active members can view messages from their membership period"
  on public.messages for select to authenticated
  using (private.can_read_conversation_message(conversation_id, created_at));

drop policy if exists "Conversation members can view read receipts" on public.conversation_reads;
create policy "Conversation members can view read receipts"
  on public.conversation_reads for select to authenticated
  using (private.is_conversation_member(conversation_id));

drop policy if exists "Users can create their own read receipts" on public.conversation_reads;
create policy "Users can create their own read receipts"
  on public.conversation_reads for insert to authenticated
  with check (user_id = (select auth.uid()) and private.is_conversation_member(conversation_id));

drop policy if exists "Users can update their own read receipts" on public.conversation_reads;
create policy "Users can update their own read receipts"
  on public.conversation_reads for update to authenticated
  using (user_id = (select auth.uid()) and private.is_conversation_member(conversation_id))
  with check (user_id = (select auth.uid()) and private.is_conversation_member(conversation_id));

drop policy if exists "Users can edit their own messages" on public.messages;
create policy "Users can edit their own messages"
  on public.messages for update to authenticated
  using (sender_id = (select auth.uid()) and private.is_conversation_member(conversation_id))
  with check (sender_id = (select auth.uid()) and private.is_conversation_member(conversation_id));

drop policy if exists "Users can delete their own messages" on public.messages;
drop policy if exists "Users can delete their own visible messages" on public.messages;
create policy "Users can delete their own visible messages"
  on public.messages for delete to authenticated
  using (sender_id = (select auth.uid()) and private.can_read_conversation_message(conversation_id, created_at));

drop policy if exists "Conversation participants can view message photos" on storage.objects;
create policy "Conversation participants can view message photos"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'message-photos'
    and exists (
      select 1 from public.messages m
      where m.image_path = objects.name
        and private.can_read_conversation_message(m.conversation_id, m.created_at)
    )
  );

drop policy if exists "Users can delete their own message photos" on storage.objects;
create policy "Users can delete their own message photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'message-photos'
    and (storage.foldername(objects.name))[2] = (select auth.uid())::text
    and exists (
      select 1 from public.messages m
      where m.image_path = objects.name
        and private.can_read_conversation_message(m.conversation_id, m.created_at)
    )
  );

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
    join public.conversation_members cm
      on cm.conversation_id = c.id
     and cm.user_id = (select auth.uid())
     and cm.left_at is null
    join public.profiles viewer
      on viewer.id = (select auth.uid())
     and viewer.is_deleted = false
    where ('conversation:' || c.id::text) = (select realtime.topic())
      and (
        c.conversation_type = 'group'
        or not exists (
          select 1
          from public.conversation_members peer
          join public.user_blocks b
            on (b.blocker_id = viewer.id and b.blocked_id = peer.user_id)
            or (b.blocker_id = peer.user_id and b.blocked_id = viewer.id)
          where peer.conversation_id = c.id
            and peer.left_at is null
            and peer.user_id <> viewer.id
        )
      )
  );
$function$;
revoke all on function private.can_access_conversation_presence() from public, anon, authenticated;
grant execute on function private.can_access_conversation_presence() to authenticated;

drop policy if exists "Conversation members can receive typing presence" on realtime.messages;
drop policy if exists "Conversation members can send typing presence" on realtime.messages;
drop policy if exists "Conversation members can receive live status and typing" on realtime.messages;
drop policy if exists "Conversation members can send live status and typing" on realtime.messages;
create policy "Conversation members can receive live status and typing"
  on realtime.messages for select to authenticated
  using (extension in ('presence', 'broadcast') and private.can_access_conversation_presence());
create policy "Conversation members can send live status and typing"
  on realtime.messages for insert to authenticated
  with check (extension in ('presence', 'broadcast') and private.can_access_conversation_presence());

create table if not exists public.conversation_moderation_consents (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  accepted_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
alter table public.conversation_moderation_consents enable row level security;
revoke all on public.conversation_moderation_consents from public, anon, authenticated;
grant select, insert, update, delete on public.conversation_moderation_consents to service_role;

grant select on public.profiles to service_role;
grant select on public.user_blocks to service_role;
grant select, insert, update, delete on public.conversations to service_role;
grant select, insert, update, delete on public.messages to service_role;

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
as $function$
declare
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
begin
  select * into v_conversation
  from public.conversations c
  where c.id = p_conversation_id
  for share;

  if not found
     or v_conversation.moderation_mode <> p_expected_moderation_mode
     or not exists (
       select 1 from public.conversation_members cm
       join public.profiles p on p.id = cm.user_id
       where cm.conversation_id = p_conversation_id
         and cm.user_id = p_sender_id
         and cm.left_at is null
         and p.is_deleted = false
     ) then
    return;
  end if;

  if v_conversation.conversation_type = 'direct' and exists (
    select 1
    from public.conversation_members cm
    join public.user_blocks b
      on (b.blocker_id = p_sender_id and b.blocked_id = cm.user_id)
      or (b.blocker_id = cm.user_id and b.blocked_id = p_sender_id)
    where cm.conversation_id = p_conversation_id
      and cm.left_at is null
      and cm.user_id <> p_sender_id
  ) then
    return;
  end if;

  insert into public.messages(conversation_id, sender_id, body, image_path, image_content_type)
  values (p_conversation_id, p_sender_id, p_body, p_image_path, p_image_content_type)
  returning * into v_message;

  return next v_message;
end;
$function$;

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
as $function$
declare
  v_conversation public.conversations%rowtype;
  v_conversation_id uuid;
  v_message_created_at timestamptz;
  v_joined_at timestamptz;
  v_message public.messages%rowtype;
begin
  select m.conversation_id, m.created_at
  into v_conversation_id, v_message_created_at
  from public.messages m
  where m.id = p_message_id and m.sender_id = p_sender_id;
  if not found then return; end if;

  select * into v_conversation
  from public.conversations c
  where c.id = v_conversation_id
  for share;
  if not found or v_conversation.moderation_mode <> p_expected_moderation_mode then return; end if;

  select cm.joined_at into v_joined_at
  from public.conversation_members cm
  join public.profiles p on p.id = cm.user_id and p.is_deleted = false
  where cm.conversation_id = v_conversation_id
    and cm.user_id = p_sender_id
    and cm.left_at is null;
  if not found or v_message_created_at < v_joined_at then return; end if;

  update public.messages set body = p_body
  where id = p_message_id and sender_id = p_sender_id
  returning * into v_message;
  if found then return next v_message; end if;
end;
$function$;

revoke all on function public.insert_message_with_moderation_mode(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.update_message_with_moderation_mode(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.insert_message_with_moderation_mode(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.update_message_with_moderation_mode(uuid, uuid, text, text) to service_role;

create or replace function public.create_group_conversation(
  p_creator_id uuid,
  p_title text,
  p_member_ids uuid[]
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_conversation_id uuid;
  v_title text := pg_catalog.btrim(coalesce(p_title, ''));
  v_count integer;
begin
  if p_creator_id is null or v_title = '' or pg_catalog.char_length(v_title) > 60 then
    raise exception 'Enter a group name of 1–60 characters.';
  end if;
  if p_member_ids is null or pg_catalog.cardinality(p_member_ids) < 2
     or pg_catalog.cardinality(p_member_ids) > 49
     or p_creator_id = any(p_member_ids) then
    raise exception 'A group needs at least two other people and can have at most 50 members.';
  end if;
  if pg_catalog.cardinality(p_member_ids) <> (
    select count(distinct requested.user_id)
    from pg_catalog.unnest(p_member_ids) as requested(user_id)
  ) then
    raise exception 'A person can only be added once.';
  end if;
  if not exists (
    select 1 from public.profiles p where p.id = p_creator_id and p.is_deleted = false
  ) then
    raise exception 'The group creator account is unavailable.';
  end if;
  select count(*) into v_count
  from public.profiles p
  where p.id = any(p_member_ids) and p.is_deleted = false;
  if v_count <> pg_catalog.cardinality(p_member_ids) then
    raise exception 'One or more selected accounts are unavailable.';
  end if;
  if exists (
    select 1 from public.user_blocks b
    where b.blocker_id in (select pg_catalog.unnest(p_member_ids) union select p_creator_id)
      and b.blocked_id in (select pg_catalog.unnest(p_member_ids) union select p_creator_id)
  ) then
    raise exception 'A group cannot include people who have blocked one another.';
  end if;

  insert into public.conversations(user_a, user_b, conversation_type, title, created_by, moderation_mode)
  values (p_creator_id, null, 'group', v_title, p_creator_id, 'protected')
  returning id into v_conversation_id;

  insert into public.conversation_members(conversation_id, user_id, role, added_by)
  values (v_conversation_id, p_creator_id, 'owner', p_creator_id);
  insert into public.conversation_members(conversation_id, user_id, role, added_by)
  select v_conversation_id, requested.user_id, 'member', p_creator_id
  from pg_catalog.unnest(p_member_ids) as requested(user_id);

  return v_conversation_id;
end;
$function$;

create or replace function public.add_group_member(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_target_id uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_actor_role text;
  v_member_count integer;
begin
  select * into v_group from public.conversations c where c.id = p_conversation_id for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;

  select cm.role into v_actor_role from public.conversation_members cm
  where cm.conversation_id = p_conversation_id and cm.user_id = p_actor_id and cm.left_at is null;
  if v_actor_role not in ('owner', 'admin') or v_actor_role is null then
    raise exception 'Only group owners and admins can add members.';
  end if;

  if p_target_id is null or p_target_id = p_actor_id then raise exception 'Choose another person to add.'; end if;
  if not exists (select 1 from public.profiles p where p.id = p_target_id and p.is_deleted = false) then
    raise exception 'That account is unavailable.';
  end if;
  if exists (
    select 1 from public.conversation_members cm
    where cm.conversation_id = p_conversation_id and cm.user_id = p_target_id and cm.left_at is null
  ) then raise exception 'That person is already in this group.'; end if;

  select count(*) into v_member_count from public.conversation_members cm
  where cm.conversation_id = p_conversation_id and cm.left_at is null;
  if v_member_count >= 50 then raise exception 'This group has reached the 50-member limit.'; end if;

  if exists (
    select 1 from public.conversation_members cm
    join public.user_blocks b
      on (b.blocker_id = p_target_id and b.blocked_id = cm.user_id)
      or (b.blocker_id = cm.user_id and b.blocked_id = p_target_id)
    where cm.conversation_id = p_conversation_id and cm.left_at is null and cm.user_id <> p_target_id
  ) then
    raise exception 'That person cannot be added because they have blocked or been blocked by a current group member.';
  end if;

  insert into public.conversation_members(conversation_id, user_id, role, joined_at, left_at, added_by)
  values (p_conversation_id, p_target_id, 'member', pg_catalog.now(), null, p_actor_id)
  on conflict (conversation_id, user_id) do update
    set role='member', joined_at=excluded.joined_at, left_at=null, added_by=excluded.added_by
    where public.conversation_members.left_at is not null;

  update public.conversations
  set moderation_mode='protected', unrestricted_requested_by=null, unrestricted_requested_at=null
  where id=p_conversation_id;
  delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
end;
$function$;

create or replace function public.remove_group_member(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_target_id uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_actor_role text;
  v_target_role text;
begin
  select * into v_group from public.conversations c where c.id=p_conversation_id for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;

  select cm.role into v_actor_role from public.conversation_members cm
  where cm.conversation_id=p_conversation_id and cm.user_id=p_actor_id and cm.left_at is null;
  select cm.role into v_target_role from public.conversation_members cm
  where cm.conversation_id=p_conversation_id and cm.user_id=p_target_id and cm.left_at is null;

  if v_target_role is null then raise exception 'That person is not an active group member.'; end if;
  if p_actor_id=p_target_id then raise exception 'Use Leave group to remove yourself.'; end if;
  if v_target_role='owner' then raise exception 'The group owner cannot be removed.'; end if;
  if v_actor_role='admin' and v_target_role <> 'member' then raise exception 'Admins can only remove regular members.'; end if;
  if v_actor_role not in ('owner','admin') or v_actor_role is null then
    raise exception 'Only group owners and admins can remove members.';
  end if;

  update public.conversation_members set left_at=pg_catalog.now()
  where conversation_id=p_conversation_id and user_id=p_target_id and left_at is null;
  update public.conversations
  set moderation_mode='protected', unrestricted_requested_by=null, unrestricted_requested_at=null
  where id=p_conversation_id;
  delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
end;
$function$;

create or replace function public.leave_group(
  p_conversation_id uuid,
  p_user_id uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_role text;
  v_new_owner uuid;
begin
  select * into v_group from public.conversations c where c.id=p_conversation_id for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;
  select cm.role into v_role from public.conversation_members cm
  where cm.conversation_id=p_conversation_id and cm.user_id=p_user_id and cm.left_at is null;
  if v_role is null then raise exception 'You are no longer a member of this group.'; end if;

  if v_role='owner' then
    select cm.user_id into v_new_owner
    from public.conversation_members cm
    join public.profiles p on p.id=cm.user_id and p.is_deleted=false
    where cm.conversation_id=p_conversation_id and cm.left_at is null and cm.user_id<>p_user_id
    order by cm.joined_at, cm.user_id limit 1;

    if v_new_owner is null then
      delete from public.conversations where id=p_conversation_id;
      return;
    end if;

    update public.conversation_members set role='owner'
    where conversation_id=p_conversation_id and user_id=v_new_owner and left_at is null;
    update public.conversations set created_by=v_new_owner where id=p_conversation_id;
  end if;

  update public.conversation_members set left_at=pg_catalog.now()
  where conversation_id=p_conversation_id and user_id=p_user_id and left_at is null;
  update public.conversations
  set moderation_mode='protected', unrestricted_requested_by=null, unrestricted_requested_at=null
  where id=p_conversation_id;
  delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
end;
$function$;

create or replace function public.update_group_title(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_title text
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_title text := pg_catalog.btrim(coalesce(p_title, ''));
  v_role text;
begin
  select * into v_group from public.conversations c where c.id=p_conversation_id for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;
  if v_title='' or pg_catalog.char_length(v_title)>60 then raise exception 'Group names must contain 1–60 characters.'; end if;

  select cm.role into v_role from public.conversation_members cm
  where cm.conversation_id=p_conversation_id and cm.user_id=p_actor_id and cm.left_at is null;
  if v_role not in ('owner','admin') or v_role is null then raise exception 'Only group owners and admins can rename a group.'; end if;

  update public.conversations set title=v_title where id=p_conversation_id;
end;
$function$;

create or replace function public.set_group_member_role(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_target_id uuid,
  p_role text
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_actor_role text;
begin
  select * into v_group from public.conversations c where c.id=p_conversation_id for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;
  if p_role not in ('admin','member') then raise exception 'Choose a valid group role.'; end if;

  select cm.role into v_actor_role from public.conversation_members cm
  where cm.conversation_id=p_conversation_id and cm.user_id=p_actor_id and cm.left_at is null;
  if v_actor_role <> 'owner' or v_actor_role is null then raise exception 'Only the owner can change administrator roles.'; end if;

  update public.conversation_members set role=p_role
  where conversation_id=p_conversation_id and user_id=p_target_id and left_at is null and role<>'owner';
  if not found then raise exception 'That group member could not be updated.'; end if;
end;
$function$;

revoke all on function public.create_group_conversation(uuid, text, uuid[]) from public, anon, authenticated;
revoke all on function public.add_group_member(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.remove_group_member(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.leave_group(uuid, uuid) from public, anon, authenticated;
revoke all on function public.update_group_title(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.set_group_member_role(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.create_group_conversation(uuid, text, uuid[]) to service_role;
grant execute on function public.add_group_member(uuid, uuid, uuid) to service_role;
grant execute on function public.remove_group_member(uuid, uuid, uuid) to service_role;
grant execute on function public.leave_group(uuid, uuid) to service_role;
grant execute on function public.update_group_title(uuid, uuid, text) to service_role;
grant execute on function public.set_group_member_role(uuid, uuid, uuid, text) to service_role;

create or replace function public.request_conversation_unrestricted(
  p_conversation_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_conversation public.conversations%rowtype;
  v_member_count integer;
  v_accepted_count integer;
begin
  select * into v_conversation from public.conversations c where c.id=p_conversation_id for update;
  if not found then raise exception 'The conversation could not be found.'; end if;
  if not exists (
    select 1 from public.conversation_members cm
    join public.profiles p on p.id=cm.user_id and p.is_deleted=false
    where cm.conversation_id=p_conversation_id and cm.user_id=p_user_id and cm.left_at is null
  ) then raise exception 'You are not an active member of this conversation.'; end if;

  select count(*) into v_member_count
  from public.conversation_members cm
  join public.profiles p on p.id=cm.user_id and p.is_deleted=false
  where cm.conversation_id=p_conversation_id and cm.left_at is null;
  if v_member_count<2 then raise exception 'At least two active members are required.'; end if;

  if v_conversation.conversation_type='direct' and exists (
    select 1 from public.conversation_members cm
    join public.user_blocks b
      on (b.blocker_id=p_user_id and b.blocked_id=cm.user_id)
      or (b.blocker_id=cm.user_id and b.blocked_id=p_user_id)
    where cm.conversation_id=p_conversation_id and cm.left_at is null and cm.user_id<>p_user_id
  ) then raise exception 'Unrestricted mode cannot be changed while either participant has blocked the other.'; end if;

  if v_conversation.moderation_mode='unrestricted' then
    return jsonb_build_object('conversation',to_jsonb(v_conversation),'accepted_count',v_member_count,'required_count',v_member_count);
  end if;
  if v_conversation.unrestricted_requested_by is not null and v_conversation.unrestricted_requested_by<>p_user_id then
    raise exception 'There is already an unrestricted-mode request to respond to.';
  end if;

  if v_conversation.unrestricted_requested_by is null then
    update public.conversations set unrestricted_requested_by=p_user_id, unrestricted_requested_at=pg_catalog.now()
    where id=p_conversation_id returning * into v_conversation;
    delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
  else
    update public.conversations set unrestricted_requested_at=pg_catalog.now()
    where id=p_conversation_id returning * into v_conversation;
  end if;

  insert into public.conversation_moderation_consents(conversation_id,user_id)
  values(p_conversation_id,p_user_id) on conflict(conversation_id,user_id) do nothing;

  select count(*) into v_accepted_count
  from public.conversation_moderation_consents c
  join public.conversation_members cm
    on cm.conversation_id=c.conversation_id and cm.user_id=c.user_id and cm.left_at is null
  where c.conversation_id=p_conversation_id;
  return jsonb_build_object('conversation',to_jsonb(v_conversation),'accepted_count',v_accepted_count,'required_count',v_member_count);
end;
$function$;

create or replace function public.accept_conversation_unrestricted(
  p_conversation_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_conversation public.conversations%rowtype;
  v_member_count integer;
  v_accepted_count integer;
begin
  select * into v_conversation from public.conversations c where c.id=p_conversation_id for update;
  if not found then raise exception 'The conversation could not be found.'; end if;
  if not exists (
    select 1 from public.conversation_members cm
    join public.profiles p on p.id=cm.user_id and p.is_deleted=false
    where cm.conversation_id=p_conversation_id and cm.user_id=p_user_id and cm.left_at is null
  ) then raise exception 'You are not an active member of this conversation.'; end if;
  if v_conversation.moderation_mode='unrestricted' then
    return jsonb_build_object('conversation',to_jsonb(v_conversation),'accepted_count',0,'required_count',0);
  end if;
  if v_conversation.unrestricted_requested_by is null then raise exception 'There is no unrestricted-mode request to accept.'; end if;
  if v_conversation.unrestricted_requested_by=p_user_id then raise exception 'The person who made the request cannot approve their own request.'; end if;

  select count(*) into v_member_count
  from public.conversation_members cm
  join public.profiles p on p.id=cm.user_id and p.is_deleted=false
  where cm.conversation_id=p_conversation_id and cm.left_at is null;

  if v_conversation.conversation_type='direct' and exists (
    select 1 from public.conversation_members cm
    join public.user_blocks b
      on (b.blocker_id=p_user_id and b.blocked_id=cm.user_id)
      or (b.blocker_id=cm.user_id and b.blocked_id=p_user_id)
    where cm.conversation_id=p_conversation_id and cm.left_at is null and cm.user_id<>p_user_id
  ) then raise exception 'Unrestricted mode cannot be changed while either participant has blocked the other.'; end if;

  insert into public.conversation_moderation_consents(conversation_id,user_id)
  values(p_conversation_id,p_user_id) on conflict(conversation_id,user_id) do nothing;

  select count(*) into v_accepted_count
  from public.conversation_moderation_consents c
  join public.conversation_members cm
    on cm.conversation_id=c.conversation_id and cm.user_id=c.user_id and cm.left_at is null
  where c.conversation_id=p_conversation_id;

  if v_accepted_count>=v_member_count then
    update public.conversations
    set moderation_mode='unrestricted',unrestricted_requested_by=null,unrestricted_requested_at=null
    where id=p_conversation_id returning * into v_conversation;
    delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
  else
    update public.conversations set unrestricted_requested_at=pg_catalog.now()
    where id=p_conversation_id returning * into v_conversation;
  end if;

  return jsonb_build_object('conversation',to_jsonb(v_conversation),'accepted_count',v_accepted_count,'required_count',v_member_count);
end;
$function$;

create or replace function public.clear_conversation_unrestricted_request(
  p_conversation_id uuid,
  p_user_id uuid,
  p_action text
)
returns public.conversations
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_conversation public.conversations%rowtype;
begin
  select * into v_conversation from public.conversations c where c.id=p_conversation_id for update;
  if not found then raise exception 'The conversation could not be found.'; end if;
  if not exists (
    select 1 from public.conversation_members cm
    join public.profiles p on p.id=cm.user_id and p.is_deleted=false
    where cm.conversation_id=p_conversation_id and cm.user_id=p_user_id and cm.left_at is null
  ) then raise exception 'You are not an active member of this conversation.'; end if;

  if p_action='cancel' and v_conversation.unrestricted_requested_by<>p_user_id then
    raise exception 'You do not have an unrestricted-mode request to cancel.';
  end if;
  if p_action='decline' and (v_conversation.unrestricted_requested_by is null or v_conversation.unrestricted_requested_by=p_user_id) then
    raise exception 'There is no request from another member to decline.';
  end if;
  if p_action not in ('cancel','decline','protect') then raise exception 'The moderation action is invalid.'; end if;

  update public.conversations
  set moderation_mode='protected',unrestricted_requested_by=null,unrestricted_requested_at=null
  where id=p_conversation_id returning * into v_conversation;
  delete from public.conversation_moderation_consents where conversation_id=p_conversation_id;
  return v_conversation;
end;
$function$;

revoke all on function public.request_conversation_unrestricted(uuid, uuid) from public, anon, authenticated;
revoke all on function public.accept_conversation_unrestricted(uuid, uuid) from public, anon, authenticated;
revoke all on function public.clear_conversation_unrestricted_request(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.request_conversation_unrestricted(uuid, uuid) to service_role;
grant execute on function public.accept_conversation_unrestricted(uuid, uuid) to service_role;
grant execute on function public.clear_conversation_unrestricted_request(uuid, uuid, text) to service_role;

create or replace function private.handle_deleted_profile_group_memberships()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_member record;
  v_new_owner uuid;
begin
  if new.is_deleted=true and old.is_deleted=false then
    for v_member in
      select c.id as conversation_id,cm.role
      from public.conversation_members cm
      join public.conversations c on c.id=cm.conversation_id
      where cm.user_id=new.id and cm.left_at is null and c.conversation_type='group'
    loop
      if v_member.role='owner' then
        select cm.user_id into v_new_owner
        from public.conversation_members cm
        join public.profiles p on p.id=cm.user_id and p.is_deleted=false
        where cm.conversation_id=v_member.conversation_id
          and cm.left_at is null and cm.user_id<>new.id
        order by cm.joined_at,cm.user_id limit 1;

        if v_new_owner is null then
          delete from public.conversations where id=v_member.conversation_id;
          continue;
        end if;
        update public.conversation_members set role='owner'
        where conversation_id=v_member.conversation_id and user_id=v_new_owner and left_at is null;
        update public.conversations set created_by=v_new_owner where id=v_member.conversation_id;
      end if;

      update public.conversation_members set left_at=pg_catalog.now()
      where conversation_id=v_member.conversation_id and user_id=new.id and left_at is null;
      update public.conversations
      set moderation_mode='protected',unrestricted_requested_by=null,unrestricted_requested_at=null
      where id=v_member.conversation_id;
      delete from public.conversation_moderation_consents where conversation_id=v_member.conversation_id;
    end loop;
  end if;
  return new;
end;
$function$;
revoke all on function private.handle_deleted_profile_group_memberships() from public, anon, authenticated;
drop trigger if exists handle_deleted_profile_group_memberships on public.profiles;
create trigger handle_deleted_profile_group_memberships
  after update of is_deleted on public.profiles
  for each row execute function private.handle_deleted_profile_group_memberships();

do $$
begin
  if exists (select 1 from pg_publication where pubname='supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname='supabase_realtime' and schemaname='public' and tablename='conversation_members'
     ) then
    alter publication supabase_realtime add table public.conversation_members;
  end if;
end
$$;

grant update on table public.conversations to service_role;


-- Removed members may read only their own membership row so Realtime can notify
-- their clients that access has ended; current rosters remain active-member only.
drop policy if exists "Active group members can view active roster" on public.conversation_members;
drop policy if exists "Active members can view the roster and users can view their own membership" on public.conversation_members;
create policy "Active members can view the roster and users can view their own membership"
  on public.conversation_members for select to authenticated
  using (
    user_id = (select auth.uid())
    or (left_at is null and private.is_conversation_member(conversation_id))
  );

-- Hide stale read receipts for people who have left or been removed.
drop policy if exists "Conversation members can view read receipts" on public.conversation_reads;
drop policy if exists "Active members can view current member read receipts" on public.conversation_reads;
create policy "Active members can view current member read receipts"
  on public.conversation_reads for select to authenticated
  using (
    private.is_conversation_member(conversation_id)
    and exists (
      select 1
      from public.conversation_members cm
      join public.profiles p on p.id = cm.user_id
      where cm.conversation_id = conversation_reads.conversation_id
        and cm.user_id = conversation_reads.user_id
        and cm.left_at is null
        and p.is_deleted = false
    )
  );


-- Remove the legacy duplicate SELECT policy left by the pre-group read-receipt rules.
drop policy if exists "Active conversation members can view read receipts" on public.conversation_reads;


-- ============================================================================
-- Group photos, complete member departure cleanup, and visible consent feedback
-- ============================================================================

alter table public.conversations add column if not exists photo_path text;
alter table public.conversations
  drop constraint if exists conversations_photo_path_type_check;
alter table public.conversations
  add constraint conversations_photo_path_type_check
  check (photo_path is null or conversation_type = 'group');

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('group-photos', 'group-photos', false, 2097152, array['image/jpeg']::text[])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Group members can view group photos" on storage.objects;
create policy "Group members can view group photos"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'group-photos'
    and exists (
      select 1
      from public.conversations c
      where c.conversation_type = 'group'
        and c.id::text = split_part(objects.name, '/', 1)
        and private.is_conversation_member(c.id)
    )
  );

drop policy if exists "Group owners can upload group photos" on storage.objects;
create policy "Group owners can upload group photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'group-photos'
    and array_length(storage.foldername(objects.name), 1) = 2
    and split_part(objects.name, '/', 2) = (select auth.uid())::text
    and split_part(objects.name, '/', 3) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]jpg$'
    and exists (
      select 1
      from public.conversations c
      join public.conversation_members cm
        on cm.conversation_id = c.id
       and cm.user_id = (select auth.uid())
       and cm.role = 'owner'
       and cm.left_at is null
      join public.profiles p
        on p.id = cm.user_id
       and p.is_deleted = false
      where c.conversation_type = 'group'
        and c.id::text = split_part(objects.name, '/', 1)
    )
  );

drop policy if exists "Group owners can delete group photos" on storage.objects;
create policy "Group owners can delete group photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'group-photos'
    and exists (
      select 1
      from public.conversations c
      join public.conversation_members cm
        on cm.conversation_id = c.id
       and cm.user_id = (select auth.uid())
       and cm.role = 'owner'
       and cm.left_at is null
      where c.conversation_type = 'group'
        and c.id::text = split_part(objects.name, '/', 1)
    )
  );

-- Service-role actions remove the corresponding read receipt when a member exits.
grant select, delete on table public.conversation_reads to service_role;

delete from public.conversation_reads r
using public.conversation_members cm
join public.conversations c on c.id = cm.conversation_id
where c.conversation_type = 'group'
  and cm.left_at is not null
  and r.conversation_id = cm.conversation_id
  and r.user_id = cm.user_id;

delete from public.conversation_members cm
using public.conversations c
where c.id = cm.conversation_id
  and c.conversation_type = 'group'
  and cm.left_at is not null;

create or replace function public.remove_group_member(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_target_id uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_actor_role text;
  v_target_role text;
begin
  select * into v_group
  from public.conversations c
  where c.id = p_conversation_id
  for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;

  select cm.role into v_actor_role
  from public.conversation_members cm
  where cm.conversation_id = p_conversation_id and cm.user_id = p_actor_id and cm.left_at is null;
  select cm.role into v_target_role
  from public.conversation_members cm
  where cm.conversation_id = p_conversation_id and cm.user_id = p_target_id and cm.left_at is null;

  if v_target_role is null then raise exception 'That person is not an active group member.'; end if;
  if p_actor_id = p_target_id then raise exception 'Use Leave group to remove yourself.'; end if;
  if v_target_role = 'owner' then raise exception 'The group owner cannot be removed.'; end if;
  if v_actor_role = 'admin' and v_target_role <> 'member' then raise exception 'Admins can only remove regular members.'; end if;
  if v_actor_role not in ('owner', 'admin') or v_actor_role is null then
    raise exception 'Only group owners and admins can remove members.';
  end if;

  delete from public.conversation_reads
  where conversation_id = p_conversation_id and user_id = p_target_id;
  delete from public.conversation_members
  where conversation_id = p_conversation_id and user_id = p_target_id;

  update public.conversations
  set moderation_mode = 'protected',
      unrestricted_requested_by = null,
      unrestricted_requested_at = null
  where id = p_conversation_id;
  delete from public.conversation_moderation_consents
  where conversation_id = p_conversation_id;
end;
$function$;

create or replace function public.leave_group(
  p_conversation_id uuid,
  p_user_id uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_role text;
  v_new_owner uuid;
begin
  select * into v_group
  from public.conversations c
  where c.id = p_conversation_id
  for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;

  select cm.role into v_role
  from public.conversation_members cm
  where cm.conversation_id = p_conversation_id
    and cm.user_id = p_user_id
    and cm.left_at is null;
  if v_role is null then raise exception 'You are no longer a member of this group.'; end if;

  if v_role = 'owner' then
    select cm.user_id into v_new_owner
    from public.conversation_members cm
    join public.profiles p on p.id = cm.user_id and p.is_deleted = false
    where cm.conversation_id = p_conversation_id
      and cm.left_at is null
      and cm.user_id <> p_user_id
    order by cm.joined_at, cm.user_id
    limit 1;

    if v_new_owner is null then
      delete from public.conversations where id = p_conversation_id;
      return;
    end if;

    update public.conversation_members
    set role = 'owner'
    where conversation_id = p_conversation_id and user_id = v_new_owner and left_at is null;
    update public.conversations
    set created_by = v_new_owner
    where id = p_conversation_id;
  end if;

  delete from public.conversation_reads
  where conversation_id = p_conversation_id and user_id = p_user_id;
  delete from public.conversation_members
  where conversation_id = p_conversation_id and user_id = p_user_id;

  update public.conversations
  set moderation_mode = 'protected',
      unrestricted_requested_by = null,
      unrestricted_requested_at = null
  where id = p_conversation_id;
  delete from public.conversation_moderation_consents
  where conversation_id = p_conversation_id;
end;
$function$;

create or replace function public.update_group_photo(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_photo_path text
)
returns text
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_group public.conversations%rowtype;
  v_role text;
  v_old_path text;
begin
  select * into v_group
  from public.conversations c
  where c.id = p_conversation_id
  for update;
  if not found or v_group.conversation_type <> 'group' then raise exception 'The group could not be found.'; end if;

  select cm.role into v_role
  from public.conversation_members cm
  where cm.conversation_id = p_conversation_id
    and cm.user_id = p_actor_id
    and cm.left_at is null;
  if v_role <> 'owner' or v_role is null then
    raise exception 'Only the group owner can change the group photo.';
  end if;

  if p_photo_path is not null and p_photo_path !~ (
    '^' || p_conversation_id::text || '/' || p_actor_id::text ||
    '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]jpg$'
  ) then
    raise exception 'The group photo path is invalid.';
  end if;

  v_old_path := v_group.photo_path;
  update public.conversations set photo_path = p_photo_path where id = p_conversation_id;
  return v_old_path;
end;
$function$;

revoke all on function public.remove_group_member(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.leave_group(uuid, uuid) from public, anon, authenticated;
revoke all on function public.update_group_photo(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.remove_group_member(uuid, uuid, uuid) to service_role;
grant execute on function public.leave_group(uuid, uuid) to service_role;
grant execute on function public.update_group_photo(uuid, uuid, text) to service_role;

create or replace function private.handle_deleted_profile_group_memberships()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_member record;
  v_new_owner uuid;
begin
  if new.is_deleted = true and old.is_deleted = false then
    for v_member in
      select c.id as conversation_id, cm.role
      from public.conversation_members cm
      join public.conversations c on c.id = cm.conversation_id
      where cm.user_id = new.id
        and cm.left_at is null
        and c.conversation_type = 'group'
    loop
      if v_member.role = 'owner' then
        select cm.user_id into v_new_owner
        from public.conversation_members cm
        join public.profiles p on p.id = cm.user_id and p.is_deleted = false
        where cm.conversation_id = v_member.conversation_id
          and cm.left_at is null
          and cm.user_id <> new.id
        order by cm.joined_at, cm.user_id
        limit 1;

        if v_new_owner is null then
          delete from public.conversations where id = v_member.conversation_id;
          continue;
        end if;

        update public.conversation_members set role = 'owner'
        where conversation_id = v_member.conversation_id
          and user_id = v_new_owner and left_at is null;
        update public.conversations set created_by = v_new_owner
        where id = v_member.conversation_id;
      end if;

      delete from public.conversation_members
      where conversation_id = v_member.conversation_id and user_id = new.id;

      update public.conversations
      set moderation_mode = 'protected',
          unrestricted_requested_by = null,
          unrestricted_requested_at = null
      where id = v_member.conversation_id;
      delete from public.conversation_moderation_consents
      where conversation_id = v_member.conversation_id;
    end loop;
  end if;
  return new;
end;
$function$;

revoke all on function private.handle_deleted_profile_group_memberships() from public, anon, authenticated;
drop trigger if exists handle_deleted_profile_group_memberships on public.profiles;
create trigger handle_deleted_profile_group_memberships
  after update of is_deleted on public.profiles
  for each row execute function private.handle_deleted_profile_group_memberships();


-- Group photo writes are performed only by upload-group-photo after AI image
-- moderation. Browsers can download through membership-scoped SELECT only.
drop policy if exists "Group owners can upload group photos" on storage.objects;
drop policy if exists "Group owners can delete group photos" on storage.objects;
