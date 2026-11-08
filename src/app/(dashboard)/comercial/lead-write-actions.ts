'use server'

import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { DEFAULT_TASK_OWNER_ID, DEFAULT_TASK_OWNER_NAME } from '@/lib/tasks/default-task-owner'
import { pickAllowed, requireActionContext } from '@/server/actions/safe-action'
import { getStages } from '@/lib/funnelStages.server'
import { wonSlug, marcosForSlug } from '@/lib/funnelStages'
import { markMilestones } from '@/lib/leadMilestones'
import { logStageEvent } from '@/lib/stageEvents'
import { saveLeadHistory, type LeadHistoryInput } from '@/lib/commission/actions'
import { resolveRate } from '@/lib/commission/calc'
import type { FxConfig } from '@/lib/commission/types'
import { cadenceOf, cadenceLabel, type BillingCadence } from '@/lib/commission/billing'
import { moveLead, type ActionNote, type MovableLead } from './leadActions'
import { eventBus, createDomainEvent } from '@/lib/events/runtime'
import {
  LAST_ACTION_LABEL, NEXT_ACTION_LABEL, deriveFollowupState, nextContactFromWhen, normalizeDueTime,
  isLastAction, isNextAction, isTemperature, suggestedStageFromSituation,
  type LastAction, type NextAction, type Temperature, type LeadResponse, type WhenChoice,
} from '@/lib/commercial/situation'
import { taskKindForNextAction, inferTaskKind, syncCalendarPadrao } from '@/lib/tasks/task-kind'
import { withDefaultLeadOwner } from '@/lib/commercial/default-lead-owner'
import type { Lead, LeadStatus } from './types'

// Escritas do Comercial roteadas pelo SERVIDOR (PERMISSIONS-003): UI → action → can()/requirePermission →
// helper/Supabase. Fecha a brecha read×edit das escritas que saíam direto do browser. A AUTORIDADE é o
// servidor: um member com 'read' é barrado AQUI, mesmo chamando a action pelo DevTools. RLS (team_scope)
// segue valendo por baixo; nenhuma regra de negócio muda — reusa moveLead/markMilestones/logStageEvent.
// team_id é carimbado com a equipe ativa do contexto (nunca vem da UI).

type Err = { ok: false; error: string }
type Res<T = object> = ({ ok: true } & T) | Err

const DENY_EDIT = 'Você não tem permissão para editar no Comercial.'
const DENY_CREATE = 'Você não tem permissão para criar no Comercial.'
const DENY_DELETE = 'Você não tem permissão para excluir no Comercial.'
const EXPIRED = 'Sessão expirada. Entre novamente.'

// Colunas de lead que a UI pode gravar (allowlist). Bloqueia patch arbitrário de team_id/id/contact_code/etc.
// vindo de uma chamada direta. status/stage_changed_at passam por moveLeadAction; score/last_contact_at pela
// interação — não entram aqui.
const LEAD_COLS = [
  'name', 'company', 'email', 'phone', 'value', 'operation', 'notes', 'nicho', 'origem', 'prioridade',
  'next_contact', 'received_at', 'fuso', 'city', 'state', 'area_code', 'assigned_to', 'assigned_name',
  'created_manually', 'incluir_no_relatorio',
] as const
// Para CRIAÇÃO também aceitamos score/status (a UI define a fase e o score inicial de entrada).
const LEAD_CREATE_COLS = [...LEAD_COLS, 'score', 'status'] as const

async function guard(action: 'create' | 'edit' | 'delete', deny: string) {
  const g = await requireActionContext({
    permission: { module: 'commercial', action },
    deniedMessage: deny,
    expiredMessage: EXPIRED,
  })

  return g.context ? { context: g.context, error: null } as const : { context: null, error: g.error.message } as const
}

