-- manifest: **Telegram compartilha a reserva de conexões do core por identidade do bot antes de cada mutação remota do webhook.** Impede que requisições concorrentes deixem o Telegram apontando para a sessão local perdedora.
-- Telegram changes a single remote webhook per bot token. Serialize activation
-- and legacy reconnect through the core connection receipt table before calling
-- Bot API, so concurrent requests cannot leave the remote URL pointing at a
-- losing local session.
alter table public.channel_connection_requests
  add column if not exists provider text,
  add column if not exists provider_account_id text;

alter table public.channel_connection_requests
  drop constraint if exists channel_connection_requests_provider_pair_check;
alter table public.channel_connection_requests
  add constraint channel_connection_requests_provider_pair_check
  check ((provider is null) = (provider_account_id is null));

create index if not exists channel_connection_requests_provider_account_idx
  on public.channel_connection_requests(provider, provider_account_id, state, lease_until)
  where provider is not null;

create or replace function public.fn_reserve_telegram_channel_connection(
  p_org uuid,
  p_key uuid,
  p_hash text,
  p_session uuid,
  p_bot_id text,
  p_allow_archived boolean default false
)
returns jsonb language plpgsql security definer set search_path=public as $$
declare
  receipt public.channel_connection_requests;
  channel public.channel_sessions;
  token uuid := gen_random_uuid();
begin
  if auth.uid() is null or not public.fn_role_at_least(p_org,'admin')
     or not public.fn_support_write_allowed(p_org) then
    raise exception 'connection_forbidden' using errcode='42501';
  end if;
  if not public.fn_session_mfa_proven() then
    raise exception 'connection_mfa_required' using errcode='42501';
  end if;
  if p_key is null or p_hash is null or length(p_hash)<>64 or p_session is null
     or p_bot_id is null or length(p_bot_id) not between 1 and 32 then
    raise exception 'telegram_connection_invalid_request' using errcode='22023';
  end if;

  -- Bot identity is global to the Telegram installation, not tenant-scoped.
  perform pg_advisory_xact_lock(hashtextextended('telegram:'||p_bot_id, 2281));
  select * into channel from public.channel_sessions
    where organization_id=p_org and id=p_session and provider='telegram'
      and telegram_bot_id=p_bot_id
      and (archived_at is null or p_allow_archived) for update;
  if not found then raise exception 'telegram_connection_not_found' using errcode='P0002'; end if;
  if exists(select 1 from public.channel_sessions s
      where s.provider='telegram' and s.telegram_bot_id=p_bot_id
        and s.archived_at is null and s.id<>p_session) then
    raise exception 'telegram_bot_already_registered' using errcode='23505';
  end if;

  select * into receipt from public.channel_connection_requests
    where organization_id=p_org and idempotency_key=p_key for update;
  if found then
    if receipt.request_hash<>p_hash or receipt.provider is distinct from 'telegram'
       or receipt.provider_account_id is distinct from p_bot_id
       or receipt.channel_session_id is distinct from p_session then
      raise exception 'idempotency_conflict' using errcode='22023';
    end if;
    if receipt.state='succeeded' then
      return jsonb_build_object('replay',true,'receipt_id',receipt.id);
    end if;
    if receipt.state='processing' and receipt.lease_until>now() then
      raise exception 'telegram_connection_in_progress' using errcode='55P03';
    end if;
    if exists(select 1 from public.channel_connection_requests r
        where r.provider='telegram' and r.provider_account_id=p_bot_id
          and r.id<>receipt.id and r.state='processing' and r.lease_until>now()) then
      raise exception 'telegram_connection_in_progress' using errcode='55P03';
    end if;
    update public.channel_connection_requests
      set state='processing', lease_token=token, lease_until=now()+interval '5 minutes',
          remote_created=false, updated_at=now()
      where id=receipt.id returning * into receipt;
  else
    if exists(select 1 from public.channel_connection_requests r
        where r.provider='telegram' and r.provider_account_id=p_bot_id
          and r.state='processing' and r.lease_until>now()) then
      raise exception 'telegram_connection_in_progress' using errcode='55P03';
    end if;
    insert into public.channel_connection_requests(
      organization_id,idempotency_key,request_hash,channel_session_id,
      provider,provider_account_id,lease_token,lease_until
    ) values (
      p_org,p_key,p_hash,p_session,'telegram',p_bot_id,token,now()+interval '5 minutes'
    ) returning * into receipt;
  end if;
  return jsonb_build_object('replay',false,'receipt_id',receipt.id,'lease_token',token);
end;
$$;
revoke all on function public.fn_reserve_telegram_channel_connection(uuid,uuid,text,uuid,text,boolean)
  from public,anon;
grant execute on function public.fn_reserve_telegram_channel_connection(uuid,uuid,text,uuid,text,boolean)
  to authenticated;

create or replace function public.fn_finish_telegram_channel_connection(
  p_org uuid,
  p_receipt uuid,
  p_lease uuid,
  p_status text
)
returns jsonb language plpgsql security definer set search_path=public as $$
declare receipt public.channel_connection_requests;
begin
  if p_status not in ('succeeded','failed') then
    raise exception 'telegram_connection_invalid_status' using errcode='22023';
  end if;
  select * into receipt from public.channel_connection_requests
    where organization_id=p_org and id=p_receipt and provider='telegram' for update;
  if not found or receipt.state<>'processing' or receipt.lease_token<>p_lease
     or receipt.lease_until<=now() then
    raise exception 'connection_lease_lost' using errcode='55P03';
  end if;
  update public.channel_connection_requests
    set state=p_status, updated_at=now()
    where id=p_receipt;
  return jsonb_build_object('finished',true,'state',p_status);
end;
$$;
revoke all on function public.fn_finish_telegram_channel_connection(uuid,uuid,uuid,text)
  from public,anon,authenticated;
grant execute on function public.fn_finish_telegram_channel_connection(uuid,uuid,uuid,text)
  to service_role;
