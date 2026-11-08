'use client'

import { useState } from 'react'
import {
  BadgeCheck,
  Ban,
  CalendarCheck,
  Check,
  CircleDot,
  Clock,
  Eye,
  EyeOff,
  Flame,
  HelpCircle,
  MailCheck,
  MessageCircle,
  MessageSquareOff,
  PhoneCall,
  PhoneMissed,
  PhoneOff,
  Send,
  Trophy,
  Video,
  FileText,
  RefreshCcw,
  UserRound,
  Voicemail,
  X,
  type LucideIcon,
} from 'lucide-react'
import { Portal } from '@/components/ui/Portal'
import { useDialog } from '@/components/ui/useDialog'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import type { BillingCadence } from '@/lib/commission/billing'
import { closeSaleFromSituationAction, updateLeadSituationAction } from './lead-write-actions'
import { WonPlanModal } from './WonPlanModal'
import {
  LAST_ACTION_LABEL, NEXT_ACTION_LABEL, deriveFollowupState, nextContactFromWhen, normalizeDueTime,
  suggestedStageFromSituation,
  type LastAction, type NextAction, type LeadResponse, type Temperature, type WhenChoice,
} from '@/lib/commercial/situation'
import { TASK_KIND_LABEL, taskKindForNextAction, syncCalendarPadrao, type TaskKind } from '@/lib/tasks/task-kind'
import { ALL_COLUMNS } from './types'

// Fluxo RÁPIDO de "Atualizar situação do lead" (RADAR-COMERCIAL-001, Part 2/11). Drawer compacto — perguntas
// essenciais em chips, salvável em <20s. Reusado pela "Ação rápida" do Radar e ao concluir tarefa com lead.
// Ao concluir tarefa: `onSkip` conclui só a tarefa (não obriga). Salvar chama a action (autoridade no servidor).

export type ContactAction = 'ligacao' | 'whatsapp' | 'agendamento' | 'reuniao' | 'proposta' | 'followup' | 'cliente_contatou' | 'fechou'

type OptionTone = 'neutral' | 'success' | 'warning' | 'danger' | 'hot'
type IconOption<T extends string> = { key: T; label: string; icon: LucideIcon; tone?: OptionTone }

const CONTACT_ACTIONS: (IconOption<ContactAction> & { summary: string })[] = [
  { key: 'ligacao', label: 'Ligação', summary: 'Ligação realizada', icon: PhoneCall },
  { key: 'whatsapp', label: 'WhatsApp', summary: 'WhatsApp enviado', icon: MessageCircle },
  { key: 'agendamento', label: 'Agendamento', summary: 'Agendamento atualizado', icon: CalendarCheck },
  { key: 'reuniao', label: 'Reunião', summary: 'Reunião atualizada', icon: Video },
  { key: 'proposta', label: 'Proposta', summary: 'Proposta atualizada', icon: FileText },
  { key: 'followup', label: 'Follow-up', summary: 'Follow-up realizado', icon: RefreshCcw },
  { key: 'cliente_contatou', label: 'Cliente entrou em contato', summary: 'Cliente entrou em contato', icon: UserRound },
  { key: 'fechou', label: 'Fechou', summary: 'Venda fechada', icon: Trophy, tone: 'success' },
]