// Cria um lead (funil manual ou "já é cliente"). A UI monta o payload; aqui filtramos, carimbamos team_id,
// registramos entrada no funil (opcional) + atividade. Devolve o lead criado para o estado otimista.
export async function createLeadAction(
  input: Record<string, unknown>,
  opts: { activity?: string; logStage: boolean },
): Promise<Res<{ lead: Lead }>> {
  const g = await guard('create', DENY_CREATE)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const payload = { ...withDefaultLeadOwner(pickAllowed(input, LEAD_CREATE_COLS)), ...(teamId ? { team_id: teamId } : {}) }

  const { data, error } = await supabase.from('leads').insert(payload).select().single()
  if (error || !data) return { ok: false, error: error?.message ?? 'Não foi possível criar o lead.' }

  if (opts.logStage) {
    await logStageEvent(supabase, {
      leadId: data.id, leadName: data.name,
      fromStage: null, toStage: data.status ?? 'novo',
      sellerId: data.assigned_to ?? null, sellerName: data.assigned_name ?? null,
    }, teamId)
  }
  // Atividade no feed é opcional (o funil registra; o agente não registrava — preserva o comportamento).
  if (opts.activity) {
    await supabase.from('activities').insert({
      type: 'lead', description: opts.activity, user_name: g.context.profile?.name ?? null,
      entity_id: data.id, ...(teamId ? { team_id: teamId } : {}),
    })
  }
  return { ok: true, lead: data as Lead }
}

// LEAD histórico (CLIENT-HISTORY-ADMIN-003, Parte 4): dado um lead, reconstrói a jornada (received_at, 1º
// contato, reunião, proposta, [venda]) nas DATAS reais reusando saveLeadHistory (mesmo helper do cliente).
// Usa a SESSÃO (RLS é a autoridade — sem service-role): as escritas são team-scoped e o created_at histórico
// é só valor de coluna. Reflete no funil/Radar/Hall/relatórios/timeline sem reconstrução manual.
export async function saveLeadHistoryAction(leadId: string, history: LeadHistoryInput): Promise<Res<{ stageEvents: number; createdMeeting: boolean }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createServiceClient()
  const { data: ownedLead } = await supabase.from('leads').select('id').eq('id', leadId).eq('team_id', g.context.activeTeamId).is('deleted_at', null).maybeSingle()
  if (!ownedLead) return { ok: false, error: 'Lead não encontrado nesta equipe.' }
  const stages = await getStages()
  const won = wonSlug(stages)
  const { data: fx } = await supabase.from('fx_config').select('cotacao_manual, cotacao_travada, cotacao_referencia').eq('id', 1).maybeSingle()
  const manual = fx?.cotacao_manual != null ? Number(fx.cotacao_manual) : null
  const fxc: FxConfig = { cotacaoManual: manual, cotacaoTravada: !!fx?.cotacao_travada }
  const rate = resolveRate(fxc, Number(fx?.cotacao_referencia) || manual || 5.4) || 5.4
  const r = await saveLeadHistory(supabase as Parameters<typeof saveLeadHistory>[0], leadId, history, won, rate, g.context.activeTeamId)
  if (!r.ok) return { ok: false, error: 'Lead não encontrado.' }
  return { ok: true, stageEvents: r.stageEvents, createdMeeting: r.createdMeeting }
}

// Atualiza campos editáveis de um lead (responsável, datas, valor, edição completa…). Um único ponto para
// todos os updates de lead do diário — filtrado pela allowlist.
export async function updateLeadAction(leadId: string, patch: Record<string, unknown>): Promise<Res> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const clean = pickAllowed(patch, LEAD_COLS)
  if (Object.keys(clean).length === 0) return { ok: true }
  // Defense-in-depth (SECURITY-ACTIONS-001): filtra por team_id no servidor — nunca muta lead de outra equipe.
  let q = supabase.from('leads').update(clean).eq('id', leadId)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

