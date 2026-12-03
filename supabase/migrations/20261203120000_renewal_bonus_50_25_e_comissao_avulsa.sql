-- 1) BÔNUS DE RENOVAÇÃO: 1ª renovação US$50, 2ª renovação US$25, e ENCERRA.
-- 2) COMISSÃO AVULSA: deals.kind passa a aceitar 'avulsa' (lançamento manual: nome + valor + data).
--
-- Regra do Lucas (03/12/2026): o bônus não é infinito. Por cliente, a 1ª renovação (3 meses depois da
-- primeira semana paga) vale US$50, a 2ª (6 meses) vale US$25, e daí em diante o cliente não gera mais
-- bônus. Antes o process_due_renewals gerava até 80 renovações, todas de US$50.
--
-- Este arquivo INCLUI o conteúdo de 20261201120000 (confirm_client_renewals + gancho no save_client_week),
-- já com o valor certo. Pode rodar com ou sem aquele ter sido aplicado — tudo aqui é idempotente.
--
-- Dados hoje: só existe UMA 2ª renovação (Idan, 29/11, 'aguardando', US$50) → vira US$25. Nenhuma 3ª.
-- As duas renovações já confirmadas são 1ª (US$50) e ficam como estão.

begin;

-- ── Comissão avulsa ──────────────────────────────────────────────────────────────────────────────
alter table public.deals drop constraint if exists deals_kind_check;
alter table public.deals add constraint deals_kind_check check (kind in ('sale', 'upgrade', 'renewal', 'avulsa'));

-- ── Valor por número da renovação (fonte única) ──────────────────────────────────────────────────
create or replace function public.renewal_bonus_for(p_renewal_number integer)
returns numeric
language sql
immutable
as $$
  select case p_renewal_number when 1 then 50::numeric when 2 then 25::numeric else 0::numeric end
$$;

comment on function public.renewal_bonus_for(integer) is
  'Bônus de renovação por número: 1ª = US$50, 2ª = US$25, depois 0 (encerra).';

-- 2ª renovação ainda não paga com o valor antigo → US$25.
update public.contract_renewals
   set bonus_usd = public.renewal_bonus_for(renewal_number)
 where status = 'aguardando'
   and bonus_deal_id is null
   and renewal_number = 2
   and bonus_usd <> public.renewal_bonus_for(renewal_number);