const RESULT_OPTIONS: Record<ContactAction, (IconOption<LastAction> & { response: LeadResponse })[]> = {
  ligacao: [
    { key: 'ligacao_nao_atendeu', label: 'Não atendeu', response: 'nao_falei', icon: PhoneMissed, tone: 'warning' },
    { key: 'ligacao_ocupado', label: 'Ocupado', response: 'nao_falei', icon: Clock, tone: 'warning' },
    { key: 'ligacao_caixa_postal', label: 'Caixa postal', response: 'nao_falei', icon: Voicemail, tone: 'neutral' },
    { key: 'ligacao_conversou', label: 'Conversou', response: 'sim', icon: PhoneCall, tone: 'success' },
    { key: 'ligacao_marcou_reuniao', label: 'Marcou reunião', response: 'sim', icon: CalendarCheck, tone: 'success' },
    { key: 'ligacao_pediu_proposta', label: 'Pediu proposta', response: 'sim', icon: Send, tone: 'success' },
    { key: 'ligacao_ja_cliente', label: 'Já é cliente', response: 'sim', icon: BadgeCheck, tone: 'success' },
    { key: 'ligacao_numero_invalido', label: 'Número inválido', response: 'nao', icon: PhoneOff, tone: 'danger' },
  ],
  whatsapp: [
    { key: 'whatsapp_nao_visualizou', label: 'Não visualizou', response: 'nao_falei', icon: EyeOff, tone: 'neutral' },
    { key: 'whatsapp_visualizou', label: 'Visualizou', response: 'nao_falei', icon: Eye, tone: 'warning' },
    { key: 'whatsapp_respondeu', label: 'Respondeu', response: 'sim', icon: MessageCircle, tone: 'success' },
    { key: 'whatsapp_pediu_proposta', label: 'Pediu proposta', response: 'sim', icon: Send, tone: 'success' },
    { key: 'whatsapp_marcou_reuniao', label: 'Marcou reunião', response: 'sim', icon: CalendarCheck, tone: 'success' },
    { key: 'whatsapp_parou_responder', label: 'Parou de responder', response: 'nao', icon: MessageSquareOff, tone: 'warning' },
  ],
  cliente_contatou: [
    { key: 'cliente_pediu_proposta', label: 'Pediu proposta', response: 'sim', icon: Send, tone: 'success' },
    { key: 'cliente_quer_reuniao', label: 'Quer reunião', response: 'sim', icon: CalendarCheck, tone: 'success' },
    { key: 'cliente_tirou_duvidas', label: 'Tirou dúvidas', response: 'sim', icon: HelpCircle, tone: 'neutral' },
    { key: 'cliente_quer_fechar', label: 'Quer fechar', response: 'sim', icon: Flame, tone: 'hot' },
    { key: 'cliente_quer_negociar', label: 'Quer negociar', response: 'sim', icon: MailCheck, tone: 'warning' },
    { key: 'cliente_pediu_retorno', label: 'Pediu retorno', response: 'sim', icon: Clock, tone: 'neutral' },
  ],
  reuniao: [
    { key: 'reuniao_compareceu', label: 'Compareceu', response: 'sim', icon: Video, tone: 'success' },
    { key: 'reuniao_nao_compareceu', label: 'Não compareceu', response: 'nao_falei', icon: UserRound, tone: 'danger' },
    { key: 'reuniao_pediu_reagendamento', label: 'Pediu reagendamento', response: 'sim', icon: CalendarCheck, tone: 'warning' },
    { key: 'reuniao_pediu_proposta', label: 'Pediu proposta', response: 'sim', icon: Send, tone: 'success' },
    { key: 'reuniao_proposta_apresentada', label: 'Proposta apresentada', response: 'sim', icon: FileText, tone: 'success' },
    { key: 'reuniao_cancelada', label: 'Cancelou', response: 'nao', icon: Ban, tone: 'danger' },
  ],
  proposta: [
    { key: 'proposta_enviada', label: 'Foi enviada', response: 'sim', icon: Send, tone: 'success' },
    { key: 'proposta_aceita', label: 'Foi aceita', response: 'sim', icon: BadgeCheck, tone: 'success' },
    { key: 'proposta_pediu_ajuste', label: 'Pediu ajuste', response: 'sim', icon: RefreshCcw, tone: 'warning' },
    { key: 'proposta_sem_resposta', label: 'Não respondeu', response: 'nao_falei', icon: Clock, tone: 'warning' },
    { key: 'proposta_recusada', label: 'Foi recusada', response: 'nao', icon: Ban, tone: 'danger' },
  ],
  followup: [
    { key: 'followup_respondeu', label: 'Respondeu', response: 'sim', icon: MessageCircle, tone: 'success' },
    { key: 'followup_sem_resposta', label: 'Não respondeu', response: 'nao_falei', icon: Clock, tone: 'warning' },
    { key: 'followup_pediu_retorno', label: 'Pediu retorno', response: 'sim', icon: CalendarCheck, tone: 'neutral' },
    { key: 'whatsapp_marcou_reuniao', label: 'Marcou reunião', response: 'sim', icon: CalendarCheck, tone: 'success' },
    { key: 'whatsapp_pediu_proposta', label: 'Pediu proposta', response: 'sim', icon: Send, tone: 'success' },
    { key: 'whatsapp_parou_responder', label: 'Parou de responder', response: 'nao', icon: MessageSquareOff, tone: 'warning' },
  ],
  agendamento: [
    { key: 'agendamento_confirmado', label: 'Reunião marcada', response: 'sim', icon: CalendarCheck, tone: 'success' },
    { key: 'agendamento_sem_resposta', label: 'Não respondeu', response: 'nao_falei', icon: Clock, tone: 'warning' },
    { key: 'agendamento_pediu_retorno', label: 'Pediu retorno', response: 'sim', icon: RefreshCcw, tone: 'neutral' },
    { key: 'agendamento_recusado', label: 'Não quis marcar', response: 'nao', icon: Ban, tone: 'danger' },
  ],
  fechou: [],   // não tem resultado a escolher: o próximo passo é o fechamento (plano, valor, pagamento)
}

const AUTO_NO_PERCEPTION_RESULTS = new Set<LastAction>([
  'ligacao_nao_atendeu',
  'ligacao_ocupado',
  'ligacao_caixa_postal',
  'ligacao_numero_invalido',
  'whatsapp_nao_visualizou',
  'whatsapp_visualizou',
  'reuniao_nao_compareceu',
  'proposta_sem_resposta',
  'followup_sem_resposta',
  'agendamento_sem_resposta',
])

