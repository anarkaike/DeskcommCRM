-- manifest: Autoriza a IA por campanha de entrada e registra o agente da conversa sob o claim Telegram vigente, com receipt replay-safe.

-- Mantém os limites de string do schema Zod canônico, que usa unidades UTF-16.
-- Retorna cedo quando o limite já foi excedido para não percorrer strings enormes.
create or replace function public.f_telegram_campaign_utf16_length(p_text text, p_limit integer)
returns integer
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v_index integer;
  v_codepoints integer := pg_catalog.length(p_text);
  v_units integer := 0;
begin
  if p_limit < 0 or v_codepoints > p_limit then
    return p_limit + 1;
  end if;
  for v_index in 1..v_codepoints loop
    v_units := v_units + case
      when pg_catalog.ascii(pg_catalog.substr(p_text, v_index, 1)) > 65535 then 2
      else 1
    end;
    if v_units > p_limit then
      return v_units;
    end if;
  end loop;
  return v_units;
end;
$$;

revoke all on function public.f_telegram_campaign_utf16_length(text, integer)
  from public, anon, authenticated, service_role;

comment on function public.f_telegram_campaign_utf16_length(text, integer) is
  'Internal UTF-16 length helper matching JavaScript string.length for campaign schema bounds.';

create table if not exists public.telegram_entry_campaign_receipts (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_id uuid not null references public.event_log(id) on delete cascade,
  archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  outcome text not null check (outcome in ('gate_open', 'empty_text', 'already_authorized', 'no_match', 'matched', 'personal_contact')),
  campaign_id text,
  candidate_agent_id uuid,
  authorization_result text not null check (authorization_result in ('not_attempted', 'granted', 'opted_out')),
  agent_result text not null check (agent_result in ('not_requested', 'set', 'already_selected', 'unavailable')),
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id)
);

alter table public.telegram_entry_campaign_receipts enable row level security;
revoke all on public.telegram_entry_campaign_receipts from public, anon, authenticated, service_role;

comment on table public.telegram_entry_campaign_receipts is
  'Minimal event-scoped receipt for Telegram entry-campaign authorization and conversation-agent selection.';

