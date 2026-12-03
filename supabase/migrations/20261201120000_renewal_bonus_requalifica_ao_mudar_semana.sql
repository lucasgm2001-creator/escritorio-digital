-- ⚠️ SUBSTITUÍDA por 20261203120000_renewal_bonus_50_25_e_comissao_avulsa.sql — NÃO RODAR.
-- Aquela inclui tudo daqui já com a regra 50/25. Rodar esta DEPOIS dela voltaria o bônus fixo de US$50.
-- (O bônus do Antonio já foi confirmado em 01/12 pelo process_due_renewals.)
--
-- BÔNUS DE RENOVAÇÃO: requalificar NA HORA quando as 4 semanas voltam a estar pagas.
--
-- Caso real (01/12/2026): Antonio (vendedor Lucas, renovação em 31/10). Em 30/11 as semanas 17 e 18 foram
-- desmarcadas e o cliente desativado → revalidate_client_renewals revogou o bônus na mesma transação
-- (certo). Em 01/12 ele pagou: as duas semanas foram marcadas como pagas com data 01/12 e o cliente voltou
-- a ativo. As 4 semanas desde a renovação (06/11, 13/11, 20/11, 27/11) estavam pagas de novo, mas o bônus
-- não apareceu.
--
-- Causa: a regra era ASSIMÉTRICA. Revogar acontecia na hora, dentro do save_client_week; requalificar só
-- acontecia no laço de confirmação do process_due_renewals, que roda uma vez por dia no cron (09:00 UTC).
-- O cron de 01/12 já tinha rodado de manhã, antes da edição → a renovação ficou 'aguardando' e o bônus de
-- dezembro sumido da tela até o dia seguinte.
--
-- Correção:
--   1) confirm_client_renewals(cliente) = o mesmo laço de confirmação do process_due_renewals, só que para
--      UM cliente. Mesma regra: cliente ativo, 4 semanas pagas com vencimento >= renovação, dinheiro datado
--      no paid_on da última delas (o mês em que o bônus foi ganho — 20261002120000).
--   2) save_client_week passa a chamar confirm_client_renewals logo depois do revalidate_client_renewals,
--      na MESMA transação. Desmarcar revoga na hora; remarcar devolve na hora.
--   3) Roda uma vez para o Antonio, que é o único caso pendente hoje (as outras renovações 'aguardando' são
--      de clientes inativos ou ainda não têm 4 semanas pagas — o cron cuida delas como sempre).
--
-- Cotação: usa a linha de fx_config da EQUIPE do cliente, caindo na id=1 (mesma regra de lib/commission/fx).
-- O process_due_renewals continua lendo só id=1; com uma equipe as duas coincidem.
--
-- Idempotente: pode rodar de novo sem duplicar nada (só pega renovação 'aguardando' sem bonus_deal_id).
-- Uma renovação marcada como 'nao_renovou' (estorno manual) NÃO é tocada.

begin;

create or replace function public.confirm_client_renewals(p_client_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare r record; v_deal uuid; v_payment uuid; v_rate numeric; v_count integer := 0;
begin
  for r in
    select cr.id, cr.client_id, cr.seller_id, cr.renewal_date, cr.team_id, c.name client_name,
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
    values (r.seller_id, r.client_id, r.client_name || ' (renovação trimestral)', 50, 1, 50, null,
      'concluido', r.renewal_date, r.team_id, 'renewal')
    returning id into v_deal;

    insert into public.weekly_payments(deal_id, numero_semana, valor_usd, paid_on, cotacao_usd_brl, team_id)
    values (v_deal, 1, 50, r.earned_on, v_rate, r.team_id)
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
  'Confirma o bônus de renovação de UM cliente quando as 4 semanas a partir da renovação estão pagas. Chamado pelo save_client_week (na hora) — o cron (process_due_renewals) continua cobrindo todos.';

revoke execute on function public.confirm_client_renewals(uuid) from public;
revoke execute on function public.confirm_client_renewals(uuid) from authenticated;
grant execute on function public.confirm_client_renewals(uuid) to service_role;

-- save_client_week: depois de revalidar (revogar), tenta confirmar (devolver) na mesma transação.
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

-- Caso pendente de hoje: Antonio.
select public.confirm_client_renewals('07cda0e8-8abd-483b-b47d-b8daaf6ff6fb'::uuid) as bonus_confirmados_antonio;

commit;

-- Conferência (rodar depois): deve mostrar status 'confirmada' e paid_on = 2026-12-01.
-- select cr.status, cr.status_note, wp.valor_usd, wp.paid_on, wp.cotacao_usd_brl
--   from contract_renewals cr join weekly_payments wp on wp.id = cr.bonus_payment_id
--  where cr.client_id = '07cda0e8-8abd-483b-b47d-b8daaf6ff6fb';
