-- manifest: Fences Telegram page-origin attribution, click transfer, and inferred-origin rollback under the active event claim.

create table if not exists public.telegram_origin_receipts (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_id uuid not null references public.event_log(id) on delete cascade,
  archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  outcome text not null check (outcome in ('applied', 'not_applicable', 'already_attributed', 'not_first_inbound', 'ref_unmatched', 'personal_contact')),
  source_kind text check (source_kind in ('marker', 'ref', 'click_time')),
  click_ref_id uuid,
  reverted_contact_id uuid,
  utm jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id)
);

alter table public.telegram_origin_receipts enable row level security;
revoke all on public.telegram_origin_receipts from public, anon, authenticated, service_role;

comment on table public.telegram_origin_receipts is
  'Durable, minimal Telegram event receipt for claim-fenced page-origin attribution and replay.';

create or replace function public.fn_telegram_origin_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_message_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_body jsonb;
  v_text text;
  v_external_id text;
  v_bot_id text;
  v_session_phone text;
  v_first_inbound_message uuid;
  v_contact_created_at timestamptz;
  v_contact_is_personal boolean;
  v_contact_source text;
  v_contact_metadata jsonb;
  v_click_id uuid;
  v_click_contact_id uuid;
  v_click_utm jsonb;
  v_click_created_at timestamptz;
  v_page_match text[];
  v_page_utm jsonb := '{}'::jsonb;
  v_ref_match text[];
  v_ref text;
  v_candidate record;
  v_candidate_count integer := 0;
  v_utm jsonb := '{}'::jsonb;
  v_trim_chars text := E' \t\n\r\f' || chr(11) || chr(160) || chr(5760)
    || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196)
    || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201)
    || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287)
    || chr(12288) || chr(65279);
  v_key text;
  v_value text;
  v_decoded jsonb;
  v_origin jsonb;
  v_fbc text;
  v_source_before text;
  v_reverted_contact uuid;
  v_result jsonb;
  v_existing public.telegram_origin_receipts;
  v_outcome text := 'not_applicable';
  v_source_kind text;
  v_now timestamptz := clock_timestamp();
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_payload
    from public.event_log e
   where e.id = p_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = p_archive_id;
  if not found
     or v_payload ->> 'provider' is distinct from 'telegram'
     or v_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_origin_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_origin_archive_not_processed' using errcode = '40001';
  end if;
  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb then
    raise exception 'telegram_origin_archive_message_invalid' using errcode = '23503';
  end if;

  select s.phone_number, s.telegram_bot_id into v_session_phone, v_bot_id
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found then
    raise exception 'telegram_origin_session_mismatch' using errcode = '23503';
  end if;

  select m.external_id, m.body into v_external_id, v_text
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id
     and s.organization_id = m.organization_id
     and s.provider = 'telegram'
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
   for share of m, c;
  if not found then
    raise exception 'telegram_origin_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_origin_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id;
  if found then
    if v_existing.archive_id <> p_archive_id
       or v_existing.channel_session_id <> p_channel_session_id
       or v_existing.message_id <> p_message_id
       or v_existing.contact_id <> p_contact_id then
      raise exception 'telegram_origin_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', v_existing.outcome,
      'source_kind', v_existing.source_kind,
      'click_ref_id', v_existing.click_ref_id,
      'reverted_contact_id', v_existing.reverted_contact_id,
      'utm', v_existing.utm,
      'replayed', true
    );
  end if;

  -- Lock the contact before deciding whether this is the first inbound. This
  -- makes the personal-contact check terminal for every inbound message and
  -- serializes it with the lead-entry RPC, closing the race after the handler's
  -- earlier read even when the conversation already has history.
  select c.is_personal, c.created_at, c.source, c.source_metadata
    into v_contact_is_personal, v_contact_created_at, v_contact_source, v_contact_metadata
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
   for update;
  if not found then
    raise exception 'telegram_origin_contact_mismatch' using errcode = '23503';
  end if;

  -- Personal contacts must not receive attribution metadata. Persist a terminal
  -- receipt for every inbound so claim replay cannot retry the rejected effect.
  if v_contact_is_personal is true then
    insert into public.telegram_origin_receipts (
      organization_id, event_id, archive_id, channel_session_id, message_id, contact_id,
      outcome, source_kind, click_ref_id, reverted_contact_id, utm
    ) values (
      p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id, p_contact_id,
      'personal_contact', null, null, null, '{}'::jsonb
    );

    return jsonb_build_object(
      'status', 'personal_contact',
      'source_kind', null,
      'click_ref_id', null,
      'reverted_contact_id', null,
      'utm', '{}'::jsonb,
      'replayed', false
    );
  end if;

  -- Pick exactly one first inbound row. The id tie-break prevents equal
  -- sent_at/created_at values from letting two messages both claim first touch.
  select m.id into v_first_inbound_message
    from public.messages m
   where m.organization_id = p_organization_id
     and m.contact_id = p_contact_id
     and m.direction = 'inbound'
   order by m.sent_at, m.created_at, m.id
   limit 1;
  if v_first_inbound_message is distinct from p_message_id then
    v_outcome := 'not_first_inbound';
  else
    v_page_match := regexp_match(v_text, E'\\[dk1:([A-Za-z0-9_-]+)\\]');
    if v_page_match is not null and length(v_page_match[1]) > 3400 then
      v_page_match := null;
    end if;
    if v_page_match is not null then
      begin
        v_decoded := convert_from(
          decode(
            translate(v_page_match[1], '-_', '+/')
              || repeat('=', (4 - length(v_page_match[1]) % 4) % 4),
            'base64'
          ),
          'UTF8'
        )::jsonb;
        if jsonb_typeof(v_decoded) = 'object' then
          for v_key, v_value in
            select key, value #>> '{}'
              from jsonb_each(v_decoded)
             where jsonb_typeof(value) = 'string'
          loop
            v_key := lower(btrim(v_key, v_trim_chars));
            v_value := btrim(v_value, v_trim_chars);
            if v_key in ('utm_source','utm_medium','utm_campaign','utm_term','utm_content',
                         'utm_adset','utm_ad','utm_placement','gclid') then
              v_value := left(v_value, 200);
            elsif v_key = 'fbclid' then
              if length(v_value) > 512 or v_value !~ '^[A-Za-z0-9._~-]+$' then
                v_value := '';
              end if;
            else
              v_value := '';
            end if;
            if v_value <> '' then
              v_page_utm := v_page_utm || jsonb_build_object(v_key, v_value);
            end if;
          end loop;
        end if;
      exception when others then
        v_page_utm := '{}'::jsonb;
      end;
    end if;

    if v_page_utm <> '{}'::jsonb then
      v_utm := v_page_utm;
      v_source_kind := 'marker';
    else
      v_ref_match := regexp_match(v_text, E'\\[ref:([2-9A-HJ-NP-Z]{6})\\]');
      v_ref := v_ref_match[1];
      if v_ref is not null then
        select r.id, r.contact_id, r.utm, r.created_at
          into v_click_id, v_click_contact_id, v_click_utm, v_click_created_at
          from public.meta_ads_click_refs r
         where r.organization_id = p_organization_id
           and r.token = v_ref
           and r.matched_at is null
         for update;
        if not found then
          v_outcome := 'ref_unmatched';
        else
          v_utm := coalesce(v_click_utm, '{}'::jsonb);
          if v_utm = '{}'::jsonb then
            v_outcome := 'ref_unmatched';
          else
            update public.meta_ads_click_refs
               set contact_id = p_contact_id,
                   matched_at = v_now
             where id = v_click_id
               and organization_id = p_organization_id
               and matched_at is null;
            if not found then
              raise exception 'telegram_origin_click_ref_claim_lost' using errcode = '40001';
            end if;
            v_source_kind := 'ref';
            v_outcome := 'applied';
            if v_click_contact_id is not null and v_click_contact_id <> p_contact_id then
              v_reverted_contact := v_click_contact_id;
            end if;
          end if;
        end if;
      else
        -- A page-origin inference is opt-in and only for a contact created after
        -- the click. The newest 20 eligible clicks define the UTM intersection.
        if coalesce((
          select (o.settings #> '{conversions,site_origin_by_click_time}') = 'true'::jsonb
            from public.organizations o where o.id = p_organization_id
        ), false)
        and v_contact_created_at is not null
        and v_contact_metadata ->> 'ad_platform' is null then
          for v_candidate in
            select r.id, r.utm, r.created_at, l.whatsapp_e164
              from public.meta_ads_click_refs r
              join public.ad_tracking_links l
                on l.id = r.tracking_link_id
               and l.organization_id = r.organization_id
             where r.organization_id = p_organization_id
               and r.tracking_link_id is not null
               and r.matched_at is null
               and r.contact_id is null
               and r.created_at >= v_now - interval '10 minutes'
             order by r.created_at desc
             limit 20
          loop
            if v_candidate.created_at <= v_contact_created_at
               and (nullif(regexp_replace(coalesce(v_session_phone, ''), '[^0-9]', '', 'g'), '') is null
                    or regexp_replace(coalesce(v_candidate.whatsapp_e164, ''), '[^0-9]', '', 'g')
                       = regexp_replace(v_session_phone, '[^0-9]', '', 'g')) then
              v_candidate_count := v_candidate_count + 1;
              if v_candidate_count = 1 then
                v_click_id := v_candidate.id;
                v_click_created_at := v_candidate.created_at;
                v_utm := coalesce(v_candidate.utm, '{}'::jsonb);
              else
                select coalesce(jsonb_object_agg(current.key, current.value), '{}'::jsonb)
                  into v_utm
                  from jsonb_each(v_utm) current
                 where v_candidate.utm -> current.key = current.value;
              end if;
            end if;
          end loop;

          if v_candidate_count > 0 then
            update public.meta_ads_click_refs
               set contact_id = p_contact_id
             where id = v_click_id
               and organization_id = p_organization_id
               and matched_at is null
               and contact_id is null;
            if found then
              v_source_kind := 'click_time';
              v_outcome := 'applied';
              v_source_before := v_contact_source;
              v_origin := jsonb_build_object(
                'ad_platform', 'site',
                'ad_source_id', null,
                'origem', 'site',
                'origem_capturada_em', v_now,
                'origem_inferida_por', 'horario',
                'origem_inferida_source_anterior', v_source_before
              ) || v_utm;
              perform public.fn_estampar_atribuicao_de_anuncio(
                p_organization_id, p_contact_id, 'site', v_origin
              );
            end if;
          end if;
        end if;
      end if;
    end if;

    if v_source_kind in ('marker','ref') and v_utm <> '{}'::jsonb then
      v_origin := jsonb_build_object(
        'ad_platform', 'site',
        'ad_source_id', null,
        'origem', 'site',
        'origem_capturada_em', v_now
      ) || v_utm;
      if v_utm ? 'fbclid' and length(v_utm ->> 'fbclid') <> 200 then
        v_fbc := 'fb.1.' || floor(extract(epoch from coalesce(v_click_created_at, v_now)) * 1000)::bigint::text
          || '.' || (v_utm ->> 'fbclid');
        v_origin := v_origin || jsonb_build_object('fbc', v_fbc);
      end if;
      if v_source_kind = 'marker' then
        v_origin := v_origin - 'fbc';
        if v_utm ? 'fbclid' and length(v_utm ->> 'fbclid') <> 200 then
          v_origin := v_origin || jsonb_build_object(
            'fbc', 'fb.1.' || floor(extract(epoch from v_now) * 1000)::bigint::text || '.' || (v_utm ->> 'fbclid')
          );
        end if;
      end if;
      perform public.fn_estampar_atribuicao_de_anuncio(
        p_organization_id, p_contact_id, 'site', v_origin
      );
      v_outcome := 'applied';
    end if;

    if v_reverted_contact is not null then
      select case
          when jsonb_typeof(c.source_metadata -> 'origem_inferida_source_anterior') = 'string'
            then c.source_metadata ->> 'origem_inferida_source_anterior'
          else null
        end
        into v_source_before
        from public.contacts c
       where c.id = v_reverted_contact
         and c.organization_id = p_organization_id
         and c.source_metadata ->> 'origem_inferida_por' = 'horario'
       for update;
      if found then
        v_source_before := coalesce(v_source_before, 'whatsapp');
        update public.contacts c
           set source = v_source_before,
               source_metadata = (
                 select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
                   from jsonb_each(coalesce(c.source_metadata, '{}'::jsonb)) e
                  where e.key not in ('ad_platform','ad_source_id','origem','origem_capturada_em',
                                      'origem_inferida_por','origem_inferida_source_anterior')
                    and e.key not like 'utm_%'
               )
         where c.id = v_reverted_contact
           and c.organization_id = p_organization_id
           and c.source_metadata ->> 'origem_inferida_por' = 'horario';

        update public.crm_leads l
           set source = v_source_before,
               source_metadata = (
                 select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
                   from jsonb_each(coalesce(l.source_metadata, '{}'::jsonb)) e
                  where e.key not in ('ad_platform','ad_source_id','origem','origem_capturada_em',
                                      'origem_inferida_por','origem_inferida_source_anterior')
                    and e.key not like 'utm_%'
               ),
               tags = array_remove(coalesce(l.tags, '{}'::text[]), 'Site')
         where l.organization_id = p_organization_id
           and l.contact_id = v_reverted_contact
           and l.source_metadata ->> 'origem_inferida_por' = 'horario';
      else
        v_reverted_contact := null;
      end if;
    end if;

    if v_outcome = 'not_applicable' and v_contact_metadata ->> 'ad_platform' is not null then
      v_outcome := 'already_attributed';
    end if;
  end if;

  -- A later inbound message must not produce any receipt or origin side effect.
  if v_outcome = 'not_first_inbound' then
    return jsonb_build_object(
      'status', v_outcome,
      'source_kind', null,
      'click_ref_id', null,
      'reverted_contact_id', null,
      'utm', '{}'::jsonb,
      'replayed', false
    );
  end if;

  insert into public.telegram_origin_receipts (
    organization_id, event_id, archive_id, channel_session_id, message_id, contact_id,
    outcome, source_kind, click_ref_id, reverted_contact_id, utm
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id, p_contact_id,
    v_outcome, v_source_kind, v_click_id, v_reverted_contact, coalesce(v_utm, '{}'::jsonb)
  );

  return jsonb_build_object(
    'status', v_outcome,
    'source_kind', v_source_kind,
    'click_ref_id', v_click_id,
    'reverted_contact_id', v_reverted_contact,
    'utm', coalesce(v_utm, '{}'::jsonb),
    'replayed', false
  );
end;
$$;

revoke all on function public.fn_telegram_origin_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_origin_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  to service_role;

comment on function public.fn_telegram_origin_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid) is
  'Fences Telegram page-origin marker/ref/time attribution, click transfer and inferred-origin rollback under the active event claim, with an event-scoped replay receipt.';

notify pgrst, 'reload schema';