create or replace function public.fn_telegram_entry_campaign_claimed(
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
  v_body jsonb;
  v_text text;
  v_bot_id text;
  v_session_metadata jsonb;
  v_org_settings jsonb;
  v_contact_is_personal boolean;
  v_contact_authorized_at timestamptz;
  v_contact_ai_opt_out boolean;
  v_existing public.telegram_entry_campaign_receipts;
  v_campaign jsonb;
  v_campaigns jsonb;
  v_campaign_id text;
  v_match_type text;
  v_match_value text;
  v_normalized_text text;
  v_normalized_value text;
  v_candidate_agent_id uuid;
  v_agent_id uuid;
  v_agent_is_available boolean := false;
  v_outcome text;
  v_authorization_result text := 'not_attempted';
  v_agent_result text := 'not_requested';
  v_updated_contact uuid;
  v_updated_conversation uuid;
  v_current_conversation_agent uuid;
begin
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
    raise exception 'telegram_entry_campaign_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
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
    raise exception 'telegram_entry_campaign_archive_not_processed' using errcode = '40001';
  end if;
  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb
     or jsonb_typeof(v_body #> '{message,text}') is distinct from 'string' then
    raise exception 'telegram_entry_campaign_archive_message_invalid' using errcode = '23503';
  end if;

  select s.telegram_bot_id, s.metadata into v_bot_id, v_session_metadata
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found or nullif(v_bot_id, '') is null then
    raise exception 'telegram_entry_campaign_session_mismatch' using errcode = '23503';
  end if;

  select m.body into v_text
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
     and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || v_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':'
       || (v_body #>> '{message,message_id}')
   for share of m;
  if not found then
    raise exception 'telegram_entry_campaign_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_entry_campaign_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id;
  if found then
    if v_existing.archive_id <> p_archive_id
       or v_existing.channel_session_id <> p_channel_session_id
       or v_existing.message_id <> p_message_id
       or v_existing.contact_id <> p_contact_id
       or v_existing.conversation_id <> p_conversation_id then
      raise exception 'telegram_entry_campaign_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', v_existing.outcome,
      'campaign_id', v_existing.campaign_id,
      'candidate_agent_id', v_existing.candidate_agent_id,
      'authorization_result', v_existing.authorization_result,
      'agent_result', v_existing.agent_result,
      'replayed', true
    );
  end if;

  select o.settings into v_org_settings
    from public.organizations o
   where o.id = p_organization_id
   for share;
  if not found then
    raise exception 'telegram_entry_campaign_organization_mismatch' using errcode = '23503';
  end if;

  select c.campaign_entry_agent_id into v_current_conversation_agent
    from public.conversations c
   where c.id = p_conversation_id
     and c.organization_id = p_organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
     and c.channel_session_id = p_channel_session_id
   for update;
  if not found then
    raise exception 'telegram_entry_campaign_conversation_mismatch' using errcode = '23503';
  end if;

  select c.is_personal, c.ai_authorized_at, c.ai_opt_out
    into v_contact_is_personal, v_contact_authorized_at, v_contact_ai_opt_out
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
   for update;
  if not found then
    raise exception 'telegram_entry_campaign_contact_mismatch' using errcode = '23503';
  end if;

  if v_contact_is_personal is true then
    v_outcome := 'personal_contact';
  elsif nullif(btrim(v_text), '') is null then
    v_outcome := 'empty_text';
  elsif v_session_metadata #>> '{ai_gate}' is distinct from 'allowlist' then
    v_outcome := 'gate_open';
  elsif v_contact_authorized_at is not null then
    v_outcome := 'already_authorized';
  else
    v_normalized_text := btrim(regexp_replace(
      lower(regexp_replace(normalize(v_text, NFD), U&'[\0300-\036F]', '', 'g')),
      U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+',
      ' ',
      'g'
    ));
    v_campaigns := v_org_settings -> 'campanhas_whatsapp';

    if jsonb_typeof(v_campaigns) = 'array' then
      for v_campaign in
        select c.value
          from jsonb_array_elements(v_campaigns) with ordinality as c(value, ord)
         where c.ord <= 100
         order by c.ord
      loop
        if jsonb_typeof(v_campaign) is distinct from 'object'
           or jsonb_typeof(v_campaign -> 'id') is distinct from 'string'
           or public.f_telegram_campaign_utf16_length(v_campaign ->> 'id', 64) not between 1 and 64
           or jsonb_typeof(v_campaign -> 'match') is distinct from 'object'
           or jsonb_typeof(v_campaign #> '{match,tipo}') is distinct from 'string'
           or v_campaign #>> '{match,tipo}' not in ('contains', 'starts_with')
           or jsonb_typeof(v_campaign #> '{match,valor}') is distinct from 'string'
           or public.f_telegram_campaign_utf16_length(v_campaign #>> '{match,valor}', 400) not between 3 and 400
           or (v_campaign ? 'label' and (
                 jsonb_typeof(v_campaign -> 'label') is distinct from 'string'
                 or public.f_telegram_campaign_utf16_length(v_campaign ->> 'label', 120) not between 1 and 120
               ))
           or (v_campaign ? 'segmento' and (
                 jsonb_typeof(v_campaign -> 'segmento') is distinct from 'string'
                 or public.f_telegram_campaign_utf16_length(v_campaign ->> 'segmento', 64) not between 1 and 64
               ))
           or (v_campaign ? 'agent_id' and (
                 jsonb_typeof(v_campaign -> 'agent_id') is distinct from 'string'
                 or (v_campaign ->> 'agent_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
               ))
           or (v_campaign ? 'channel_session_id' and (
                 jsonb_typeof(v_campaign -> 'channel_session_id') is distinct from 'string'
                 or (v_campaign ->> 'channel_session_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
               )) then
          continue;
        end if;

        if v_campaign ? 'channel_session_id'
           and (v_campaign ->> 'channel_session_id')::uuid <> p_channel_session_id then
          continue;
        end if;

        v_match_type := v_campaign #>> '{match,tipo}';
        v_match_value := v_campaign #>> '{match,valor}';
        v_normalized_value := btrim(regexp_replace(
          lower(regexp_replace(normalize(v_match_value, NFD), U&'[\0300-\036F]', '', 'g')),
          U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+',
          ' ',
          'g'
        ));
        if v_normalized_value = '' then
          continue;
        end if;

        if (v_match_type = 'starts_with' and left(v_normalized_text, length(v_normalized_value)) = v_normalized_value)
           or (v_match_type = 'contains' and position(v_normalized_value in v_normalized_text) > 0) then
          v_campaign_id := v_campaign ->> 'id';
          if v_campaign ? 'agent_id' then
            v_candidate_agent_id := (v_campaign ->> 'agent_id')::uuid;
          end if;
          exit;
        end if;
      end loop;
    end if;

    if v_campaign_id is null then
      v_outcome := 'no_match';
    else
      v_outcome := 'matched';
      if v_contact_ai_opt_out is false then
        update public.contacts
           set ai_authorized_at = clock_timestamp(),
               ai_authorized_reason = 'campanha:' || v_campaign_id
         where id = p_contact_id
           and organization_id = p_organization_id
           and ai_authorized_at is null
           and ai_opt_out is false
        returning id into v_updated_contact;
        if v_updated_contact is null then
          raise exception 'telegram_entry_campaign_authorization_state_stale' using errcode = '40001';
        end if;
        v_authorization_result := 'granted';
      else
        v_authorization_result := 'opted_out';
      end if;

      if v_candidate_agent_id is not null then
        select a.id into v_agent_id
          from public.ai_agents a
         where a.id = v_candidate_agent_id
           and a.organization_id = p_organization_id
         for key share;
        if not found then
          v_agent_result := 'unavailable';
        else
          update public.conversations
             set campaign_entry_agent_id = v_candidate_agent_id
           where id = p_conversation_id
             and organization_id = p_organization_id
             and campaign_entry_agent_id is null
          returning id into v_updated_conversation;
          if v_updated_conversation is not null then
            v_agent_result := 'set';
          elsif v_current_conversation_agent is not null then
            v_agent_result := 'already_selected';
          else
            raise exception 'telegram_entry_campaign_agent_state_stale' using errcode = '40001';
          end if;
        end if;
      end if;
    end if;
  end if;

  insert into public.telegram_entry_campaign_receipts (
    organization_id, event_id, archive_id, channel_session_id, message_id,
    contact_id, conversation_id, outcome, campaign_id, candidate_agent_id,
    authorization_result, agent_result
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id,
    p_contact_id, p_conversation_id, v_outcome, v_campaign_id, v_candidate_agent_id,
    v_authorization_result, v_agent_result
  );

  return jsonb_build_object(
    'status', v_outcome,
    'campaign_id', v_campaign_id,
    'candidate_agent_id', v_candidate_agent_id,
    'authorization_result', v_authorization_result,
    'agent_result', v_agent_result,
    'replayed', false
  );
end;
$$;

revoke all on function public.fn_telegram_entry_campaign_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_entry_campaign_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  to service_role;

comment on function public.fn_telegram_entry_campaign_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid) is
  'Applies entry-campaign AI authorization and conversation-agent selection under the active Telegram event claim, with atomic replay receipt.';

notify pgrst, 'reload schema';