// Move um lead de fase — reusa moveLead (won-flow/comissão/histórico) sem duplicar nada.
export async function moveLeadAction(
  lead: MovableLead, newStatus: LeadStatus, planoId: string | null = null, customWeeklyUsd: number | null = null,
  veioPorIndicacao = false, cadence?: BillingCadence, planoRotulo: string | null = null,
): Promise<Res<{ notes: ActionNote[] }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  // PLANO AVULSO: valor vem da UI, então é validado AQUI (o servidor é a autoridade). A comissão nunca é
  // calculada no cliente — o won-flow deriva o % do catálogo sobre este valor.
  let avulso: number | null = null
  if (customWeeklyUsd != null) {
    const v = Number(customWeeklyUsd)
    if (!Number.isFinite(v) || v <= 0) return { ok: false, error: 'Informe um valor válido para o plano.' }
    if (v > 100_000) return { ok: false, error: 'Valor do plano fora do limite.' }
    avulso = Math.round(v * 100) / 100
  }
  const session = createClient()
  // Unificação da Lixeira (F4): mover para 'lixeira' = EXCLUIR (soft_delete_lead, owner-only). deleted_at é a
  // fonte OFICIAL de exclusão — não mais o status. Assim não há dois sistemas de "lixeira".
  if (newStatus === 'lixeira') {
    const { error } = await session.rpc('soft_delete_lead', { p_lead_id: lead.id })
    if (error) return { ok: false, error: /owner/i.test(error.message) ? 'Apenas o owner da equipe pode excluir.' : error.message }
    return { ok: true, notes: [{ message: 'Lead excluído (Lixeira).', type: 'success' }] }
  }
  // O fluxo de fechamento escreve nos ledgers financeiros com service-role somente depois da
  // autorização acima e de confirmar que o lead pertence à equipe ativa.
  const supabase = createServiceClient()
  const { data: ownedLead } = await supabase.from('leads')
    .select('id, name, status, email, phone, company, assigned_to, assigned_name, city, state, area_code')
    .eq('id', lead.id).eq('team_id', g.context.activeTeamId).is('deleted_at', null).maybeSingle()
  if (!ownedLead) return { ok: false, error: 'Lead não encontrado nesta equipe.' }
  const stages = await getStages()
  // ORIGEM: indicação (ORIGEM-INDICACAO-001). Marca de onde o cliente veio e NADA MAIS — não entra no
  // won-flow, não toca plano, comissão nem cobrança. Fica ANTES do move só para o lead já estar rotulado
  // quando os eventos do fechamento forem gravados; falhar aqui não pode impedir a venda, então é
  // best-effort. Para lead que veio do Magnetic o payload original segue em raw_payload.
  if (veioPorIndicacao) {
    const { error: origemErr } = await supabase.from('leads')
      .update({ origem: 'indicacao' })
      .eq('id', lead.id).eq('team_id', g.context.activeTeamId)
    if (origemErr) console.error('[moveLeadAction] origem indicacao:', origemErr.message)
  }
  // Cadência vem da UI → normalizada no SERVIDOR (cadenceOf recusa unidade inválida e volta para semanal).
  const cad = cadenceOf({ billing_every: cadence?.every ?? null, billing_unit: cadence?.unit ?? null })
  const res = await moveLead(supabase as Parameters<typeof moveLead>[0], ownedLead as MovableLead, newStatus, g.context.profile?.name ?? '—', stages, planoId, g.context.user.id, g.context.activeTeamId, avulso, cad)
  if (!res.ok) return { ok: false, error: res.error ?? 'Não foi possível mover o lead.' }
  // Registra QUAL plano foi vendido: com valor diferente do catálogo o cliente fica sem plano_id, e o nome se
  // perderia. Histórico apenas — best-effort, a venda já está gravada.
  const rotulo = planoRotulo?.trim().slice(0, 40)
  if (rotulo && ownedLead.status !== newStatus) {
    const { error: planoErr } = await supabase.from('activities').insert({
      type: 'lead',
      description: `Venda de ${ownedLead.name}: ${rotulo}${avulso != null ? ` · US$ ${avulso}` : ''} · ${cadenceLabel(cad)}`,
      user_name: g.context.profile?.name ?? null, user_id: g.context.user.id, entity_id: lead.id,
      team_id: g.context.activeTeamId,
    })
    if (planoErr) console.error('[moveLeadAction] plano vendido:', planoErr.message)
  }
  return { ok: true, notes: res.notes }
}