const RESULT_DEFAULTS: Partial<Record<LastAction, { next: NextAction; when?: WhenChoice }>> = {
  ligacao_nao_atendeu: { next: 'ligar', when: 'amanha' },
  ligacao_ocupado: { next: 'ligar', when: 'hoje' },
  ligacao_caixa_postal: { next: 'mensagem', when: 'hoje' },
  ligacao_marcou_reuniao: { next: 'reuniao_marcada', when: 'amanha' },
  ligacao_pediu_proposta: { next: 'enviar_proposta', when: 'hoje' },
  whatsapp_nao_visualizou: { next: 'cobrar_retorno', when: 'em_3_dias' },
  whatsapp_visualizou: { next: 'cobrar_retorno', when: 'amanha' },
  whatsapp_parou_responder: { next: 'cobrar_retorno', when: 'em_3_dias' },
  cliente_pediu_proposta: { next: 'enviar_proposta', when: 'hoje' },
  cliente_quer_reuniao: { next: 'marcar_reuniao', when: 'amanha' },
  cliente_quer_fechar: { next: 'fechar_venda', when: 'hoje' },
  cliente_quer_negociar: { next: 'ligar', when: 'hoje' },
  cliente_pediu_retorno: { next: 'ligar', when: 'amanha' },
  reuniao_nao_compareceu: { next: 'mensagem', when: 'amanha' },
  reuniao_pediu_reagendamento: { next: 'marcar_reuniao', when: 'amanha' },
  reuniao_pediu_proposta: { next: 'enviar_proposta', when: 'hoje' },
  reuniao_proposta_apresentada: { next: 'aguardar', when: 'em_3_dias' },
  proposta_enviada: { next: 'aguardar', when: 'em_3_dias' },
  proposta_aceita: { next: 'fechar_venda', when: 'hoje' },
  proposta_pediu_ajuste: { next: 'enviar_proposta', when: 'amanha' },
  proposta_sem_resposta: { next: 'cobrar_retorno', when: 'amanha' },
  proposta_recusada: { next: 'encerrar_oportunidade', when: 'hoje' },
  followup_sem_resposta: { next: 'mensagem', when: 'em_3_dias' },
  followup_pediu_retorno: { next: 'ligar', when: 'amanha' },
  whatsapp_marcou_reuniao: { next: 'reuniao_marcada', when: 'amanha' },
  whatsapp_pediu_proposta: { next: 'enviar_proposta', when: 'hoje' },
  agendamento_confirmado: { next: 'reuniao_marcada', when: 'amanha' },
  agendamento_sem_resposta: { next: 'mensagem', when: 'em_3_dias' },
  agendamento_pediu_retorno: { next: 'ligar', when: 'amanha' },
  agendamento_recusado: { next: 'encerrar_oportunidade', when: 'hoje' },
}

function actionFromKind(kind?: TaskKind | null): ContactAction | null {
  if (kind === 'geral' || !kind) return null
  return kind
}

const PERCEPTION_OPTIONS: (IconOption<Temperature> & { hint: string })[] = [
  { key: 'muito_interessado', label: 'Quer fechar', hint: 'Demonstrou vontade clara de avançar.', icon: Flame, tone: 'hot' },
  { key: 'interessado', label: 'Bem interessado', hint: 'Gostou da proposta e quer continuar.', icon: CircleDot, tone: 'success' },
  { key: 'pensando', label: 'Interessado, mas sem pressa', hint: 'Existe interesse, mas não é prioridade agora.', icon: Clock, tone: 'warning' },
  { key: 'em_duvida', label: 'Em dúvida', hint: 'Ainda está avaliando.', icon: HelpCircle, tone: 'warning' },
  { key: 'morno', label: 'Precisa ser convencido', hint: 'Tem potencial, mas ainda existem objeções.', icon: MailCheck, tone: 'warning' },
  { key: 'esfriando', label: 'Parece que vai esfriar', hint: 'A conversa perdeu força.', icon: MessageSquareOff, tone: 'warning' },
  { key: 'pouco_interessado', label: 'Pouco interessado', hint: 'Respondeu, mas dificilmente vai avançar.', icon: Ban, tone: 'danger' },
  { key: 'nao_interessado', label: 'Não quer seguir', hint: 'Disse claramente que não deseja continuar.', icon: X, tone: 'danger' },
  { key: 'nao_avaliado', label: 'Não consegui avaliar', hint: 'Ainda não houve conversa suficiente.', icon: HelpCircle, tone: 'neutral' },
]

const NEXT_OPTIONS: NextAction[] = [
  'nenhuma', 'ligar', 'mensagem', 'enviar_proposta', 'cobrar_retorno',
  'marcar_reuniao', 'reuniao_marcada', 'aguardar', 'fechar_venda', 'encerrar_oportunidade',
]

const WHENS: { key: WhenChoice; label: string }[] = [
  { key: 'hoje', label: 'Hoje' }, { key: 'amanha', label: 'Amanhã' }, { key: 'em_3_dias', label: 'Em 3 dias' },
  { key: 'em_7_dias', label: 'Em 7 dias' }, { key: 'data', label: 'Escolher data' },
]

