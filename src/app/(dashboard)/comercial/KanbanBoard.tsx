'use client'

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { sortByStageEntry } from '@/lib/commercial/funnel-order'
import {
  DndContext, DragOverlay, PointerSensor, TouchSensor, useSensor, useSensors,
  type DragStartEvent, type DragEndEvent,
} from '@dnd-kit/core'
import { GripVertical, Check } from 'lucide-react'
import { useIsTouchDevice } from '@/lib/hooks/useIsTouchDevice'
import { cn } from '@/lib/utils'
import { DraggableTabs } from '@/components/DraggableTabs'
import { KanbanColumn } from './KanbanColumn'
import { PhaseSelectorMobile } from './PhaseSelectorMobile'
import { useOpenPhases } from './useOpenPhases'
import { closedStageSlugs } from '@/lib/commercial/closed-stages'
import { LeadCard } from './LeadCard'
import { MesaClient, type MesaLead, type FunnelStage as MesaStage } from './followup/MesaClient'
import dynamic from 'next/dynamic'
// Fallback discreto enquanto o chunk da aba carrega (DS-005).
function TabLoading() { return <div className="h-full flex items-center justify-center text-sm text-bento-muted">Carregando…</div> }
// Abas não-default e modais: carregam sob demanda (client-only). Não pintam no 1º paint (aba padrão =
// 'funil') → saem do bundle inicial da rota SEM mudar a UI. Modais abrem via Portal (sem fallback, igual LeadDiary).
const LeadDiary     = dynamic(() => import('./LeadDiary').then(m => ({ default: m.LeadDiary })),             { ssr: false })
const LeadModal     = dynamic(() => import('./LeadModal').then(m => ({ default: m.LeadModal })),             { ssr: false })
const SituationDrawer = dynamic(() => import('./SituationDrawer').then(m => ({ default: m.SituationDrawer })), { ssr: false })
const WonPlanModal  = dynamic(() => import('./WonPlanModal').then(m => ({ default: m.WonPlanModal })),       { ssr: false })
const ResultadosTab = dynamic(() => import('./tabs/ResultadosTab').then(m => ({ default: m.ResultadosTab })), { ssr: false, loading: TabLoading })
const ContatosTab   = dynamic(() => import('./tabs/ContatosTab').then(m => ({ default: m.ContatosTab })),     { ssr: false, loading: TabLoading })
import { moveLeadAction, addLeadInteractionAction } from './lead-write-actions'
import { SEMANAL, type BillingCadence } from '@/lib/commission/billing'
import { useRealtimeRows } from '@/lib/hooks/useRealtimeRows'
import { usdCompact as fmtUSDc } from '@/lib/format'
import type { Client as ClienteRow } from '../clientes/types'
import type { ContactAction } from './SituationDrawer'
import type { LastAction } from '@/lib/commercial/situation'
import type { Task, LinkOption } from '../tarefas/types'
import type { Lead, LeadStatus } from './types'
import { columnsFromStages, wonSlug, type FunnelStage } from '@/lib/funnelStages'
import { PeriodChips } from './PeriodChips'
import { rangeFor, inPeriodByActivity, type Range } from '@/lib/period'
import { funnelConversionLabel } from '@/lib/funnelMetrics'
export type { LeadStatus, Lead } from './types'

type Tab = 'followup' | 'funil' | 'contatos' | 'resultados'

interface CurrentUser { id: string; name: string }

// Constante de módulo: o DraggableTabs relê a ordem salva quando `tabs` muda — um array novo a cada render
// do Comercial (realtime, toast, qualquer estado) fazia essa leitura e dois setState em toda atualização.
const TABS: { key: Tab; label: string }[] = [
  { key: 'followup',     label: 'Follow-up' },
  { key: 'funil',        label: 'Funil' },
  { key: 'contatos',     label: 'Contatos' },
  { key: 'resultados',   label: 'Resultados' },
]