// "Fechou" no Registrar contato: mesma venda do funil (plano e confirmação já escolhidos no WonPlanModal) +
// o registro do contato na situação do lead. A venda vem primeiro: se ela falhar, nada é registrado como fechado.
export async function closeSaleFromSituationAction(input: {
  leadId: string
  sourceTaskId?: string | null
  planoId: string | null
  customValueUsd: number | null
  veioPorIndicacao: boolean
  cadence: BillingCadence
  planoRotulo: string
  note?: string | null
}): Promise<Res<{ notes: ActionNote[]; status: LeadStatus }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  // Sem plano e sem valor o won-flow cairia no plano padrão do catálogo — venda com valor que ninguém escolheu.
  if (!input.planoId && input.customValueUsd == null) return { ok: false, error: 'Escolha o plano e o valor da venda.' }
  const status = wonSlug(await getStages()) as LeadStatus
  const moved = await moveLeadAction({ id: input.leadId } as MovableLead, status, input.planoId, input.customValueUsd, input.veioPorIndicacao, input.cadence, input.planoRotulo)
  if (!moved.ok) return moved
  const note = input.note?.trim() || null
  const situation = await updateLeadSituationAction({
    leadId: input.leadId, sourceTaskId: input.sourceTaskId ?? null, lastAction: 'fechou', nextAction: 'nenhuma',
    response: 'sim', note, currentSituation: note,
  })
  const notes = situation.ok
    ? moved.notes
    : [...moved.notes, { message: `Venda registrada, mas o contato não foi salvo: ${situation.error}`, type: 'error' as const }]
  return { ok: true, notes, status }
}

// Excluir lead (SOFT DELETE global, F4) — OWNER-ONLY (o RPC soft_delete_lead valida via require_owner). Não
// apaga fisicamente: some de tudo (RLS) e é reversível na Lixeira. deleted_at é a fonte oficial (unifica a
// lixeira antiga). O guard('delete') barra member; o RPC garante owner-only de fato.
export async function deleteLeadAction(leadId: string): Promise<Res> {
  const g = await guard('delete', DENY_DELETE)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createClient()
  const { error } = await supabase.rpc('soft_delete_lead', { p_lead_id: leadId })
  if (error) return { ok: false, error: /owner/i.test(error.message) ? 'Apenas o owner da equipe pode excluir.' : error.message }
  return { ok: true }
}

// Registra uma interação (contato) + aplica o score/marco. Mesma regra do funil/diário, agora no servidor.
export async function addLeadInteractionAction(input: {
  leadId: string
  type: string
  note?: string | null
  currentScore: number
}): Promise<Res<{ newScore: number; interaction: Record<string, unknown> | null }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const delta = ({ atendeu: 80, mensagem: 20, nao_atendeu: -30 } as Record<string, number>)[input.type] ?? 0
  const nowIso = new Date().toISOString()

  const { data: interaction, error } = await supabase.from('lead_interactions').insert({
    lead_id: input.leadId, type: input.type, note: input.note ?? null, score_delta: delta,
    created_by: g.context.user.id, created_by_name: g.context.profile?.name ?? null,
    ...(teamId ? { team_id: teamId } : {}),
  }).select().single()
  if (error) return { ok: false, error: error.message }

  if (input.type === 'atendeu' || input.type === 'mensagem') await markMilestones(supabase, input.leadId, ['interagiu'], teamId)
  const newScore = Math.max(0, Math.min(1000, (input.currentScore ?? 0) + delta))
  let lq = supabase.from('leads').update({ score: newScore, last_contact_at: nowIso }).eq('id', input.leadId)
  if (teamId) lq = lq.eq('team_id', teamId)   // defense-in-depth (teamId já resolvido acima)
  await lq
  return { ok: true, newScore, interaction: (interaction as Record<string, unknown>) ?? null }
}

// Tarefa vinculada a um lead (tasks.linked_type='lead'). Criar/concluir = editar o Comercial.
export async function createLeadTaskAction(input: { leadId: string; leadName: string; title: string }): Promise<Res<{ task: Record<string, unknown> }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  const title = input.title.trim()
  if (!title) return { ok: false, error: 'Escreva um título para a tarefa.' }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const { data, error } = await supabase.from('tasks').insert({
    user_id: g.context.user.id, title, kind: inferTaskKind(title), done: false,
    linked_type: 'lead', linked_id: input.leadId, linked_name: input.leadName,
    responsavel_id: DEFAULT_TASK_OWNER_ID, responsavel_nome: DEFAULT_TASK_OWNER_NAME,
    ...(teamId ? { team_id: teamId } : {}),
  }).select('id, title, due_date, due_time, done, kind').single()
  if (error || !data) return { ok: false, error: error?.message ?? 'Não foi possível criar a tarefa.' }
  return { ok: true, task: data as Record<string, unknown> }
}