-- ── Confirmação por cliente (usada na hora pelo save_client_week e pelo cron) ────────────────────
create or replace function public.confirm_client_renewals(p_client_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare r record; v_deal uuid; v_payment uuid; v_rate numeric; v_count integer := 0;
begin
  for r in
    select cr.id, cr.client_id, cr.seller_id, cr.renewal_date, cr.team_id, cr.bonus_usd, c.name client_name,
           q.earned_on
    from public.contract_renewals cr
    join public.clients c on c.id = cr.client_id
    -- As 4 primeiras semanas pagas a partir da renovação; earned_on = o dia em que a última delas entrou.
    join lateral (
      select max(coalesce(p.paid_on, p.due_on)) as earned_on, count(*) as n
        from (select cp2.paid_on, cp2.due_on
                from public.client_payments cp2
               where cp2.client_id = cr.client_id
                 and cp2.status = 'paga'
                 and coalesce(cp2.due_on, cp2.paid_on) >= cr.renewal_date
               order by coalesce(cp2.due_on, cp2.paid_on), cp2.paid_on
               limit 4) p
    ) q on q.n >= 4 and q.earned_on is not null
    where cr.client_id = p_client_id
      and cr.status = 'aguardando'
      and cr.bonus_deal_id is null
      and cr.renewal_number <= 2          -- 3ª em diante não paga bônus
      and coalesce(cr.bonus_usd, 0) > 0
      and c.status = 'ativo'
      and c.deleted_at is null
    order by cr.renewal_date
  loop
    select case when f.cotacao_travada and f.cotacao_manual is not null then f.cotacao_manual
                else coalesce(f.cotacao_referencia, f.cotacao_manual) end
      into v_rate
      from public.fx_config f
     where f.team_id = r.team_id or f.id = 1
     order by (f.team_id = r.team_id) desc nulls last
     limit 1;
    v_rate := coalesce(v_rate, 1);

    insert into public.deals(seller_id, client_id, client_name, valor_total_usd, teto_semanas,
      valor_por_semana_usd, comissao_percentual, status, data_fechamento, team_id, kind)
    values (r.seller_id, r.client_id, r.client_name || ' (renovação trimestral)', r.bonus_usd, 1, r.bonus_usd, null,
      'concluido', r.renewal_date, r.team_id, 'renewal')
    returning id into v_deal;

    insert into public.weekly_payments(deal_id, numero_semana, valor_usd, paid_on, cotacao_usd_brl, team_id)
    values (v_deal, 1, r.bonus_usd, r.earned_on, v_rate, r.team_id)
    returning id into v_payment;

    update public.contract_renewals
       set bonus_deal_id = v_deal, bonus_payment_id = v_payment,
           status = 'confirmada',
           status_note = 'Bônus confirmado: 4 semanas pagas a partir da renovação.',
           status_changed_at = now(),
           status_changed_by = auth.uid()
     where id = r.id;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

comment on function public.confirm_client_renewals(uuid) is
  'Confirma o bônus de renovação de UM cliente (valor = contract_renewals.bonus_usd) quando as 4 semanas a partir da renovação estão pagas.';

revoke execute on function public.confirm_client_renewals(uuid) from public;
revoke execute on function public.confirm_client_renewals(uuid) from authenticated;
grant execute on function public.confirm_client_renewals(uuid) to service_role;

-- ── Cron: gera no máximo 2 renovações por cliente e confirma via confirm_client_renewals ────────
CREATE OR REPLACE FUNCTION public.process_due_renewals(p_as_of date DEFAULT CURRENT_DATE)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare r record; v_count integer := 0;
begin
  for r in
    with first_paid as (
      select c.id client_id, c.name client_name, c.team_id, cp.paid_on anchor_date, c.end_date
      from public.clients c
      join public.client_payments cp on cp.client_id = c.id and cp.numero_semana = 1
       and cp.status = 'paga' and cp.paid_on is not null
      where c.status = 'ativo' and c.deleted_at is null
    ), due as (
      -- Só a 1ª e a 2ª renovação geram bônus (US$50 e US$25). Depois disso, encerra.
      select f.*, gs renewal_number, (f.anchor_date + (gs * interval '3 months'))::date renewal_date
      from first_paid f cross join generate_series(1, 2) gs
      where (f.anchor_date + (gs * interval '3 months'))::date <= p_as_of
    )
    select d.*, s.id seller_id from due d
    join lateral (select 1) g on (d.end_date is null or d.end_date > d.renewal_date)
    join lateral (select h.assigned_to, h.assigned_name from public.client_assignment_history h
      where h.client_id = d.client_id and h.effective_from < (d.renewal_date + 1)::timestamp
      order by h.effective_from desc limit 1) a on true
    join lateral (select s0.id from public.sellers s0
      where s0.team_id = d.team_id and s0.status = 'ativo' and coalesce(s0.gera_comissao, true)
        and ((a.assigned_to is not null and s0.user_id = a.assigned_to)
          or (a.assigned_name is not null and lower(trim(s0.name)) = lower(trim(a.assigned_name))))
      order by case when a.assigned_to is not null and s0.user_id = a.assigned_to then 0 else 1 end,
               s0.created_at limit 1) s on true
    join lateral (select cfg.renewal_bonus_enabled from public.collaborator_compensation_settings cfg
      where cfg.seller_id = s.id and cfg.team_id = d.team_id and cfg.effective_from <= d.renewal_date
      order by cfg.effective_from desc limit 1) cfg on cfg.renewal_bonus_enabled = true
    where not exists (select 1 from public.contract_renewals cr
                      where cr.client_id = d.client_id and cr.renewal_number = d.renewal_number)
    order by d.renewal_date, d.client_id
  loop
    insert into public.contract_renewals(client_id, seller_id, renewal_number, anchor_date, renewal_date, bonus_usd, team_id, status)
    values (r.client_id, r.seller_id, r.renewal_number, r.anchor_date, r.renewal_date,
            public.renewal_bonus_for(r.renewal_number), r.team_id, 'aguardando')
    on conflict (client_id, renewal_number) do nothing;
  end loop;

  -- Confirmação: mesma função que o save_client_week chama na hora (uma regra só).
  for r in
    select distinct cr.client_id
      from public.contract_renewals cr
     where cr.status = 'aguardando' and cr.bonus_deal_id is null
  loop
    v_count := v_count + public.confirm_client_renewals(r.client_id);
  end loop;

  return v_count;
end;
$function$;

revoke execute on function public.process_due_renewals(date) from public;
revoke execute on function public.process_due_renewals(date) from authenticated;
grant execute on function public.process_due_renewals(date) to service_role;

-- ── save_client_week: depois de revalidar (revogar), confirma (devolver) na mesma transação ─────
do $$
declare def text; antes text;
begin
  select pg_get_functiondef(p.oid) into def from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'save_client_week';
  if def is null then raise exception 'save_client_week não existe'; end if;
  if position('confirm_client_renewals' in def) > 0 then return; end if;
  antes := def;
  def := replace(def,
    '  perform public.revalidate_client_renewals(p_client_id);',
    '  perform public.revalidate_client_renewals(p_client_id);' || chr(10) ||
    '  -- E o caminho inverso: se as 4 semanas voltaram a estar pagas, o bônus volta na hora (antes só no cron).' || chr(10) ||
    '  perform public.confirm_client_renewals(p_client_id);');
  if def = antes then raise exception 'padrão revalidate_client_renewals não encontrado em save_client_week'; end if;
  execute def;
end $$;

commit;

-- Conferência (rodar depois):
-- select renewal_number, status, bonus_usd, count(*) from contract_renewals group by 1,2,3 order by 1,2;
--   → nenhuma linha com renewal_number >= 3; a 2ª renovação 'aguardando' com bonus_usd = 25.
-- select pg_get_constraintdef(oid) from pg_constraint where conname = 'deals_kind_check';
--   → deve listar 'avulsa'.