// Dados da aba Follow-up (antiga Minha Mesa), lidos no servidor pela page do Comercial.
interface FollowUpData {
  initialTasks: Task[]
  initialLeads: MesaLead[]
  stages: MesaStage[]
}

// ── Barra de resumo do funil (rodapé) ──────────────────────────────────────────

// `leads` = lista do período selecionado (Pipeline/Ativos/Fechados/Perdidos respeitam o chip de período).
// `allLeads` = base CHEIA (todos os leads, ignora o período) — usada SÓ na Conversão GERAL p/ ela bater
// SEMPRE com o Mapa (Hall), que também usa a base cheia. Mesma definição/util nos dois (fechados ÷ não-Lixeira).
// `closed` = fases encerradas (Fechamento/Arquivo) — mesma régua do Follow-up (lib/commercial/closed-stages).
function FunnelSummary({ leads, allLeads, closed }: { leads: Lead[]; allLeads: Lead[]; closed: Set<string> }) {
  const ativos = leads.filter(l => !closed.has(l.status))
  const fechados = leads.filter(l => l.status === 'fechado').length
  const perdidos = leads.filter(l => l.status === 'perdido').length
  const pipeline = ativos.reduce((s, l) => s + (l.value || 0), 0)
  // Conversão GERAL — base cheia (não a do período) → MESMO número do Mapa (Hall) em qualquer período.
  const conv = funnelConversionLabel(allLeads)
  return (
    <div className="flex-none border-t border-bento-border bg-bento-panel px-4 sm:px-6 py-2.5 flex items-center gap-x-6 gap-y-1 flex-wrap">
      <SummaryStat label="Pipeline" value={fmtUSDc(pipeline)} />
      <SummaryStat label="Conversão" value={`${conv}%`} />
      <SummaryStat label="Ativos" value={String(ativos.length)} />
      <SummaryStat label="Fechados" value={String(fechados)} accent="text-green-500" />
      <SummaryStat label="Perdidos" value={String(perdidos)} accent="text-red-400" />
      <div className="ml-auto flex items-center gap-3 font-tech text-[10px] text-bento-muted">
        {/* Pontos das fases = dias sem contato (heatLevel), não temperatura do lead — por isso não usa
            "Quente/Frio", que no resto do app é a temperatura avaliada. */}
        <SummaryLegend cls="bg-lime" t="Em dia" />
        <SummaryLegend cls="bg-amber-500" t="Atenção" />
        <SummaryLegend cls="bg-red-500" t="Parado" />
      </div>
    </div>
  )
}
function SummaryStat({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="font-tech text-[10px] uppercase tracking-wide text-bento-muted">{label}</span>
      <span className={cn('font-display text-sm font-bold tabular-nums', accent ?? 'text-bento-text')}>{value}</span>
    </div>
  )
}
function SummaryLegend({ cls, t }: { cls: string; t: string }) {
  return <span className="flex items-center gap-1"><span className={cn('w-2 h-2 rounded-full', cls)} />{t}</span>
}

