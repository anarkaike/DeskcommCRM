-- manifest: Fences Telegram campaign-reply attribution and opt-out closure under the webhook claim, preserving the canonical campaign window and replay behavior.

begin;

create or replace function public.fn_telegram_campaign_reply_window_hours(p_settings jsonb)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_config jsonb;
  v_rule record;
  v_value jsonb;
  v_number numeric;
  v_hours integer := 72;
begin
  if jsonb_typeof(p_settings) is distinct from 'object' then
    return 72;
  end if;

  v_config := p_settings -> 'campanhas';
  if jsonb_typeof(v_config) is distinct from 'object' then
    return 72;
  end if;

  -- Mirror the complete Zod object: any invalid known field falls back to the
  -- whole default object, while unknown keys remain ignored.
  for v_rule in
    select *
      from (values
        ('atribuicao_horas', 1, 720, false),
        ('intervalo_segundos', 1, 86400, true),
        ('janela_inicio_hora', 0, 23, true),
        ('janela_fim_hora', 1, 24, true),
        ('teto_diario', 1, 10000, true),
        ('teto_horario', 1, 10000, true)
      ) as rules(field_name, min_value, max_value, nullable)
  loop
    if not (v_config ? v_rule.field_name) then
      continue;
    end if;

    v_value := v_config -> v_rule.field_name;
    if jsonb_typeof(v_value) = 'null' and v_rule.nullable then
      continue;
    end if;
    if jsonb_typeof(v_value) is distinct from 'number' then
      return 72;
    end if;

    v_number := (v_config ->> v_rule.field_name)::numeric;
    if v_number <> trunc(v_number)
       or v_number < v_rule.min_value
       or v_number > v_rule.max_value then
      return 72;
    end if;
    if v_rule.field_name = 'atribuicao_horas' then
      v_hours := v_number::integer;
    end if;
  end loop;

  return v_hours;
end;
$$;

revoke all on function public.fn_telegram_campaign_reply_window_hours(jsonb)
  from public, anon, authenticated, service_role;

comment on function public.fn_telegram_campaign_reply_window_hours(jsonb) is
  'Validates the complete campaigns settings object like its canonical Zod schema and returns the attribution window, defaulting the whole object to 72 hours on any known-field error.';

create table if not exists public.telegram_campaign_reply_receipts (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_id uuid not null references public.event_log(id) on delete cascade,
  archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  outcome text not null check (outcome in ('processed', 'personal_contact')),
  attributed_recipient_id uuid references public.campaign_recipients(id) on delete set null,
  attributed boolean not null default false,
  opt_out_closed integer not null default 0 check (opt_out_closed >= 0),
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id)
);

alter table public.telegram_campaign_reply_receipts enable row level security;
revoke all on public.telegram_campaign_reply_receipts from public, anon, authenticated, service_role;

comment on table public.telegram_campaign_reply_receipts is
  'Replay receipt for Telegram campaign-reply attribution and opt-out closure performed under the webhook event claim.';

create or replace function public.fn_telegram_campaign_reply_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_bot_id text;
  v_received_at timestamptz;
  v_contact_is_personal boolean;
  v_contact_is_blocked boolean;
  v_settings jsonb;
  v_window_hours integer;
  v_target_id uuid;
  v_attributed boolean := false;
  v_updated_rows integer := 0;
  v_opt_out_closed integer := 0;
  v_existing public.telegram_campaign_reply_receipts;
