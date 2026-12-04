-- manifest: Resolve case-alert destination eligibility from the canonical Telegram channel session after migration 9727.

create or replace function public.fn_definir_aviso_de_caso_telegram(
  p_org uuid,
  p_group_setting_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_group public.telegram_team_group_settings;
begin
  if auth.uid() is null or p_org is null
     or not public.fn_role_at_least(p_org, 'admin')
     or not public.fn_support_write_allowed(p_org) then
    raise exception 'aviso_de_caso_forbidden' using errcode = '42501';
  end if;
  if not public.fn_session_mfa_proven() then
    raise exception 'aviso_de_caso_mfa_required' using errcode = '42501';
  end if;

  if p_group_setting_id is not null then
    -- connection_id was rekeyed to channel_sessions.id by migration 9727.
    -- Lock the session, group and capability together so pause/revoke cannot
    -- race this authorization decision while the canonical destination saves.
    select t.* into v_group
      from public.telegram_team_group_settings t
      join public.channel_sessions s
        on s.organization_id=t.organization_id and s.id=t.connection_id
       and s.provider='telegram' and s.status='WORKING' and s.archived_at is null
      join public.telegram_bot_surface_capabilities x
        on x.organization_id=t.organization_id and x.connection_id=s.id
       and x.surface='team_alerts' and x.capability='send_alerts'
     where t.organization_id=p_org and t.id=p_group_setting_id
       and t.case_alerts_enabled=true and t.membership_state='healthy'
       and t.membership_attested_at is not null
     for update of t,s,x;
    if not found then
      raise exception 'telegram_case_alert_group_ineligible' using errcode = '22023';
    end if;
  end if;

  insert into public.config_aviso_de_caso
    (organization_id,destino_tipo,telegram_group_setting_id,channel_session_id,
     telefone_destino,destino_jid,rotulo,ligado,resposta_whatsapp_habilitada,
     criado_por,atualizado_por)
  values
    (p_org,'telegram',p_group_setting_id,null,null,null,null,p_group_setting_id is not null,false,auth.uid(),auth.uid())
  on conflict (organization_id) do update set
    destino_tipo='telegram', telegram_group_setting_id=excluded.telegram_group_setting_id,
    channel_session_id=null, telefone_destino=null, destino_jid=null, rotulo=null,
    ligado=excluded.ligado, resposta_whatsapp_habilitada=false,
    atualizado_por=auth.uid(), updated_at=now();

  return jsonb_build_object('saved',true,'destino_tipo','telegram','group_setting_id',p_group_setting_id);
end;
$$;

revoke all on function public.fn_definir_aviso_de_caso_telegram(uuid,uuid) from public, anon;
grant execute on function public.fn_definir_aviso_de_caso_telegram(uuid,uuid) to authenticated;

comment on function public.fn_definir_aviso_de_caso_telegram(uuid,uuid) is
  'Configures the shared Telegram case-alert destination only when the canonical channel session, group attestation, and send_alerts capability are eligible.';

notify pgrst, 'reload schema';
