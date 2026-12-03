'use server'

import { createClient } from '@/lib/supabase/server'
import { requireActionContext, toActionError, type ActionError } from '@/server/actions/safe-action'
import { payWeek, registerMeeting, ensureClient, type PayWeekReason } from '@/lib/commission/actions'
import { markMilestones } from '@/lib/leadMilestones'

// Escritas de COMISSÃO/REMUNERAÇÃO (financeiro — PERMISSIONS-004). Ação SENSÍVEL → exige ADMIN do módulo
// Financeiro: can(finance,'approve') só é verdadeiro no nível 'admin' (o modelo de níveis não concede
// approve/export em edit/read). Owner/admin da equipe = admin em tudo → passam. Member (read/edit) = negado.
// REUSA os helpers financeiros (payWeek/registerMeeting/ensureClient) com o client de SERVIDOR — a regra de
// dinheiro e o cálculo NÃO mudam; só o caminho (browser → action gated). team_id carimbado no servidor.
type WriteError = ActionError
type Row = Record<string, unknown>

const DENY = 'Você não tem acesso de administrador ao Financeiro.'

async function guardFinanceAdmin() {
  return requireActionContext({
    permission: { module: 'finance', action: 'approve' },
    deniedMessage: DENY,
  })
}

// ── fx_config ──────────────────────────────────────────────────────────────────────────────────────
export async function updateFxConfigAction(patch: { cotacao_manual: number | null; cotacao_travada: boolean }): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const { error } = await supabase.from('fx_config')
    .update({ cotacao_manual: patch.cotacao_manual, cotacao_travada: patch.cotacao_travada, updated_at: new Date().toISOString() })
    .eq('id', 1)
  return { error: toActionError(error) }
}

// ── seller_salaries (novo período; nunca reescreve o passado) ────────────────────────────────────────
export async function addSalaryAction(input: { sellerId: string; valorUsd: number; effectiveFrom: string }): Promise<{ data: Row | null; error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { data: null, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const { data, error } = await supabase.from('seller_salaries')
    .insert({ seller_id: input.sellerId, valor_usd: input.valorUsd, effective_from: input.effectiveFrom, ...(teamId ? { team_id: teamId } : {}) })
    .select('seller_id, valor_usd, effective_from').single()
  return { data: (data as Row) ?? null, error: toActionError(error) }
}

// Renovação trimestral: configuração individual do vendedor. Os valores são fixos por regra de negócio e vivem
// no banco (process_due_renewals): 1ª renovação US$50, 2ª renovação US$25, e o bônus encerra para aquele
// cliente. Esta ação controla apenas se o vendedor está ou não elegível (renewal_bonus_value fica 50 só como
// registro legado da 1ª renovação).
export async function updateRenewalBonusAction(sellerId: string, enabled: boolean): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  if (!teamId) return { error: { message: 'Equipe ativa não encontrada.' } }
  const { data: seller } = await supabase.from('sellers').select('id, gera_comissao').eq('id', sellerId).eq('team_id', teamId).maybeSingle()
  if (!seller) return { error: { message: 'Vendedor não encontrado nesta equipe.' } }
  if (!seller.gera_comissao) return { error: { message: 'Este colaborador não participa de bonificações.' } }

  const today = new Date().toISOString().slice(0, 10)
  const { data: current, error: readError } = await supabase.from('collaborator_compensation_settings')
    .select('*').eq('seller_id', sellerId).eq('team_id', teamId)
    .lte('effective_from', today)
    .order('effective_from', { ascending: false }).limit(1).maybeSingle()
  if (readError) return { error: toActionError(readError) }
  const previous = { ...(current ?? {}) }
  delete previous.id
  delete previous.created_at
  const payload = {
    ...previous, seller_id: sellerId, team_id: teamId, effective_from: today,
    renewal_bonus_enabled: enabled, renewal_bonus_type: 'fixed', renewal_bonus_value: 50,
    updated_at: new Date().toISOString(),
  }
  // Se já houve uma alteração hoje, atualiza apenas a vigência de hoje. O histórico anterior nunca é reescrito.
  const result = current?.effective_from === today
    ? await supabase.from('collaborator_compensation_settings').update(payload).eq('id', current.id).eq('team_id', teamId)
    : await supabase.from('collaborator_compensation_settings').insert(payload)
  return { error: toActionError(result.error) }
}