const TONE_CLASS: Record<OptionTone, string> = {
  neutral: 'text-bento-muted',
  success: 'text-lime-fg',
  warning: 'text-amber-300',
  danger: 'text-red-300',
  hot: 'text-orange-300',
}

function ActionIcon({ icon: Icon, active, tone = 'neutral' }: { icon: LucideIcon; active: boolean; tone?: OptionTone }) {
  return (
    <span className={cn(
      'flex h-7 w-7 shrink-0 items-center justify-center rounded-btn border transition-colors',
      active ? 'border-lime/40 bg-lime/15 text-lime-fg' : 'border-bento-border bg-bento-bg/80',
      !active && TONE_CLASS[tone],
    )}>
      <Icon className="h-3.5 w-3.5" />
    </span>
  )
}

function OptionChip<T extends string>({
  option,
  active,
  onClick,
  title,
}: {
  option: IconOption<T>
  active: boolean
  onClick: () => void
  title?: string
}) {
  return (
    <button type="button" onClick={onClick} title={title}
      className={cn(
        'group inline-flex min-h-control items-center gap-2 rounded-btn border px-2.5 py-1.5 text-left text-note font-medium transition-colors outline-none',
        'focus-visible:ring-2 focus-visible:ring-lime/50 focus-visible:ring-offset-2 focus-visible:ring-offset-bento-panel',
        active
          ? 'border-lime/60 bg-lime/10 text-lime-fg shadow-[0_0_0_1px_rgba(199,255,0,0.12)]'
          : 'border-bento-border bg-bento-bg/40 text-bento-muted hover:border-bento-text/30 hover:bg-bento-bg hover:text-bento-text',
      )}>
      <ActionIcon icon={option.icon} active={active} tone={option.tone} />
      <span className="min-w-0 leading-tight">{option.label}</span>
    </button>
  )
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-caption font-tech uppercase tracking-label text-bento-muted">{label}</p>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  )
}

