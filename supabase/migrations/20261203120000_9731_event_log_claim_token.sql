-- manifest: Adiciona fencing token ao claim de event_log. Linhas processing ativas recebem token antes do guard, que exige token durante processing e sua limpeza ao sair.

begin;

alter table public.event_log
  add column if not exists claim_token uuid;

update public.event_log
   set claim_token = gen_random_uuid()
 where status = 'processing'
   and claim_token is null;

do $event_log_claim_token_guard$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'event_log_processing_claim_token_check'
       and conrelid = 'public.event_log'::regclass
  ) then
    alter table public.event_log
      add constraint event_log_processing_claim_token_check
      check (
        (status = 'processing' and claim_token is not null)
        or (status <> 'processing' and claim_token is null)
      );
  end if;
end
$event_log_claim_token_guard$;

comment on column public.event_log.claim_token is
  'Fencing token for the current processing claim; cleared when the event leaves processing.';

commit;