begin
  if p_event_id is null
     or p_claim_token is null
     or p_organization_id is null
     or p_archive_id is null
     or p_channel_session_id is null
     or p_message_id is null
     or p_contact_id is null
     or p_conversation_id is null then
    raise exception 'telegram_campaign_reply_input_invalid' using errcode = '22023';
  end if;

  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = p_archive_id;
  if not found
     or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_campaign_reply_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_archive_body
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status = 'processed'
     and w.valid_signature is true
     and w.raw_body is not null
   for share;
  if not found then
    raise exception 'telegram_campaign_reply_archive_not_processed' using errcode = '40001';
  end if;

  if jsonb_typeof(v_archive_body) is distinct from 'object'
     or jsonb_typeof(v_archive_body -> 'message') is distinct from 'object'
     or v_archive_body #>> '{message,chat,type}' is distinct from 'private'
     or v_archive_body #> '{message,from,is_bot}' = 'true'::jsonb
     or jsonb_typeof(v_archive_body #> '{message,text}') is distinct from 'string' then
    raise exception 'telegram_campaign_reply_archive_message_invalid' using errcode = '23503';
  end if;

  select s.telegram_bot_id into v_bot_id
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found or nullif(v_bot_id, '') is null then
    raise exception 'telegram_campaign_reply_session_mismatch' using errcode = '23503';
  end if;

  perform 1
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
     and c.channel_session_id = p_channel_session_id
   where m.id = p_message_id
     and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id
     and m.direction = 'inbound'
     and m.type = 'text'
     and m.body = v_archive_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_archive_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_archive_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || v_bot_id || ':'
       || (v_archive_body #>> '{message,chat,id}') || ':'
       || (v_archive_body #>> '{message,message_id}')
   for share of m;
  if not found then
    raise exception 'telegram_campaign_reply_message_scope_mismatch' using errcode = '23503';
  end if;

  select e.created_at into v_received_at
    from public.event_log e
   where e.organization_id = p_organization_id
     and e.event_type = 'message.received'
     and e.entity_kind = 'message'
     and e.entity_id = p_message_id
     and e.payload ->> 'message_id' = p_message_id::text
     and e.payload ->> 'contact_id' = p_contact_id::text
     and e.payload ->> 'conversation_id' = p_conversation_id::text
     and e.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text
   limit 1;
  if not found then
    raise exception 'telegram_campaign_reply_source_event_missing' using errcode = '23503';
  end if;

  select c.is_personal, c.is_blocked into v_contact_is_personal, v_contact_is_blocked
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
   for update;
  if not found then
    raise exception 'telegram_campaign_reply_contact_missing' using errcode = '23503';
  end if;

  select r.* into v_existing
    from public.telegram_campaign_reply_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id
   for share;
  if found then
    if v_existing.archive_id is distinct from p_archive_id
       or v_existing.channel_session_id is distinct from p_channel_session_id
       or v_existing.message_id is distinct from p_message_id
       or v_existing.contact_id is distinct from p_contact_id then
      raise exception 'telegram_campaign_reply_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', 'replayed',
      'outcome', v_existing.outcome,
      'attributed', v_existing.attributed,
      'attributed_recipient_id', v_existing.attributed_recipient_id,
      'opt_out_closed', v_existing.opt_out_closed
    );
  end if;

  if v_contact_is_personal is true then
    insert into public.telegram_campaign_reply_receipts (
      organization_id, event_id, archive_id, channel_session_id,
      message_id, contact_id, outcome
    ) values (
      p_organization_id, p_event_id, p_archive_id, p_channel_session_id,
      p_message_id, p_contact_id, 'personal_contact'
    );
    return jsonb_build_object(
      'status', 'applied', 'outcome', 'personal_contact',
      'attributed', false, 'attributed_recipient_id', null, 'opt_out_closed', 0
    );
  end if;

  select o.settings into v_settings
    from public.organizations o
   where o.id = p_organization_id;
  v_window_hours := public.fn_telegram_campaign_reply_window_hours(v_settings);

  -- Match the canonical consumer's query-then-filter contract: the most recent
  -- ten unsent-to-reply rows are the candidate set; status and future-send
  -- filtering occurs after that ten-row limit.
  with candidates as materialized (
    select r.id, r.status, r.sent_at, r.replied_at
      from public.campaign_recipients r
     where r.organization_id = p_organization_id
       and r.contact_id = p_contact_id
       and r.replied_at is null
       and r.sent_at is not null
       and r.sent_at >= v_received_at - (v_window_hours * interval '1 hour')
     order by r.sent_at desc
     limit 10
     for update
  )
  select c.id into v_target_id
    from candidates c
   where c.status in ('sent', 'delivered', 'read')
     and c.sent_at <= v_received_at
   order by c.sent_at desc
   limit 1;

  if v_target_id is not null then
    update public.campaign_recipients r
       set replied_at = v_received_at,
           status = 'replied'
     where r.id = v_target_id
       and r.organization_id = p_organization_id
       and r.contact_id = p_contact_id
       and r.replied_at is null;
    get diagnostics v_updated_rows = row_count;
    v_attributed := v_updated_rows = 1;
  end if;

  if v_contact_is_blocked is true then
    update public.campaign_recipients r
       set status = 'opted_out',
           opted_out_at = v_received_at,
           eligibility_status = 'excluded',
           exclusion_reason = 'opt_out'
     where r.organization_id = p_organization_id
       and r.contact_id = p_contact_id
       and r.status in ('pending', 'queued', 'sending', 'sent', 'delivered', 'read', 'replied');
    get diagnostics v_opt_out_closed = row_count;
  end if;

  insert into public.telegram_campaign_reply_receipts (
    organization_id, event_id, archive_id, channel_session_id,
    message_id, contact_id, outcome, attributed_recipient_id, attributed,
    opt_out_closed
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id,
    p_message_id, p_contact_id, 'processed',
    case when v_attributed then v_target_id else null end,
    v_attributed, v_opt_out_closed
  );

  return jsonb_build_object(
    'status', 'applied', 'outcome', 'processed',
    'attributed', v_attributed,
    'attributed_recipient_id', case when v_attributed then v_target_id else null end,
    'opt_out_closed', v_opt_out_closed
  );
end;
$$;

revoke all on function public.fn_telegram_campaign_reply_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.fn_telegram_campaign_reply_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) to service_role;

comment on function public.fn_telegram_campaign_reply_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) is
  'Attributes Telegram inbound replies to the most recent eligible campaign recipient and closes campaign rows after opt-out, atomically under the webhook claim with replay receipt.';

notify pgrst, 'reload schema';

commit;
