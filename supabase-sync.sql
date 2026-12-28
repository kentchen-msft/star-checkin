begin;

create schema if not exists star_checkin_private;
revoke all on schema star_checkin_private from public, anon, authenticated;

create table if not exists star_checkin_private.rooms (
  room_id text primary key check (room_id ~ '^[0-9a-f]{64}$'),
  proof_hash text not null check (proof_hash ~ '^[0-9a-f]{64}$'),
  revision integer not null default 0 check (revision >= 0),
  iv text,
  payload text,
  check (
    (revision = 0 and iv is null and payload is null) or
    (revision > 0 and iv is not null and payload is not null)
  )
);

alter table star_checkin_private.rooms enable row level security;
revoke all on table star_checkin_private.rooms from public, anon, authenticated;

create or replace function public.star_checkin_read(p_room text, p_proof text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_room is null or p_room !~ '^[0-9a-f]{64}$' or
     p_proof is null or p_proof !~ '^[0-9a-f]{64}$' then
    return null;
  end if;

  return (
    select pg_catalog.jsonb_build_object('revision', room.revision, 'iv', room.iv, 'payload', room.payload)
    from star_checkin_private.rooms as room
    where room.room_id = p_room
      and room.proof_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_proof, 'UTF8')), 'hex')
  );
end;
$$;

create or replace function public.star_checkin_write(
  p_room text, p_proof text, p_revision integer, p_iv text, p_payload text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_room is null or p_room !~ '^[0-9a-f]{64}$' or
     p_proof is null or p_proof !~ '^[0-9a-f]{64}$' or
     p_revision is null or p_revision < 0 or p_revision >= 2147483647 or
     p_iv is null or p_iv !~ '^[0-9a-f]{24}$' or
     p_payload is null or pg_catalog.length(p_payload) not between 32 and 24000 or
     pg_catalog.length(p_payload) % 2 <> 0 or p_payload !~ '^[0-9a-f]+$' then
    return false;
  end if;

  update star_checkin_private.rooms
  set revision = p_revision + 1, iv = p_iv, payload = p_payload
  where room_id = p_room
    and proof_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_proof, 'UTF8')), 'hex')
    and revision = p_revision;
  return found;
end;
$$;

revoke all on function public.star_checkin_read(text, text) from public, anon, authenticated;
revoke all on function public.star_checkin_write(text, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.star_checkin_read(text, text) to anon;
grant execute on function public.star_checkin_write(text, text, integer, text, text) to anon;

notify pgrst, 'reload schema';
commit;