export function KanbanBoard({ initialLeads, initialStages, initialClients, currentUser, followUp }: { initialLeads: Lead[], initialStages: FunnelStage[], initialClients: ClienteRow[], currentUser: CurrentUser, followUp: FollowUpData }) {
  const router = useRouter()
  const [leads, setLeads] = useState<Lead[]>(initialLeads)
  // Reflete dados frescos do servidor após router.refresh() (revalidação ao focar a aba).
  useEffect(() => { setLeads(initialLeads) }, [initialLeads])
  // Tempo real: criar/mover/excluir lead reflete ao vivo (merge por id; reconcilia o eco).
  useRealtimeRows<Lead>('leads', setLeads)
  // Clientes em estado (p/ o Mapa e a edição via Contatos refletirem na hora). Sincroniza com o
  // servidor e ouve realtime (edição na aba Clientes também reflete aqui).
  const [clients, setClients] = useState<ClienteRow[]>(initialClients)
  useEffect(() => { setClients(initialClients) }, [initialClients])
  useRealtimeRows<ClienteRow>('clients', setClients)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [newLeadOpen, setNewLeadOpen] = useState(false)
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null)
  const [pendingWon, setPendingWon] = useState<Lead | null>(null)   // lead aguardando escolha de plano (fechamento)
  // Depois de um toque rápido (Atendeu/Mensagem/Não atendeu) abre o MESMO "Registrar contato" do Follow-up,
  // já preenchido, para definir o próximo passo. Fechar/pular não desfaz o contato já registrado.
  const [situationFor, setSituationFor] = useState<{ lead: Lead; initial: { contactAction: ContactAction; lastAction?: LastAction } } | null>(null)
  // Follow-up é a aba inicial: é onde o trabalho do dia acontece (era a Minha Mesa, tela de entrada do app).
  const [tab, setTab] = useState<Tab>('followup')
  // Filtro de período do FUNIL (em memória; reload volta pra "Tudo"). Métricas tem o seu próprio.
  const [funnelRange, setFunnelRange] = useState<Range>(() => rangeFor('tudo'))
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null)
  // Desktop = colunas com drag; mobile = acordeão de fases. Renderiza só UM
  // (evita ids duplicados no dnd-kit). Default desktop p/ o SSR; ajusta no mount.
  const [isDesktop, setIsDesktop] = useState(true)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const sync = () => setIsDesktop(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  // Fases ao vivo: vêm de initialStages — a page do Comercial é dinâmica (Supabase/cookies), então
  // initialStages já chega fresco; um router.refresh re-hidrata via o efeito abaixo. SÓ VISUAL — o
  // won-flow/comissão lê initialStages (dinheiro intocado). (Removida a re-leitura redundante no mount.)
  const [liveStages, setLiveStages] = useState<FunnelStage[]>(initialStages)
  useEffect(() => { setLiveStages(initialStages) }, [initialStages])
  const cols = useMemo(() => columnsFromStages(liveStages), [liveStages])
  const closedSlugs = useMemo(() => closedStageSlugs(liveStages), [liveStages])
  // Fases abertas no desktop, lembradas entre visitas. Fica no board (não em cada coluna) para que uma
  // coluna não sobrescreva a escolha da outra no armazenamento.
  const { open: openPhases, toggle: togglePhase } = useOpenPhases('ed:funil-abertas:desktop')
  // Funil montado DINAMICAMENTE: faixas = valores DISTINTOS de `grupo` (ordem da menor posicao, pois
  // cols já vem ordenado por posicao); grupo null → "Sem grupo". Nada hardcoded → grupo novo ganha faixa.
  const funnelGroups = useMemo(() => {
    const map = new Map<string, typeof cols>()
    for (const c of cols) {
      const g = (c.grupo && c.grupo.trim()) || 'Sem grupo'
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(c)
    }
    return Array.from(map.entries()).map(([name, columns]) => ({ name, columns }))
  }, [cols])
  const wonStatus = useMemo(() => wonSlug(initialStages) as LeadStatus, [initialStages])
  // Alvos de "Mover para" no card = fases REAIS (renomeadas/novas refletem), não ALL_COLUMNS fixo.
  const moveTargets = useMemo(() => cols.map(c => ({ key: c.key, label: c.label })), [cols])

  const showToast = (message: string, type: 'success' | 'error' = 'success') => {
    setToast({ message, type })
    setTimeout(() => setToast(null), 4000)
  }

  // "Equipe e Comissões" (config de vendedores/remuneração) saiu do Comercial → Administração › Remuneração
  // (ORG-COMP-001). O Comercial foca na operação de leads (funil/contatos/métricas).

  // Deep-link vindo do Hall: /comercial?lead=<id> abre o lead no funil.
  const tabHandled = useRef(false)
  const leadHandled = useRef(false)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    // tab: aplica UMA vez (no mount), independente dos leads.
    if (!tabHandled.current) {
      tabHandled.current = true
      const tabParam = params.get('tab')
      // Visão Geral e Métricas viraram Resultados: links antigos (?tab=visao_geral|metricas) caem lá.
      const legacy: Record<string, Tab> = { visao_geral: 'resultados', metricas: 'resultados' }
      const allowedTabs = ['followup', 'funil', 'contatos', 'resultados']
      const resolved = tabParam ? legacy[tabParam] ?? tabParam : null
      if (resolved && allowedTabs.includes(resolved)) setTab(resolved as Tab)
    }
    // lead: precisa da LISTA carregada. M16: depende de `leads` → abre assim que o id existir (uma vez só).
    if (!leadHandled.current) {
      const leadId = params.get('lead')
      if (!leadId) { leadHandled.current = true }
      else {
        const lead = leads.find(l => l.id === leadId)
        if (lead) { leadHandled.current = true; setTab('funil'); setSelectedLead(lead) }
        // não achou ainda → mantém leadHandled=false e re-tenta quando `leads` mudar
      }
    }

  }, [leads])

  // IPAD-FUNNEL-001 — drag consciente de TOUCH. Desktop (mouse): PointerSensor distance 8, INALTERADO.
  // Touch/iPad: só arrasta no "Modo Organizar" e, mesmo assim, com delay (segurar) — escorregar o dedo ROLA,
  // nunca move um lead por acidente. useSensor é sempre chamado (regra de hooks); a ativação é condicional
  // (useSensors filtra nulls → sem sensor = sem drag). A lógica de movimento (handleDragEnd/moveLead) não muda.
  const isTouch = useIsTouchDevice()
  const [organizeMode, setOrganizeMode] = useState(false)
  const pointerSensor = useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 8 } })
  const sensors = useSensors(
    !isTouch ? pointerSensor : null,
    isTouch && organizeMode ? touchSensor : null,
  )
  // Mobile NÃO usa drag (rolar não pode agarrar card): mover é pelo seletor de fase no LeadDiary.

  // Funil filtrado pelo período (última atividade = updated_at; senão created_at). "Tudo" mostra tudo.
  // Contadores das colunas, totais R$/US$ e o resumo do funil derivam daqui → recalculam sozinhos.
  const filteredLeads = useMemo(
    () => leads.filter(l => inPeriodByActivity(funnelRange, l.updated_at, l.created_at)),
    [leads, funnelRange],
  )

  const handleDragStart = (e: DragStartEvent) => setActiveId(e.active.id as string)

  // Executa o movimento de fato: otimista → persiste via moveLead (que dispara o won-flow/comissão
  // ao ir pra is_won) → rollback+toast se falhar. planoId só é usado no fechamento.
  const doMove = useCallback(async (lead: Lead, newStatus: LeadStatus, planoId: string | null = null, customWeeklyUsd: number | null = null, veioPorIndicacao = false, cadence: BillingCadence = SEMANAL, planoRotulo: string | null = null): Promise<boolean> => {
    if (lead.status === newStatus) return true
    const prevStatus = lead.status
    const prevStage = lead.stage_changed_at
    const nowIso = new Date().toISOString()
    setLeads(prev => prev.map(l => l.id === lead.id ? { ...l, status: newStatus, stage_changed_at: nowIso } : l))   // otimista
    const res = await moveLeadAction(lead, newStatus, planoId, customWeeklyUsd, veioPorIndicacao, cadence, planoRotulo)   // servidor: can(commercial,edit) + won-flow/comissão
    if (!res.ok) {
      setLeads(prev => prev.map(l => l.id === lead.id ? { ...l, status: prevStatus, stage_changed_at: prevStage } : l))   // rollback
      showToast(`Não foi possível mover o lead: ${res.error}`, 'error')
      return false
    }
    for (const n of res.notes) showToast(n.message, n.type)
    // Mover para a Lixeira = EXCLUIR (soft delete: só deleted_at, a fase não muda no banco). Sem isto o card
    // ficava parado na coluna Lixeira até recarregar e o Follow-up seguia mostrando o lead na fase antiga.
    if (newStatus === 'lixeira') {
      setLeads(prev => prev.filter(l => l.id !== lead.id))
      setSelectedLead(cur => (cur?.id === lead.id ? null : cur))
      router.refresh()
    }
    return true

  }, [router])

  // Choke point de TODO movimento (drag, tap, diário). Ao FECHAR (is_won) pelo funil, intercepta
  // e pede o PLANO antes de criar a venda (Fase 2A). Demais fases movem direto. (Agente = caminho à parte.)
  const moveLeadToStatus = useCallback(async (lead: Lead, newStatus: LeadStatus): Promise<boolean> => {
    if (lead.status === newStatus) return true
    if (newStatus === wonStatus && lead.status !== wonStatus) {
      setPendingWon(lead)   // abre o modal de plano; o move real acontece no confirmWon
      return false
    }
    return doMove(lead, newStatus)
  }, [wonStatus, doMove])

  // Confirma o fechamento com o plano escolhido → cria a venda pelo % do plano e fecha o diário.
  const confirmWon = useCallback(async (planoId: string | null, customWeeklyUsd: number | null = null, veioPorIndicacao = false, cadence: BillingCadence = SEMANAL, planoRotulo: string | null = null) => {
    const lead = pendingWon
    setPendingWon(null)
    if (!lead) return
    await doMove(lead, wonStatus, planoId, customWeeklyUsd, veioPorIndicacao, cadence, planoRotulo)
    setSelectedLead(null)
  }, [pendingWon, wonStatus, doMove])

  // Registra um contato com o lead em lead_interactions (fundação do relatório de
  // engajamento). atendeu/mensagem = engajou; nao_atendeu NÃO conta como engajado.
  const logInteraction = useCallback(async (lead: Lead, type: string) => {
    // Servidor: can(commercial,edit) + interação + score/marco (mesma regra, agora enforçada).
    const res = await addLeadInteractionAction({ leadId: lead.id, type, currentScore: lead.score ?? 0 })
    if (!res.ok) { showToast(`Não foi possível registrar o contato: ${res.error}`, 'error'); return }
    const nowIso = new Date().toISOString()
    setLeads(prev => prev.map(l => l.id === lead.id ? { ...l, score: res.newScore, last_contact_at: nowIso } : l))
    showToast(`Contato registrado: ${type === 'atendeu' ? 'Atendeu' : type === 'mensagem' ? 'Mensagem' : 'Não atendeu'}.`)
    // O toque continua gravando como sempre (score + marco "interagiu"); o formulário só acrescenta o
    // próximo passo. Mensagem não tem resultado conhecido ainda → abre só com WhatsApp marcado.
    const initial: { contactAction: ContactAction; lastAction?: LastAction } =
      type === 'atendeu' ? { contactAction: 'ligacao', lastAction: 'ligacao_conversou' }
      : type === 'nao_atendeu' ? { contactAction: 'ligacao', lastAction: 'ligacao_nao_atendeu' }
      : { contactAction: 'whatsapp' }
    setSituationFor({ lead: { ...lead, score: res.newScore, last_contact_at: nowIso }, initial })
  }, [])

  const handleDragEnd = useCallback(async (e: DragEndEvent) => {
    setActiveId(null)
    const { active, over } = e
    if (!over) return
    const leadId = active.id as string
    const overId = over.id as string
    // "over" pode ser a coluna (droppable) ou outro card (soltou sobre um card).
    const newStatus = cols.find(c => c.key === overId)?.key
      ?? leads.find(l => l.id === overId)?.status
    if (!newStatus) return
    const lead = leads.find(l => l.id === leadId)
    if (!lead) return
    await moveLeadToStatus(lead, newStatus)
  }, [leads, cols, moveLeadToStatus])

  // Guard por id (idempotente): o lead novo chega por DOIS caminhos — este callback otimista (onCreated) E o eco
  // do realtime (useRealtimeRows). Sem o guard, quando o realtime chega ANTES, o prepend abaixo duplicava o card
  // (mesmo lead, mesmo id) — 1 linha no banco, 2 cards na tela. Mesmo padrão de dedupe do useRealtimeRows. (LEAD-DUPLICATE-001)
  const handleLeadCreated = (lead: Lead) => setLeads(prev => (prev.some(l => l.id === lead.id) ? prev : [lead, ...prev]))
  const handleLeadUpdated = (lead: Lead) => setLeads(prev => prev.map(l => l.id === lead.id ? lead : l))

  const activeLead = activeId ? leads.find(l => l.id === activeId) : null

  // Vínculos da tarefa (leads fora da lixeira + clientes) montados AQUI, a partir do estado vivo — antes vinham
  // prontos do servidor, repetindo nome/telefone de todo lead no HTML da página (e envelheciam até recarregar).
  const linkOptions = useMemo<LinkOption[]>(() => [
    ...leads.filter(l => l.status !== 'lixeira')
      .map(l => ({ type: 'lead' as const, id: l.id, name: l.name, phone: l.phone, detail: l.company })),
    ...clients.map(c => ({ type: 'client' as const, id: c.id, name: c.name, phone: c.phone, detail: c.company })),
  ], [leads, clients])

  return (
    // CELULAR (MOBILE-COMERCIAL-001): a página inteira rola no <main> — título e "Novo Lead" saem de cena e as
    // abas ficam presas no topo. Antes o cabeçalho era fixo e cada aba rolava por dentro: título + botão de
    // largura total + abas + barra da aba comiam ~2/3 da tela e a lista ficava espremida no terço de baixo.
    // DESKTOP (lg+) segue igual: altura cheia, cabeçalho fixo e cada aba com rolagem própria.
    <div className="flex flex-col min-h-full lg:h-full bg-bento-bg relative font-body">
      {/* Header */}
      <div className="flex-none bg-bento-bg">
        <div className="flex items-center justify-between gap-2 px-4 sm:px-6 pt-3 sm:pt-4 pb-2 sm:pb-3">
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
            <h1 className="font-display font-bold text-bento-text text-lg tracking-tight">Comercial</h1>
            {/* Contagem só onde ela descreve a lista na tela (Funil filtrado pelo período). Contatos tem o seu. */}
            {tab === 'funil' && (
              <span className="font-tech text-xs text-bento-muted font-medium tabular-nums">{filteredLeads.length} leads</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setNewLeadOpen(true)}
              className="bento-btn flex items-center justify-center gap-2 px-3.5 sm:px-4 py-2 min-h-[40px] sm:min-h-[44px] rounded-btn text-sm font-semibold"
            >
              <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Novo Lead
            </button>
          </div>
        </div>

      </div>

      {/* Abas: no celular ficam presas no topo enquanto a lista rola por baixo. Só elas — os filtros do Funil
          rolam junto com a lista (presos, somavam ~230 px fixos na tela). */}
      <div className="sticky top-0 z-20 lg:static flex-none bg-bento-bg">
        {/* Tabs - Draggable */}
        <div className="px-2 sm:px-6">
          <DraggableTabs tabs={TABS} activeTab={tab} onTabChange={(key) => setTab(key as Tab)} sectionKey="comercial" />
        </div>
      </div>

      <div className="flex-none bg-bento-bg border-b border-bento-border">

        {/* Filtro de período do Funil (só nesta aba). Padrão "Tudo". Mobile: chips rolam, sem overflow. */}
        {tab === 'funil' && (
          <div className="px-4 sm:px-6 pt-2 pb-3 flex items-center gap-3 flex-wrap">
            <PeriodChips range={funnelRange} onChange={setFunnelRange} />
            <span className="font-tech text-[11px] text-bento-muted whitespace-nowrap hidden sm:inline">
              Período: <span className="text-bento-text font-semibold">{funnelRange.label}</span>
            </span>
            {/* Modo Organizar — SÓ em touch (IPAD-FUNNEL-001). Fora dele, no iPad o funil é rolagem segura. */}
            {isTouch && (
              <button
                type="button"
                onClick={() => setOrganizeMode(v => !v)}
                aria-pressed={organizeMode}
                className={cn(
                  'ml-auto inline-flex items-center gap-1.5 px-3 min-h-[44px] rounded-btn text-sm font-medium border transition-colors',
                  organizeMode ? 'border-lime bg-lime/15 text-lime-fg' : 'border-bento-border text-bento-dim hover:text-bento-text',
                )}
              >
                {organizeMode ? <Check className="w-4 h-4" /> : <GripVertical className="w-4 h-4" />}
                {organizeMode ? 'Concluir' : 'Organizar'}
              </button>
            )}
          </div>
        )}

        {/* Banner discreto do Modo Organizar (Part 7) — só touch + modo ativo. */}
        {tab === 'funil' && isTouch && organizeMode && (
          <div className="px-4 sm:px-6 pb-3">
            <div className="flex items-center gap-2 rounded-btn border border-lime/40 bg-lime/10 px-3 py-2 text-[13px] text-bento-text">
              <GripVertical className="w-4 h-4 text-lime-fg shrink-0" />
              <span className="flex-1 min-w-0">Modo organizar ativo — segure e arraste um lead para mover.</span>
              <button type="button" onClick={() => setOrganizeMode(false)} className="text-xs font-semibold text-lime-fg shrink-0 min-h-[44px] px-2">Concluir</button>
            </div>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 lg:overflow-hidden">
        {/* Funil — DESKTOP: tiers horizontais (esq→dir) com caixas colapsáveis */}
        {tab === 'funil' && isDesktop && (
          <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
            <div className="h-full flex flex-col bg-bento-bg">
              {/* Rola na VERTICAL (alcança as fases empilhadas quando uma expande) e na HORIZONTAL
                  (colunas). flex-1 já limita a altura (dentro do flex-col h-full) → o overflow-y rola aqui. */}
              <div className="flex-1 overflow-x-auto overflow-y-auto overscroll-y-contain p-4 sm:p-5">
                <div className="flex items-stretch gap-4 min-w-max h-full">
                  {funnelGroups.map(g => (
                    <div key={g.name} className="flex flex-col gap-2 self-start">
                      {/* Faixa/cabeçalho do grupo (nome atual) */}
                      <div className="px-2.5 py-1 rounded-md bg-bento-panel border border-bento-border">
                        <span className="font-tech text-[10px] uppercase tracking-[0.14em] text-bento-dim truncate">{g.name}</span>
                      </div>
                      <div className="flex flex-col gap-3">
                        {g.columns.map(col => (
                          <KanbanColumn
                            key={col.key}
                            column={col}
                            leads={sortByStageEntry(filteredLeads.filter(l => l.status === col.key))}
                            collapsed={!openPhases.has(col.key)}
                            onToggle={() => togglePhase(col.key)}
                            moveTargets={moveTargets}
                            onMove={moveLeadToStatus}
                            onOpenDiary={setSelectedLead}
                            onLog={logInteraction}
                            userId={currentUser.id}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <FunnelSummary leads={filteredLeads} allLeads={leads} closed={closedSlugs} />
            </div>
            <DragOverlay>
              {activeLead ? <LeadCard lead={activeLead} isDragging /> : null}
            </DragOverlay>
          </DndContext>
        )}

        {/* Funil — MOBILE: seletor de fase (dropdown) + cards da fase escolhida. SEM drag: tocar no
            card abre o LeadDiary, que move pela MESMA função (e dispara a comissão igual ao desktop). */}
        {tab === 'funil' && !isDesktop && (
          /* Rola ATÉ O FIM: scroll vertical explícito + folga inferior (clear da BottomNav/safe-area). */
          <div className="p-3 pb-[max(2rem,env(safe-area-inset-bottom))] bg-bento-bg">
            <PhaseSelectorMobile columns={cols} leads={filteredLeads} onOpenDiary={setSelectedLead} />
          </div>
        )}

        {/* Follow-up rola por conta própria — o pai é overflow-hidden (senão a lista fica cortada).
            Fica SEMPRE montado (só escondido fora da aba) → ir ao Funil e voltar preserva filtro, busca e
            lead aberto, em vez de recarregar a aba do zero. */}
        <div hidden={tab !== 'followup'} className="lg:h-full lg:overflow-y-auto lg:overscroll-contain bg-bento-bg">
          <MesaClient
            {...followUp}
            linkOptions={linkOptions}
            currentUser={currentUser}
            onOpenLead={(leadId) => {
              const lead = leads.find(l => l.id === leadId)
              if (lead) setSelectedLead(lead)
            }}
          />
        </div>
        {tab === 'contatos'     && <ContatosTab leads={leads} clients={clients} columns={cols} onOpenLead={setSelectedLead} onClientUpdated={c => setClients(prev => prev.map(x => x.id === c.id ? c : x))} />}
        {tab === 'resultados'   && <ResultadosTab />}
      </div>

      {/* Modals */}
      {newLeadOpen && (
        <LeadModal
          onClose={() => setNewLeadOpen(false)}
          onCreated={handleLeadCreated}
          currentUser={currentUser}
          stages={liveStages}
          clients={clients}
        />
      )}

      {selectedLead && (
        <LeadDiary
          lead={selectedLead}
          onClose={() => setSelectedLead(null)}
          onUpdated={handleLeadUpdated}
          onMoveStage={(newStatus) => {
            const fresh = leads.find(l => l.id === selectedLead.id) ?? selectedLead
            return moveLeadToStatus(fresh, newStatus)
          }}
          onDeleted={(id) => { setLeads(prev => prev.filter(l => l.id !== id)); setSelectedLead(null); router.refresh() }}
          currentUser={currentUser}
          stages={initialStages}
        />
      )}

      {situationFor && (
        <SituationDrawer
          lead={{ id: situationFor.lead.id, name: situationFor.lead.name, status: situationFor.lead.status }}
          initial={situationFor.initial}
          contactAlreadyLogged
          onClose={() => setSituationFor(null)}
          onSkip={() => setSituationFor(null)}
          onSaved={({ nextTask, patch }) => {
            const id = situationFor.lead.id
            setLeads(prev => prev.map(l => l.id === id ? { ...l, ...(patch as Partial<Lead>) } : l))
            if (nextTask) {
              // Mesmo comportamento do Follow-up: a tarefa nova tenta entrar no Google Agenda.
              fetch('/api/tasks/calendar-sync', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ taskId: (nextTask as { id?: string }).id }), keepalive: true,
              }).catch(() => showToast('A ação foi salva, mas o Google Agenda não sincronizou.', 'error'))
            }
            showToast(nextTask ? 'Próxima ação organizada.' : 'Situação registrada.')
            setSituationFor(null)
            // Igual ao Follow-up: relê do servidor (a tarefa nova entra no Follow-up mesmo se o realtime atrasar).
            router.refresh()
          }}
        />
      )}

      {/* Fechamento (Fase 2A): escolhe o plano → comissão pelo % do plano. Cancelar não fecha a venda. */}
      {pendingWon && (
        <WonPlanModal
          leadName={pendingWon.name}
          onConfirm={confirmWon}
          onCancel={() => setPendingWon(null)}
        />
      )}

      {/* Toast notification */}
      {toast && (
        <div className={`fixed bottom-6 right-6 z-[200] flex items-center gap-3 px-4 py-3 rounded-xl border shadow-card-hover animate-slide-up ${
          toast.type === 'success'
            ? 'bg-emerald-900/90 border-emerald-700/60 text-emerald-200'
            : 'bg-red-900/90 border-red-700/60 text-red-200'
        }`}>
          {toast.type === 'success' ? (
            <svg className="w-4 h-4 text-emerald-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          ) : (
            <svg className="w-4 h-4 text-red-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          )}
          <span className="text-sm font-medium">{toast.message}</span>
          <button onClick={() => setToast(null)} className="ml-1 opacity-60 hover:opacity-100 transition-opacity">
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
    </div>
  )
}