export async function setLeadTaskDoneAction(taskId: string, done: boolean): Promise<Res> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  const supabase = createClient()
  const teamId = g.context.activeTeamId
  let q = supabase.from('tasks')
    .update({ done, completed_at: done ? new Date().toISOString() : null })
    .eq('id', taskId)
  if (teamId) q = q.eq('team_id', teamId)
  const { error } = await q
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

// ── RADAR-COMERCIAL-001: atualiza a SITUAÇÃO do lead (fluxo rápido ao concluir tarefa ou edição no Radar) ──
// Autoridade no servidor (commercial.edit). Grava os campos de situação (migration 045) + registra histórico
// em lead_interactions (NÃO duplica timeline) + cria a próxima tarefa quando há próxima ação + publica eventos.
// current_situation vazio → usa o rótulo do resultado (honesto, não fake). next_action_at reusa next_contact.
export async function updateLeadSituationAction(input: {
  leadId: string
  sourceTaskId?: string | null
  /** Veio do botão "Incluir na agenda" do drawer. Ausente = decide pelo tipo da próxima ação. */
  syncCalendar?: boolean | null
  currentSituation?: string | null
  lastAction: LastAction
  nextAction: NextAction
  when?: WhenChoice | null
  explicitDate?: string | null
  explicitTime?: string | null
  temperature?: Temperature | null
  response?: LeadResponse | null
  note?: string | null
  /** O contato JÁ foi registrado (toque rápido no funil grava a interação). Sem observação, não duplica no histórico. */
  contactAlreadyLogged?: boolean | null
}): Promise<Res<{ nextTask: Record<string, unknown> | null }>> {
  const g = await guard('edit', DENY_EDIT)
  if (!g.context) return { ok: false, error: g.error }
  if (!isLastAction(input.lastAction)) return { ok: false, error: 'Resultado inválido.' }
  if (!isNextAction(input.nextAction)) return { ok: false, error: 'Próxima ação inválida.' }
  if (input.temperature != null && !isTemperature(input.temperature)) return { ok: false, error: 'Temperatura inválida.' }
  // Horário é opcional, mas se veio tem de ser HH:MM real — a coluna é `time` e o Google Agenda usa o valor cru.
  const nextTime = normalizeDueTime(input.explicitTime)
  if (input.explicitTime && !nextTime) return { ok: false, error: 'Horário inválido. Use HH:MM.' }

  const supabase = createClient()
  const teamId = g.context.activeTeamId
  const now = new Date()
  const when = input.when ?? null
  const followupState = deriveFollowupState(input.lastAction, input.nextAction, when)
  const situation = input.currentSituation?.trim() || LAST_ACTION_LABEL[input.lastAction]

  let ownedQuery = supabase.from('leads')
    .select('id, name, status, assigned_to, assigned_name')
    .eq('id', input.leadId)
  if (teamId) ownedQuery = ownedQuery.eq('team_id', teamId)
  const { data: currentLead } = await ownedQuery.maybeSingle()
  if (!currentLead) return { ok: false, error: 'Lead não encontrado nesta equipe.' }
  const suggestedStage = suggestedStageFromSituation(input.lastAction, currentLead.status, input.nextAction, input.temperature)

  // next_contact (= data da próxima ação): 'nenhuma' limpa; com "quando" define; senão não mexe.
  let nextContact: string | null | undefined = undefined
  if (input.nextAction === 'nenhuma') nextContact = null
  else if (when) nextContact = nextContactFromWhen(when, input.explicitDate ?? null, now)

  // 1) campos de situação do lead
  const patch: Record<string, unknown> = {
    current_situation: situation,
    last_action: input.lastAction,
    next_action: input.nextAction,
    followup_state: followupState,
    situation_updated_at: now.toISOString(),
    last_contact_at: now.toISOString(),
  }
  if (suggestedStage && suggestedStage !== currentLead.status) {
    patch.status = suggestedStage
    patch.stage_changed_at = now.toISOString()
    patch.updated_at = now.toISOString()
  }
  if (input.temperature != null) patch.temperature = input.temperature
  if (nextContact !== undefined) patch.next_contact = nextContact
  let lq = supabase.from('leads').update(patch).eq('id', input.leadId)
  if (teamId) lq = lq.eq('team_id', teamId)   // defense-in-depth (teamId já resolvido acima)
  const { data: lead, error } = await lq.select('id, name').single()
  if (error || !lead) return { ok: false, error: error?.message ?? 'Não foi possível atualizar a situação.' }

  // A resposta atualiza a fase do funil e, por consequência, Radar, métricas e histórico. Este fluxo só
  // sugere fases operacionais; fechamento financeiro continua no fluxo específico do funil.
  if (suggestedStage && suggestedStage !== currentLead.status) {
    await logStageEvent(supabase, {
      leadId: lead.id, leadName: lead.name, fromStage: currentLead.status, toStage: suggestedStage,
      sellerId: currentLead.assigned_to ?? null, sellerName: currentLead.assigned_name ?? null,
    }, teamId)
    const stages = await getStages()
    await markMilestones(supabase, lead.id, marcosForSlug(stages, suggestedStage), teamId)
    await supabase.from('activities').insert({
      type: 'lead', description: `${lead.name}: ${LAST_ACTION_LABEL[input.lastAction]}`,
      user_name: g.context.profile?.name ?? null, user_id: g.context.user.id, entity_id: lead.id,
      ...(teamId ? { team_id: teamId } : {}),
    })
  }

  // 2) histórico (reusa lead_interactions — sem duplicar timeline). Se o toque rápido já registrou o contato
  // e não há observação escrita, uma 2ª linha só repetiria o mesmo contato no Diário.
  // Cada registro vira UMA linha nova → o gatilho sync_lead_interaction_observation copia o texto para as
  // Observações do lead (e do cliente, que lê as do lead) — o histórico ACUMULA; current_situation é só "a atual".
  if (!(input.contactAlreadyLogged && !input.note?.trim())) {
    const { error: histError } = await supabase.from('lead_interactions').insert({
      // A fase/resultado já vive nos campos estruturados do lead. Só grava como observação quando a pessoa
      // realmente escreveu contexto; assim a aba permanente não é poluída por rótulos automáticos.
      lead_id: input.leadId, type: 'situacao', note: input.note?.trim() || null, score_delta: 0,
      created_by: g.context.user.id, created_by_name: g.context.profile?.name ?? null,
      ...(teamId ? { team_id: teamId } : {}),
    })
    // Não derruba o registro (a situação do lead já foi salva acima), mas NUNCA mais em silêncio: foi um CHECK de
    // tipos sem 'situacao' que fez as observações sumirem por meses (migration 20261026120000).
    if (histError) console.error('[updateLeadSituationAction] histórico/observação não gravado:', histError.message)
  }

  // 3) próxima tarefa. Quando a interação nasceu de uma tarefa, REUTILIZA a mesma linha em vez de
  // criar cópias a cada tentativa. Assim "não atendeu" registra trabalho realizado e só volta à fila
  // se o usuário escolher uma nova ação com data. 'aguardar'/'nenhuma' encerram a tentativa atual.
  let nextTask: Record<string, unknown> | null = null
  if (input.nextAction !== 'nenhuma' && input.nextAction !== 'aguardar') {
    // É a REUNIÃO em si (e não uma tarefa para agendá-la)? Vale tanto pela próxima ação escolhida quanto
    // pelo resultado 'Reunião marcada' — os dois significam "o compromisso está de pé".
    const isMeeting = input.nextAction === 'reuniao_marcada' || input.lastAction === 'agendamento_confirmado'
    const taskPatch = {
      title: isMeeting ? `Reunião: ${lead.name}` : `${NEXT_ACTION_LABEL[input.nextAction]}: ${lead.name}`,
      done: false,
      completed_at: null,
      linked_type: 'lead' as const,
      linked_id: input.leadId,
      linked_name: lead.name,
      // add_call gera o GOOGLE MEET no evento (é o que o TaskModal chama de "Adicionar chamada"). Estava
      // ligado para 'ligar' e desligado para reunião — invertido: tarefa de telefonema ganhava link de vídeo
      // e a reunião ficava sem. Agora o link nasce com a reunião, que é onde ele serve.
      add_call: isMeeting,
      // Agenda: o drawer manda a escolha do usuário; sem ela, vale o padrão do tipo da tarefa (reunião e
      // agendamento entram, o resto fica só na Mesa). Uma chamada antiga sem o campo continua funcionando.
      sync_calendar: input.syncCalendar ?? syncCalendarPadrao(isMeeting ? 'reuniao' : taskKindForNextAction(input.nextAction)),
      // Duração só faz sentido no compromisso; sem ela o evento sairia com a duração padrão de qualquer jeito,
      // mas explícita mantém a agenda coerente com o que a tela mostra. Padrão da reunião: 1 hora.
      ...(isMeeting ? { duration_min: 60 } : {}),
      kind: isMeeting ? 'reuniao' : taskKindForNextAction(input.nextAction),
      due_date: nextContact ?? null,
      // due_time SEMPRE explícito (P1-HORARIO-001). Quando esta action reaproveita a tarefa de origem
      // (sourceTaskId), o patch não tocava due_time: uma reunião das 14:30 reagendada para outro dia
      // continuava 14:30 na data nova, num horário que ninguém escolheu — e o evento do Google era
      // recriado nele. Agora o drawer mostra o horário atual pré-preenchido e o que estiver ali é o que
      // vale; vazio grava null e a tarefa fica sem hora (evento de dia inteiro), que é escolha legítima.
      due_time: nextTime,
    }
    let task: Record<string, unknown> | null = null
    if (input.sourceTaskId) {
      let tq = supabase.from('tasks').update(taskPatch)
        .eq('id', input.sourceTaskId)
        .eq('linked_type', 'lead')
        .eq('linked_id', input.leadId)
      if (teamId) tq = tq.eq('team_id', teamId)
      const { data, error: taskError } = await tq.select().single()
      if (taskError || !data) return { ok: false, error: taskError?.message ?? 'Não foi possível reagendar a tarefa atual.' }
      task = (data as Record<string, unknown>) ?? null
    } else {
      const { data, error: taskError } = await supabase.from('tasks').insert({
        ...taskPatch,
        user_id: g.context.user.id,
        responsavel_id: DEFAULT_TASK_OWNER_ID,
        responsavel_nome: DEFAULT_TASK_OWNER_NAME,
        ...(teamId ? { team_id: teamId } : {}),
      }).select().single()
      if (taskError || !data) return { ok: false, error: taskError?.message ?? 'Não foi possível criar a próxima tarefa.' }
      task = (data as Record<string, unknown>) ?? null
    }
    nextTask = (task as Record<string, unknown>) ?? null
  }

  // 4) Event Bus (best-effort — barramento em memória; contratos prontos)
  try {
    const ctx = { teamId: teamId ?? '', userId: g.context.user.id, requestId: null }
    await eventBus.publish(createDomainEvent('lead.situation.updated', 'lead', { leadId: input.leadId, followupState }, ctx, { source: 'Comercial', entity: { kind: 'lead', id: input.leadId } }))
    if (input.response) await eventBus.publish(createDomainEvent('lead.response.recorded', 'lead', { leadId: input.leadId, response: input.response }, ctx, { source: 'Comercial' }))
    if (nextTask) await eventBus.publish(createDomainEvent('lead.next_action.created', 'lead', { leadId: input.leadId, nextAction: input.nextAction }, ctx, { source: 'Comercial' }))
    if (nextContact && input.nextAction !== 'aguardar') await eventBus.publish(createDomainEvent('lead.followup.scheduled', 'lead', { leadId: input.leadId, when: nextContact }, ctx, { source: 'Comercial' }))
  } catch { /* barramento em memória — não bloqueia a ação */ }

  return { ok: true, nextTask }
}