function SummaryLine({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2">
      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-lime-fg" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

function perceptionLabel(key: Temperature | null): string | null {
  if (!key) return null
  return PERCEPTION_OPTIONS.find(o => o.key === key)?.label ?? key
}

function contactSummary(key: ContactAction | null): string | null {
  if (!key) return null
  return CONTACT_ACTIONS.find(o => o.key === key)?.summary ?? key
}

function whenLabel(when: WhenChoice | null, date: string, time: string): string | null {
  if (!when) return null
  const dia = when !== 'data'
    ? (WHENS.find(w => w.key === when)?.label ?? when)
    : !date
        ? 'Escolher data'
        : (() => {
            const parsed = new Date(`${date}T12:00:00`)
            return Number.isNaN(parsed.getTime())
              ? date
              : parsed.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' })
          })()
  const hora = normalizeDueTime(time)
  return hora ? `${dia} às ${hora}` : dia
}

export function SituationDrawer({ lead, sourceTaskId = null, taskContext, initial, contactAlreadyLogged = false, onClose, onSaved, onSkip }: {
  lead: { id: string; name: string; status?: string | null }
  sourceTaskId?: string | null
  taskContext?: { title: string; kind?: TaskKind | null; dueTime?: string | null } | null
  // Abre já com o tipo de contato (e, se souber, o resultado) marcados — usado depois de um toque rápido
  // (Atendeu/Mensagem/Não atendeu no funil): a pessoa só confirma e define o próximo passo.
  initial?: { contactAction: ContactAction; lastAction?: LastAction } | null
  // O contato já foi gravado antes de abrir (toque rápido). Evita a 2ª linha no histórico sem observação.
  contactAlreadyLogged?: boolean
  onClose: () => void
  onSaved?: (result: { nextTask: Record<string, unknown> | null; patch: Record<string, unknown> }) => void
  onSkip?: () => void
}) {
  const [response, setResponse] = useState<LeadResponse | null>(() =>
    initial?.lastAction ? RESULT_OPTIONS[initial.contactAction].find(o => o.key === initial.lastAction)?.response ?? null : null)
  const [contactAction, setContactAction] = useState<ContactAction | null>(() => initial?.contactAction ?? actionFromKind(taskContext?.kind))
  const [lastAction, setLastAction] = useState<LastAction | null>(() => initial?.lastAction ?? null)
  // Resultado pré-marcado (`initial`) aplica as MESMAS regras de selectResult: sem percepção quando o
  // resultado não permite avaliar (senão o campo some mas o Salvar continua exigindo) + próximo passo padrão.
  const [temperature, setTemperature] = useState<Temperature | null>(() =>
    initial?.lastAction && AUTO_NO_PERCEPTION_RESULTS.has(initial.lastAction) ? 'nao_avaliado' : null)
  const [nextAction, setNextAction] = useState<NextAction>(() =>
    (initial?.lastAction && RESULT_DEFAULTS[initial.lastAction]?.next) || 'nenhuma')
  const [when, setWhen] = useState<WhenChoice | null>(() =>
    (initial?.lastAction && RESULT_DEFAULTS[initial.lastAction]?.when) || null)
  const [date, setDate] = useState('')
  // Pré-preenche com o horário que a tarefa JÁ tem: ao reagendar, o horário fica VISÍVEL e editável em vez de
  // ser arrastado em silêncio para a data nova (era o comportamento anterior — o patch nem tocava due_time).
  const [time, setTime] = useState(() => normalizeDueTime(taskContext?.dueTime) ?? '')
  const [note, setNote] = useState('')
  // Incluir na agenda (TAREFA-AGENDA-002). Mesma régua do formulário de tarefa: reunião e agendamento
  // nascem ligados, o resto fica só na Mesa. `null` = ainda no automático, aí o padrão acompanha a próxima
  // ação escolhida; depois que a pessoa toca no botão, a escolha dela manda.
  const [syncCal, setSyncCal] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [planOpen, setPlanOpen] = useState(false)
  const { ref, dialogProps } = useDialog<HTMLDivElement>(onClose)
  const { toast } = useToast()

  // "Fechou" pula as perguntas de acompanhamento: quem fechou não tem resultado, percepção nem próxima ação.
  // Lead já em Venda Fechada só registra o contato — sem plano, para não sugerir uma segunda venda.
  const fechou = contactAction === 'fechou'
  const jaFechado = lead.status === 'fechado'
  const resultOptions = contactAction ? RESULT_OPTIONS[contactAction] : []
  const needsWhen = nextAction !== 'nenhuma'
  // MESMA regra do servidor para saber que tarefa vai nascer — se divergisse, o botão mostraria um padrão
  // e o banco gravaria outro.
  const proximaEhReuniao = nextAction === 'reuniao_marcada' || lastAction === 'agendamento_confirmado'
  const proximaKind = proximaEhReuniao ? 'reuniao' : taskKindForNextAction(nextAction)
  const syncCalEfetivo = syncCal ?? syncCalendarPadrao(proximaKind)
  const skipsPerception = fechou || (!!lastAction && AUTO_NO_PERCEPTION_RESULTS.has(lastAction))
  const summaryResult = contactAction && lastAction ? RESULT_OPTIONS[contactAction].find(o => o.key === lastAction)?.label ?? LAST_ACTION_LABEL[lastAction] : null
  const summaryWhen = needsWhen ? whenLabel(when, date, time) : null
  const hasSummary = !fechou && (!!contactAction || !!summaryResult || !!temperature || nextAction !== 'nenhuma' || !!summaryWhen)
  const suggestedStage = lastAction ? suggestedStageFromSituation(lastAction, lead.status ?? '', nextAction, temperature) : null
  const suggestedStageLabel = suggestedStage ? ALL_COLUMNS.find(column => column.key === suggestedStage)?.label ?? suggestedStage : null

  function selectContactAction(action: ContactAction) {
    setContactAction(action)
    setLastAction(action === 'fechou' ? 'fechou' : null)
    setResponse(action === 'fechou' ? 'sim' : null)
    setTemperature(null)
    if (action === 'fechou') { setNextAction('nenhuma'); setWhen(null); setDate('') }
    setError(null)
  }

  async function confirmSale(planoId: string | null, customValueUsd: number | null, veioPorIndicacao: boolean, cadence: BillingCadence, planoRotulo: string) {
    setPlanOpen(false)
    setSaving(true); setError(null)
    const res = await closeSaleFromSituationAction({
      leadId: lead.id, sourceTaskId, planoId, customValueUsd, veioPorIndicacao, cadence, planoRotulo, note: note.trim() || null,
    })
    setSaving(false)
    if (!res.ok) { setError(res.error); return }
    for (const n of res.notes) toast({ type: n.type, message: n.message })
    const nowIso = new Date().toISOString()
    onSaved?.({
      nextTask: null,
      patch: {
        status: res.status, stage_changed_at: nowIso, current_situation: note.trim() || LAST_ACTION_LABEL.fechou,
        last_action: 'fechou', next_action: 'nenhuma', followup_state: 'fechado', situation_updated_at: nowIso, next_contact: null,
      },
    })
  }

  function selectResult(option: { key: LastAction; response: LeadResponse }) {
    setLastAction(option.key)
    setResponse(option.response)
    setTemperature(AUTO_NO_PERCEPTION_RESULTS.has(option.key) ? 'nao_avaliado' : null)
    const defaults = RESULT_DEFAULTS[option.key]
    setNextAction(defaults?.next ?? 'nenhuma')
    setWhen(defaults?.when ?? null)
    setDate('')
    setError(null)
  }

  async function save() {
    if (!contactAction) { setError('Escolha a ação realizada.'); return }
    if (fechou && !jaFechado) { setError(null); setPlanOpen(true); return }
    if (!lastAction) { setError('Escolha o resultado da ação.'); return }
    if (!fechou && !temperature) { setError('Escolha sua percepção do cliente.'); return }
    if (needsWhen && !when) { setError('Escolha quando realizar a próxima ação.'); return }
    if (when === 'data' && !date) { setError('Escolha a data da próxima ação.'); return }
    if (time && !normalizeDueTime(time)) { setError('Horário inválido. Use HH:MM.'); return }
    // Reunião SEM horário vira evento de dia inteiro no Google Agenda — e um link de reunião sem hora não
    // serve para ninguém. Aqui o horário deixa de ser opcional; nas demais ações continua livre.
    if (nextAction === 'reuniao_marcada' && !normalizeDueTime(time)) {
      setError('Informe o horário da reunião — é ele que define o compromisso na agenda e o link.')
      return
    }
    setSaving(true); setError(null)
    const res = await updateLeadSituationAction({
      leadId: lead.id, sourceTaskId, lastAction, nextAction,
      when: needsWhen ? when : null, explicitDate: when === 'data' ? (date || null) : null,
      explicitTime: needsWhen ? normalizeDueTime(time) : null,
      temperature, response, note: note.trim() || null, currentSituation: note.trim() || LAST_ACTION_LABEL[lastAction],
      syncCalendar: needsWhen ? syncCalEfetivo : null,
      contactAlreadyLogged,
    })
    setSaving(false)
    if (res.ok) {
      // Patch otimista (mesmas funções puras do servidor) — o consumidor atualiza sem recarregar.
      const followup_state = deriveFollowupState(lastAction, nextAction, needsWhen ? when : null)
      const patch: Record<string, unknown> = {
        current_situation: note.trim() || LAST_ACTION_LABEL[lastAction],
        last_action: lastAction, next_action: nextAction, followup_state,
        situation_updated_at: new Date().toISOString(),
      }
      if (temperature) patch.temperature = temperature
      if (suggestedStage) {
        patch.status = suggestedStage
        patch.stage_changed_at = new Date().toISOString()
      }
      if (nextAction === 'nenhuma') patch.next_contact = null
      else if (needsWhen && when) patch.next_contact = nextContactFromWhen(when, when === 'data' ? (date || null) : null, new Date())
      onSaved?.({ nextTask: res.nextTask ?? null, patch })
    } else setError(res.error)
  }

  return (
    <>
    <Portal>
      <div className="fixed inset-0 z-[300] flex items-end sm:items-center justify-center p-0 sm:p-4 pt-[env(safe-area-inset-top)]">
        <div className="absolute inset-0 bg-black/50" onClick={onClose} />
        <div
          ref={ref}
          {...dialogProps}
          aria-labelledby="situation-drawer-title"
          className="relative flex w-full max-h-[calc(100dvh_-_env(safe-area-inset-top))] flex-col overflow-hidden bg-bento-panel border border-bento-border rounded-t-frame sm:rounded-frame shadow-card-hover sm:max-w-md sm:max-h-[90dvh]"
        >
          <div className="flex shrink-0 items-start justify-between gap-2 border-b border-bento-border p-5 pb-3">
            <div className="min-w-0">
              <p id="situation-drawer-title" className="text-caption font-tech uppercase tracking-label text-bento-muted">
                {taskContext?.kind && taskContext.kind !== 'geral' ? `Resultado da ${TASK_KIND_LABEL[taskContext.kind].toLocaleLowerCase('pt-BR')}` : 'Atualizar situação'}
              </p>
              <p className="text-sm font-semibold text-bento-text truncate">{lead.name}</p>
              {taskContext?.title && <p className="mt-0.5 text-note text-bento-muted truncate">{taskContext.title}</p>}
            </div>
            <button type="button" onClick={onClose} className="text-bento-muted hover:text-bento-text shrink-0"><X className="w-5 h-5" /></button>
          </div>

          <div className="flex-1 min-h-0 space-y-4 overflow-y-auto overscroll-contain p-5">
            <Group label="1. O que foi realizado?">
              {CONTACT_ACTIONS.map(a => (
                <OptionChip key={a.key} option={a} active={contactAction === a.key} onClick={() => selectContactAction(a.key)} />
              ))}
            </Group>

            {fechou && (
              <div className="rounded-bento border border-lime/20 bg-lime/[0.05] px-3 py-2.5 text-note text-bento-dim">
                {jaFechado
                  ? 'Este lead já está em venda fechada. O contato fica registrado, sem criar outra venda.'
                  : 'Na próxima tela você escolhe o plano, o valor e como o cliente paga. O lead vira cliente e as tarefas dele são encerradas.'}
              </div>
            )}

            {!fechou && (
              <Group label="2. Resultado da ação">
                {resultOptions.length > 0
                  ? resultOptions.map(a => (
                    <OptionChip key={`${contactAction}-${a.key}`} option={a} active={lastAction === a.key} onClick={() => selectResult(a)} />
                  ))
                  : <p className="text-note text-bento-muted">Escolha primeiro a ação realizada.</p>}
              </Group>
            )}

            {!skipsPerception && (
              <Group label="3. Como você sentiu o cliente?">
                {PERCEPTION_OPTIONS.map(t => (
                  <OptionChip key={t.key} option={t} active={temperature === t.key} title={t.hint} onClick={() => { setTemperature(t.key); setError(null) }} />
                ))}
              </Group>
            )}

            {!fechou && <Group label="4. Próxima ação">
              {NEXT_OPTIONS.map(a => (
                <button key={a} type="button" onClick={() => { setNextAction(a); setError(null) }}
                  className={cn(
                    'min-h-control rounded-btn border px-3 py-1.5 text-note font-medium transition-colors outline-none',
                    'focus-visible:ring-2 focus-visible:ring-lime/50 focus-visible:ring-offset-2 focus-visible:ring-offset-bento-panel',
                    nextAction === a
                      ? 'border-lime/60 bg-lime/10 text-lime-fg'
                      : 'border-bento-border bg-bento-bg/40 text-bento-muted hover:border-bento-text/30 hover:bg-bento-bg hover:text-bento-text',
                  )}>
                  {sourceTaskId && a === 'nenhuma'
                    ? 'Encerrar esta tentativa'
                    : sourceTaskId && a === 'aguardar'
                      ? 'Aguardar cliente (sem tarefa)'
                      : NEXT_ACTION_LABEL[a]}
                </button>
              ))}
            </Group>}

            {/* "Nenhuma" encerra a tarefa e não cria outra: o lead sai de Hoje, de Atrasado e de Próximas
                de uma vez. Era o caminho silencioso que deixou 95 leads fora do fluxo de trabalho — 9 deles
                atualizados nesta semana. Agora o formulário diz o que vai acontecer ANTES de salvar, e a
                aba Atrasado passou a mostrá-los no grupo da própria fase, em "Sem próximo passo". */}
            {nextAction === 'nenhuma' && !fechou && (
              <div className="rounded-bento border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5">
                <p className="text-note text-amber-200">Sem próxima ação, este lead fica sem tarefa.</p>
                <p className="mt-0.5 font-tech text-caption text-bento-muted">
                  Ele continua visível em Tarefas → Atrasado, no grupo
                  {suggestedStageLabel ? ` “${suggestedStageLabel}”` : ' da fase dele'}, marcado como “Sem próximo passo”.
                </p>
              </div>
            )}

            {lastAction && !fechou && (
              <div className="rounded-bento border border-lime/20 bg-lime/[0.05] p-3">
                <p className="text-caption font-tech uppercase tracking-label text-lime-fg">O que será atualizado</p>
                <div className="mt-2 space-y-1.5 text-note text-bento-dim">
                  <SummaryLine>Situação: <strong className="text-bento-text">{LAST_ACTION_LABEL[lastAction]}</strong></SummaryLine>
                  {suggestedStageLabel && <SummaryLine>Fase do funil: <strong className="text-bento-text">{suggestedStageLabel}</strong></SummaryLine>}
                  <SummaryLine>Próxima ação: <strong className="text-bento-text">{NEXT_ACTION_LABEL[nextAction]}{summaryWhen ? ` · ${summaryWhen}` : ''}</strong></SummaryLine>
                </div>
              </div>
            )}

            {nextAction === 'reuniao_marcada' && (
              <p className="rounded-btn border border-purple-500/25 bg-purple-500/[0.07] px-3 py-2 text-caption leading-relaxed text-purple-200/85">
                <strong className="font-semibold text-purple-200">Reunião:</strong>{' '}
                entra na agenda como reunião (roxo), com link do Google Meet criado automaticamente
                {suggestedStage === 'reuniao' ? ', e o lead vai para a fase Reunião Agendada.' : '.'}
              </p>
            )}

            {sourceTaskId && !fechou && (
              <p className="rounded-btn border border-blue-500/20 bg-blue-500/[0.06] px-3 py-2 text-caption leading-relaxed text-blue-200/80">
                <strong className="font-semibold text-blue-200">Sem acúmulo:</strong>{' '}
                “Aguardar cliente” encerra esta tentativa sem criar pendência. Se você definir um novo contato,
                esta mesma tarefa será reagendada — não será criada uma cópia.
              </p>
            )}

            {needsWhen && (
              <Group label={nextAction === 'reuniao_marcada' ? '5. Quando é a reunião' : '5. Quando realizar'}>
                {WHENS.map(w => (
                  <button key={w.key} type="button" onClick={() => setWhen(w.key)}
                    className={cn(
                      'min-h-control rounded-btn border px-3 py-1.5 text-note font-medium transition-colors outline-none',
                      'focus-visible:ring-2 focus-visible:ring-lime/50 focus-visible:ring-offset-2 focus-visible:ring-offset-bento-panel',
                      when === w.key
                        ? 'border-lime/60 bg-lime/10 text-lime-fg'
                        : 'border-bento-border bg-bento-bg/40 text-bento-muted hover:border-bento-text/30 hover:bg-bento-bg hover:text-bento-text',
                    )}>
                    {w.label}
                  </button>
                ))}
                {when === 'data' && (
                  <input type="date" value={date} onChange={e => setDate(e.target.value)}
                    aria-label="Data da próxima ação"
                    className="bg-bento-bg border border-bento-border rounded-btn px-3 py-1.5 text-note text-bento-text focus:outline-none focus:border-lime" />
                )}
                {/* Horário (HH:MM) — opcional. Sem ele a tarefa fica sem hora e o Google Agenda cria evento de
                    DIA INTEIRO; com ele o evento nasce no horário certo, com a duração/fuso da tarefa. */}
                <label className="flex items-center gap-2 text-note text-bento-muted">
                  <span className="whitespace-nowrap">às</span>
                  <input type="time" value={time} onChange={e => setTime(e.target.value)}
                    aria-label="Horário da próxima ação"
                    className="bg-bento-bg border border-bento-border rounded-btn px-3 py-1.5 text-note text-bento-text focus:outline-none focus:border-lime" />
                  {time && (
                    <button type="button" onClick={() => setTime('')}
                      className="text-caption text-bento-muted underline underline-offset-2 hover:text-bento-text">
                      sem hora
                    </button>
                  )}
                </label>

                {/* Incluir na agenda: aqui nasce a próxima tarefa, então é aqui que se decide se ela vira
                    compromisso no Google. Reunião já vem ligada; "Ligar novamente" e "Cobrar retorno",
                    não — eram elas que entupiam o calendário. */}
                <div className="flex items-center justify-between gap-3 rounded-btn border border-bento-border bg-bento-bg px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-note font-medium text-bento-text">Incluir na minha agenda</p>
                    <p className="font-tech text-caption text-bento-muted">
                      {syncCalEfetivo
                        ? (time ? 'Vira evento no Google Agenda no horário acima.' : 'Vira evento no Google Agenda — sem hora, entra como dia inteiro.')
                        : 'A tarefa fica só na Mesa, fora do calendário.'}
                    </p>
                  </div>
                  <button type="button" role="switch" aria-checked={syncCalEfetivo}
                    aria-label="Incluir na minha agenda"
                    onClick={() => setSyncCal(!syncCalEfetivo)}
                    className={cn('relative h-6 w-11 flex-none rounded-full transition-colors', syncCalEfetivo ? 'bg-lime' : 'bg-bento-border')}>
                    <span className={cn('absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white transition-transform', syncCalEfetivo && 'translate-x-5')} />
                  </button>
                </div>
              </Group>
            )}

            <div className="space-y-1.5">
              <p className="text-caption font-tech uppercase tracking-label text-bento-muted">{fechou ? 'Observação' : '6. Observação'}</p>
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="O que aconteceu nesta interação?"
                className="w-full bg-bento-bg border border-bento-border rounded-btn px-3 py-2 text-sm text-bento-text placeholder:text-bento-muted focus:outline-none focus:border-lime resize-none" />
              <p className="text-caption text-bento-muted">Fica salva permanentemente nas Observações do lead. Ex.: vai conversar com o sócio, pediu retorno sexta.</p>
            </div>

            {hasSummary && (
              <div className="rounded-btn border border-bento-border bg-bento-bg/60 p-3">
                <p className="text-caption font-tech uppercase tracking-label text-bento-muted mb-2">Resumo desta interação</p>
                <div className="space-y-1 text-note text-bento-text">
                  {contactAction && <SummaryLine>{contactSummary(contactAction)}</SummaryLine>}
                  {summaryResult && <SummaryLine>{summaryResult}</SummaryLine>}
                  {temperature && <SummaryLine>{perceptionLabel(temperature)}</SummaryLine>}
                  <SummaryLine>Próxima ação: {NEXT_ACTION_LABEL[nextAction]}</SummaryLine>
                  {summaryWhen && <SummaryLine>{summaryWhen}</SummaryLine>}
                </div>
              </div>
            )}

            {error && <p className="text-caption text-red-400">{error}</p>}
          </div>

          <div className="flex shrink-0 items-center gap-2 border-t border-bento-border px-5 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            <button type="button" onClick={save} disabled={saving}
              className="bento-btn px-4 min-h-control rounded-btn text-sm font-semibold flex-1 disabled:opacity-50">
              {saving ? 'Salvando…' : fechou && !jaFechado ? 'Continuar para o fechamento' : 'Salvar'}
            </button>
            {onSkip && (
              <button type="button" onClick={onSkip} disabled={saving}
                className="px-4 min-h-control rounded-btn text-sm font-medium text-bento-muted border border-bento-border hover:text-bento-text disabled:opacity-50">
                Pular
              </button>
            )}
          </div>
        </div>
      </div>
    </Portal>
    {planOpen && <WonPlanModal leadName={lead.name} onConfirm={confirmSale} onCancel={() => setPlanOpen(false)} />}
    </>
  )
}