// Perfil de upgrade: 20% da diferença mensal, dividido em quatro parcelas pagas junto das semanas do cliente.
export async function updateUpgradeCommissionAction(sellerId: string, enabled: boolean): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  if (!teamId) return { error: { message: 'Equipe ativa não encontrada.' } }
  const { data: seller } = await supabase.from('sellers').select('id, gera_comissao').eq('id', sellerId).eq('team_id', teamId).maybeSingle()
  if (!seller) return { error: { message: 'Vendedor não encontrado nesta equipe.' } }
  if (!seller.gera_comissao) return { error: { message: 'Este colaborador não participa de comissões.' } }

  const today = new Date().toISOString().slice(0, 10)
  const { data: current, error: readError } = await supabase.from('collaborator_compensation_settings')
    .select('*').eq('seller_id', sellerId).eq('team_id', teamId).lte('effective_from', today)
    .order('effective_from', { ascending: false }).limit(1).maybeSingle()
  if (readError) return { error: toActionError(readError) }
  const previous = { ...(current ?? {}) }
  delete previous.id
  delete previous.created_at
  const payload = {
    ...previous, seller_id: sellerId, team_id: teamId, effective_from: today,
    upgrade_commission_enabled: enabled, upgrade_commission_type: 'percentage',
    upgrade_commission_value: 20, upgrade_commission_base: 'plan_difference', updated_at: new Date().toISOString(),
  }
  const result = current?.effective_from === today
    ? await supabase.from('collaborator_compensation_settings').update(payload).eq('id', current.id).eq('team_id', teamId)
    : await supabase.from('collaborator_compensation_settings').insert(payload)
  return { error: toActionError(result.error) }
}

// ── Comissão AVULSA (lançamento manual: nome + valor + data) ─────────────────────────────────────────
// Mesmo desenho do bônus de renovação: 1 deal (kind='avulsa', sem cliente, já 'concluido') + 1 weekly_payment
// com a data em que conta. Assim entra sozinha no total do mês, na Minha Remuneração e nos PDFs, sem uma
// segunda fonte de comissão. Os dois inserts não são atômicos: se o pagamento falhar, o deal é apagado.
export async function createAdhocCommissionAction(input: {
  sellerId: string; name: string; valorUsd: number; paidOn: string; rate: number
}): Promise<{ deal: Row | null; week: Row | null; error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { deal: null, week: null, error: g.error }
  const name = input.name.trim()
  if (!name) return { deal: null, week: null, error: { message: 'Informe o nome da comissão.' } }
  if (!(input.valorUsd > 0)) return { deal: null, week: null, error: { message: 'Informe um valor maior que zero.' } }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) return { deal: null, week: null, error: { message: 'Data inválida.' } }
  if (!(input.rate > 0)) return { deal: null, week: null, error: { message: 'Cotação indisponível — tente de novo.' } }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  if (!teamId) return { deal: null, week: null, error: { message: 'Equipe ativa não encontrada.' } }
  const { data: seller } = await supabase.from('sellers').select('id').eq('id', input.sellerId).eq('team_id', teamId).maybeSingle()
  if (!seller) return { deal: null, week: null, error: { message: 'Vendedor não encontrado nesta equipe.' } }

  const valor = Math.round(input.valorUsd * 100) / 100
  const { data: deal, error: dealError } = await supabase.from('deals').insert({
    seller_id: input.sellerId, client_id: null, client_name: name,
    valor_total_usd: valor, teto_semanas: 1, valor_por_semana_usd: valor,
    status: 'concluido', data_fechamento: input.paidOn, kind: 'avulsa', team_id: teamId,
  }).select('id, seller_id, client_name, valor_total_usd, teto_semanas, valor_por_semana_usd, status, data_fechamento, kind').single()
  if (dealError || !deal) return { deal: null, week: null, error: toActionError(dealError) ?? { message: 'Não foi possível lançar a comissão.' } }

  const { data: week, error: weekError } = await supabase.from('weekly_payments').insert({
    deal_id: deal.id, numero_semana: 1, valor_usd: valor, paid_on: input.paidOn, cotacao_usd_brl: input.rate, team_id: teamId,
  }).select('id, deal_id, numero_semana, valor_usd, paid_on, cotacao_usd_brl').single()
  if (weekError || !week) {
    await supabase.from('deals').delete().eq('id', deal.id).eq('team_id', teamId)
    return { deal: null, week: null, error: toActionError(weekError) ?? { message: 'Não foi possível lançar a comissão.' } }
  }
  return { deal: deal as Row, week: week as Row, error: null }
}

// Remove uma comissão avulsa (o pagamento cai junto, por FK cascade). Só apaga deal kind='avulsa' —
// nunca uma venda, upgrade ou renovação por engano.
export async function deleteAdhocCommissionAction(dealId: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  if (!teamId) return { error: { message: 'Equipe ativa não encontrada.' } }
  const { data, error } = await supabase.from('deals').delete()
    .eq('id', dealId).eq('kind', 'avulsa').eq('team_id', teamId).select('id')
  if (error) return { error: toActionError(error) }
  if (!data?.length) return { error: { message: 'Comissão avulsa não encontrada nesta equipe.' } }
  return { error: null }
}

