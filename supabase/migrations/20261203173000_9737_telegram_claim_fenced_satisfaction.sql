-- manifest: Captures Telegram satisfaction replies and their close effects atomically under the current event claim.

begin;

create table if not exists public.telegram_satisfaction_captures (
  organization_id uuid not null,
  event_id uuid not null,
  message_id uuid not null,
  outcome text not null check (outcome in ('captured', 'not_captured')),
  reason text check (reason is null or reason in ('no_request', 'expired', 'conversation_continued', 'another_reply')),
  satisfaction_id uuid,
  note smallint check (note is null or note between 1 and 5),
  reclosed boolean not null default false,
  demand_closed boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id),
  constraint telegram_satisfaction_captures_outcome_consistent check (
    (outcome = 'captured' and reason is null and satisfaction_id is not null and note is not null)
    or (outcome = 'not_captured' and reason is not null and satisfaction_id is null and note is null
      and reclosed is false and demand_closed is false)
  )
);

alter table public.telegram_satisfaction_captures enable row level security;
revoke all on public.telegram_satisfaction_captures from public, anon, authenticated, service_role;
grant select on public.telegram_satisfaction_captures to service_role;

create unique index if not exists api_audit_telegram_satisfaction_event_unique
  on public.api_audit_log (
    organization_id,
    resource_id,
    (metadata ->> 'telegram_event_id')
  )
  where action = 'satisfacao.nota_recebida'
    and resource_type = 'conversation'
    and metadata ? 'telegram_event_id';