// ── deals ────────────────────────────────────────────────────────────────────────────────────────────
export async function createDealAction(input: {
  sellerId: string; client: string; sellerName: string | null; total: number; semanas: number; vps: number; dataFechamento: string
}): Promise<{ data: Row | null; clientId: string | null; error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { data: null, clientId: null, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const clientId = await ensureClient(supabase, input.client, { assignedName: input.sellerName }, teamId)   // reuso — nunca deal órfão
  if (!clientId) return { data: null, clientId: null, error: { message: 'Não foi possível vincular/criar o cliente.' } }
  const { data, error } = await supabase.from('deals').insert({
    seller_id: input.sellerId, client_id: clientId, client_name: input.client.trim(),
    valor_total_usd: input.total, teto_semanas: input.semanas, valor_por_semana_usd: input.vps,
    status: 'em_andamento', data_fechamento: input.dataFechamento, ...(teamId ? { team_id: teamId } : {}),
  }).select('id, seller_id, client_name, valor_total_usd, teto_semanas, valor_por_semana_usd, status, data_fechamento').single()
  return { data: (data as Row) ?? null, clientId, error: toActionError(error) }
}

export async function updateDealStatusAction(id: string, status: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  // Defense-in-depth (SECURITY-ACTIONS-001): filtra por team_id no servidor — NUNCA muta linha de outra equipe,
  // mesmo que a RLS seja alterada no futuro. Comportamento inalterado (a linha legítima é da equipe ativa).
  const teamId = g.context.activeTeamId
  let q = supabase.from('deals').update({ status }).eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}

export async function deleteDealAction(id: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('deals').delete().eq('id', id)   // semanas caem por FK cascade
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}

export async function updateDealAction(id: string, input: {
  client: string; sellerName: string | null; total: number; semanas: number; vps: number; dataFechamento: string
}): Promise<{ clientId: string | null; error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { clientId: null, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const clientId = await ensureClient(supabase, input.client, { assignedName: input.sellerName }, teamId)
  if (!clientId) return { clientId: null, error: { message: 'Não foi possível vincular/criar o cliente.' } }
  let q = supabase.from('deals').update({
    client_id: clientId, client_name: input.client.trim(),
    valor_total_usd: input.total, teto_semanas: input.semanas, valor_por_semana_usd: input.vps, data_fechamento: input.dataFechamento,
  }).eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)   // defense-in-depth (teamId já resolvido acima p/ ensureClient)
  const { error } = await q
  return { clientId, error: toActionError(error) }
}

// ── weekly_payments (semanas pagas) ───────────────────────────────────────────────────────────────────
export async function payWeekAction(
  deal: { id: string; valorPorSemanaUsd: number; tetoSemanas: number; status: string },
  paidNumbers: number[], numero: number, paidOn: string, rate: number,
): Promise<{ ok: boolean; reason?: PayWeekReason; message?: string; row?: Row }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { ok: false, reason: 'db', message: g.error?.message }
  const supabase = createClient()
  return payWeek(supabase, deal, paidNumbers, numero, paidOn, rate, g.context.activeTeamId)   // reuso — regra de dinheiro intacta
}

export async function deleteWeekAction(id: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('weekly_payments').delete().eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}

export async function updateWeekDateAction(id: string, paidOn: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('weekly_payments').update({ paid_on: paidOn }).eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}

// ── meetings (gestão financeira; a comissão automática de reunião vem por moveLead/commercial.edit) ────
export async function registerMeetingAction(input: {
  sellerId: string; metOn: string; valorUsd: number; clientId: string | null; clientName: string | null; note: string | null; leadId: string | null; rate: number
}): Promise<{ data: Row | null; error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { data: null, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const { data, error } = await registerMeeting(supabase, input.sellerId, {
    metOn: input.metOn, valorUsd: input.valorUsd, clientId: input.clientId, clientName: input.clientName, note: input.note, leadId: input.leadId,
  }, input.rate, teamId)
  if (error) return { data: null, error: toActionError(error) }
  if (input.leadId) await markMilestones(supabase, input.leadId, ['reuniao'], teamId)   // marco do relatório (idempotente)
  return { data: (data as Row) ?? null, error: null }
}

export async function deleteMeetingAction(id: string): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('meetings').delete().eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}

export async function updateMeetingAction(id: string, patch: { metOn: string; valorUsd: number; clientId: string | null; clientName: string | null }): Promise<{ error: WriteError }> {
  const g = await guardFinanceAdmin()
  if (!g.context) return { error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('meetings')
    .update({ met_on: patch.metOn, valor_usd: patch.valorUsd, client_id: patch.clientId, client_name: patch.clientName }).eq('id', id)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  return { error: toActionError(error) }
}