create or replace function public.fn_telegram_satisfaction_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_note smallint
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_message record;
  v_existing public.telegram_satisfaction_captures;
  v_request public.satisfacao_do_atendimento;
  v_conversation public.conversations;
  v_demand public.demandas;
  v_other_outbound boolean;
  v_reclosed boolean := false;
  v_demand_closed boolean := false;
  v_episode_count integer;
  v_reason text;
  v_received_at timestamptz := clock_timestamp();
  v_rating_text text;
  v_parsed_note smallint;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event' and e.entity_id = p_archive_id;
  if not found or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_archive_body
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null;
  if not found then
    raise exception 'telegram_archive_not_processed' using errcode = '40001';
  end if;

  select m.id, m.body, m.sent_at, m.service_revision, m.external_id, m.metadata
    into v_message
    from public.messages m
    join public.conversations c on c.id = m.conversation_id and c.organization_id = m.organization_id
    join public.channel_sessions s on s.id = m.channel_session_id and s.organization_id = m.organization_id
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id and c.contact_id = p_contact_id
     and s.provider = 'telegram' and m.direction = 'inbound' and m.type = 'text'
     and m.body = v_archive_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_archive_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_archive_body #>> '{message,chat,id}'
     and v_archive_body #>> '{message,message_id}' = split_part(m.external_id, ':', 4);
  if not found then
    raise exception 'telegram_satisfaction_message_scope_mismatch' using errcode = '23503';
  end if;

  v_rating_text := regexp_replace(
    v_message.body,
    U&'[\+01F300-\+01FAFF\2600-\27BF\FE0F\2705\274C]',
    ' ',
    'g'
  );
  v_rating_text := regexp_replace(
    v_rating_text,
    '^(nota|minha nota( e| é)?)\s*[:-]?\s*',
    '',
    'i'
  );
  v_rating_text := btrim(regexp_replace(v_rating_text, U&'["\0027\201D\2019]', '', 'g'));
  if v_rating_text ~ '^[1-5]([.,!;:)\]]|\s*(de\s*)?5)?$' then
    v_parsed_note := substring(v_rating_text from '^([1-5])')::smallint;
  end if;
  if p_note is null or p_note < 1 or p_note > 5 or p_note is distinct from v_parsed_note then
    raise exception 'telegram_satisfaction_note_mismatch' using errcode = '22023';
  end if;

  perform public.fn_service_lock(p_organization_id, p_contact_id);
  select * into v_conversation
    from public.conversations c
   where c.organization_id = p_organization_id and c.id = p_conversation_id
     and c.contact_id = p_contact_id
   for no key update;
  if not found then
    raise exception 'telegram_satisfaction_conversation_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_satisfaction_captures r
   where r.organization_id = p_organization_id and r.event_id = p_event_id;
  if found then
    if v_existing.message_id is distinct from p_message_id then
      raise exception 'telegram_satisfaction_replay_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', case when v_existing.outcome = 'captured' then 'already_captured' else 'not_captured' end,
      'reason', v_existing.reason,
      'satisfaction_id', v_existing.satisfaction_id,
      'note', v_existing.note,
      'reclosed', v_existing.reclosed,
      'demand_closed', v_existing.demand_closed
    );
  end if;

  select * into v_request
    from public.satisfacao_do_atendimento s
   where s.organization_id = p_organization_id
     and s.conversation_id = p_conversation_id
     and s.status = 'aguardando'
   for update;

  if not found then
    v_reason := 'no_request';
  elsif v_request.expira_em < v_received_at then
    update public.satisfacao_do_atendimento set status = 'sem_nota'
     where id = v_request.id and organization_id = p_organization_id and status = 'aguardando';
    v_reason := 'expired';
  else
    select exists (
      select 1 from public.messages m
       where m.organization_id = p_organization_id
         and m.conversation_id = p_conversation_id
         and m.direction = 'outbound'
         and m.sent_at > v_request.perguntado_em
         and coalesce(m.metadata ->> 'pesquisa_de_satisfacao', 'false') <> 'true'
    ) into v_other_outbound;
    if v_other_outbound then
      update public.satisfacao_do_atendimento set status = 'sem_nota'
       where id = v_request.id and organization_id = p_organization_id and status = 'aguardando';
      v_reason := 'conversation_continued';
    else
      update public.satisfacao_do_atendimento
         set status = 'respondida', nota = p_note, respondido_em = v_received_at,
             mensagem_da_resposta_id = p_message_id
       where id = v_request.id and organization_id = p_organization_id and status = 'aguardando'
       returning * into v_request;
      if not found then
        v_reason := 'another_reply';
      end if;
    end if;
  end if;

  if v_reason is not null then
    insert into public.telegram_satisfaction_captures (
      organization_id, event_id, message_id, outcome, reason
    ) values (p_organization_id, p_event_id, p_message_id, 'not_captured', v_reason);
    return jsonb_build_object('status', 'not_captured', 'reason', v_reason);
  end if;

  -- Re-close only when the score message is the sole inbound message in the
  -- current service revision. Both canonical transitions share this savepoint:
  -- a stale close leaves the captured score intact and the conversation open.
  select count(*) into v_episode_count
    from public.messages m
   where m.organization_id = p_organization_id and m.conversation_id = p_conversation_id
     and m.service_revision = v_conversation.service_revision;
  if v_conversation.status not in ('closed', 'resolved', 'archived')
     and v_episode_count = 1
     and v_message.service_revision = v_conversation.service_revision then
    begin
      perform public.fn_service_status(
        p_organization_id, p_conversation_id, 'closed', v_conversation.service_revision
      );
      if v_conversation.current_demanda_id is not null then
        select * into v_demand from public.demandas d
         where d.organization_id = p_organization_id and d.id = v_conversation.current_demanda_id
         for no key update;
        if found and v_demand.fechada_em is null then
          perform public.fn_demanda_encerrar(
            p_organization_id, v_demand.id, v_demand.revision, 'nao_procede', null
          );
          insert into public.api_audit_log (
            organization_id, action, resource_type, resource_id, request_id, metadata
          ) values (
            p_organization_id, 'demanda.encerrada', 'demanda', v_demand.id, p_event_id::text,
            jsonb_build_object('desfecho', 'nao_procede', 'motivo', 'nota_da_pesquisa_de_satisfacao',
              'contact_id', p_contact_id, 'actor_type', 'system', 'actor_id', 'pesquisa-de-satisfacao',
              'telegram_event_id', p_event_id)
          ) on conflict (
            organization_id, resource_id, (metadata ->> 'telegram_event_id')
          ) where action = 'demanda.encerrada' and resource_type = 'demanda'
            and metadata ? 'telegram_event_id' do nothing;
          v_demand_closed := true;
        end if;
      end if;
      v_reclosed := true;
    exception when sqlstate 'PT409' then
      v_reclosed := false;
      v_demand_closed := false;
    end;
  end if;

  insert into public.api_audit_log (
    organization_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    p_organization_id, 'satisfacao.nota_recebida', 'conversation', p_conversation_id, p_event_id::text,
    jsonb_build_object('pedido_id', v_request.id, 'message_id', p_message_id,
      'nota', p_note, 'reencerrada', v_reclosed, 'demanda_encerrada', v_demand_closed,
      'actor_type', 'system', 'actor_id', 'pesquisa-de-satisfacao', 'telegram_event_id', p_event_id)
  ) on conflict (
    organization_id, resource_id, (metadata ->> 'telegram_event_id')
  ) where action = 'satisfacao.nota_recebida' and resource_type = 'conversation'
    and metadata ? 'telegram_event_id' do nothing;

  insert into public.telegram_satisfaction_captures (
    organization_id, event_id, message_id, outcome, satisfaction_id, note, reclosed, demand_closed
  ) values (
    p_organization_id, p_event_id, p_message_id, 'captured', v_request.id, p_note,
    v_reclosed, v_demand_closed
  );

  return jsonb_build_object('status', 'captured', 'satisfaction_id', v_request.id,
    'note', p_note, 'reclosed', v_reclosed, 'demand_closed', v_demand_closed);
end;
$$;

revoke all on function public.fn_telegram_satisfaction_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, smallint)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_satisfaction_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, smallint)
  to service_role;
comment on function public.fn_telegram_satisfaction_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, smallint) is
  'Captures a Telegram satisfaction reply and attempts canonical conversation/demand re-close atomically under the active event claim.';

notify pgrst, 'reload schema';
commit;
