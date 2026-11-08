'use client'

import { useEffect, useState } from 'react'
import { Trophy, Check } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useActiveTeamId } from '@/components/auth/RoleProvider'
import { cn } from '@/lib/utils'
import { usd } from '@/lib/format'
import { Portal } from '@/components/ui/Portal'
import { chargesInFirstMonth, cadenceLabel, type BillingCadence } from '@/lib/commission/billing'
import { useDialog } from '@/components/ui/useDialog'

interface PlanRow { id: string; nome: string; valor_semanal: number; comissao_percentual: number | null }

const CUSTOM = 'personalizado'

// O valor digitado é o de CADA COBRANÇA: é o que o motor cobra em cada vencimento e a base da comissão.
const CADENCES: { key: string; label: string; per: string; cadence: BillingCadence }[] = [
  { key: 'semanal', label: 'Semanal', per: 'por semana', cadence: { every: 1, unit: 'semana' } },
  { key: 'mensal', label: 'Mensal', per: 'por mês', cadence: { every: 1, unit: 'mes' } },
  { key: 'quinzenal', label: 'Quinzenal', per: 'por quinzena', cadence: { every: 2, unit: 'semana' } },
  { key: 'trimestral', label: '3 meses', per: 'a cada 3 meses', cadence: { every: 3, unit: 'mes' } },
]

// Modal de fechamento: plano, valor da venda, como o cliente paga e origem. Nada vem pré-preenchido.
// onConfirm(planoId | null, valorAvulso | null, ...): só fica ligado ao catálogo (planoId) quando o valor é
// IGUAL ao do plano. Com valor diferente vai como AVULSO (PLANO-AVULSO-001): plano_id null + plan_weekly =
// valor, porque resolveClientPlan e a tela de Clientes dão preferência ao preço do catálogo quando há
// plano_id — ligar ao plano cobraria o valor de tabela. O nome do plano vendido segue em `planoRotulo`.
// onCancel: NÃO fecha a venda.
export function WonPlanModal({ leadName, onConfirm, onCancel }: {
  leadName: string
  onConfirm: (planoId: string | null, customValueUsd: number | null, veioPorIndicacao: boolean, cadence: BillingCadence, planoRotulo: string) => void
  onCancel: () => void
}) {
  const teamId = useActiveTeamId()
  const supabase = createClient()
  const [plans, setPlans] = useState<PlanRow[]>([])
  const [selected, setSelected] = useState<string | null>(null)   // id do plano ou CUSTOM
  const [value, setValue] = useState('')
  const [cadenceKey, setCadenceKey] = useState('semanal')
  const [indicacao, setIndicacao] = useState(false)    // veio por indicação (só marca a origem do lead)
  const [pct, setPct] = useState(20)                   // % do catálogo, só p/ mostrar a comissão prevista
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    ;(async () => {
      // Só a EQUIPE ATIVA: a RLS devolve planos de todas as equipes do usuário, e o servidor ignora (em silêncio)
      // plano de outra equipe — a venda fecharia no plano padrão, com valor diferente do escolhido aqui.
      let planQuery = supabase.from('plans').select('id, nome, valor_semanal, comissao_percentual').eq('ativo', true)
      if (teamId) planQuery = planQuery.eq('team_id', teamId)
      const { data: pl } = await planQuery.order('ordem')
      if (!alive) return
      const list = (pl ?? []) as PlanRow[]
      setPlans(list)
      // % padrão do catálogo (todos os planos usam o mesmo hoje): só para o preview da comissão.
      const catalogoPct = list.map(x => Number(x.comissao_percentual)).find(x => Number.isFinite(x) && x > 0)
      if (catalogoPct) setPct(catalogoPct)
      setLoading(false)
    })()
    return () => { alive = false }
  }, [supabase, teamId])

  // ESC fecha, foco preso + retornado ao abridor, scroll-lock — via useDialog.
  const { ref, dialogProps } = useDialog(onCancel)

  const cadence = CADENCES.find(c => c.key === cadenceKey) ?? CADENCES[0]
  const num = Math.round(Number(value.replace(',', '.')) * 100) / 100
  const valueOk = Number.isFinite(num) && num > 0
  const podeConfirmar = !!selected && valueOk
  const parcelas = chargesInFirstMonth(new Date().toISOString().slice(0, 10), new Date().getDay(), cadence.cadence)

  const confirm = () => {
    if (busy || !podeConfirmar) return
    setBusy(true)
    const plan = plans.find(p => p.id === selected)
    const rotulo = plan ? `Plano ${plan.nome}` : 'Personalizado'
    if (plan && Number(plan.valor_semanal) === num) onConfirm(plan.id, null, indicacao, cadence.cadence, rotulo)
    else onConfirm(null, num, indicacao, cadence.cadence, rotulo)
  }

  const options = [...plans.map(p => ({ key: p.id, label: `Plano ${p.nome}` })), { key: CUSTOM, label: 'Personalizado' }]

  return (
    <Portal>
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center z-[300] p-0 sm:p-4"
      onClick={onCancel}>
      <div ref={ref} {...dialogProps} aria-labelledby="won-plan-title" className="bento-fx rounded-t-frame sm:rounded-frame shadow-card-hover w-full sm:max-w-lg max-h-[92dvh] flex flex-col overflow-hidden animate-slide-up"
        onClick={e => e.stopPropagation()}>
        <div className="flex shrink-0 items-center gap-2 p-5 border-b border-bento-border">
          <Trophy className="w-5 h-5 text-lime-fg shrink-0" />
          <div className="min-w-0">
            <h2 id="won-plan-title" className="font-display font-bold text-bento-text text-base truncate">Fechar venda — {leadName}</h2>
            <p className="text-xs text-bento-muted mt-0.5">Escolha o plano, o valor e como o cliente paga.</p>
          </div>
        </div>

        <div className="flex-1 min-h-0 p-5 overflow-y-auto overscroll-contain space-y-5">
          <div className="space-y-2">
            <p className="font-tech text-[10px] uppercase tracking-label text-bento-muted">Plano</p>
            {loading ? (
              <p className="text-sm text-bento-muted">Carregando planos...</p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {options.map(o => {
                  const on = selected === o.key
                  return (
                    <button key={o.key} type="button" onClick={() => setSelected(o.key)} aria-pressed={on}
                      className={cn('flex min-h-[52px] items-center justify-between gap-2 rounded-bento border p-3 text-left transition-colors',
                        on ? 'border-lime bg-lime/10' : 'border-bento-border hover:border-lime/60')}>
                      <span className="text-sm font-semibold text-bento-text">{o.label}</span>
                      <span className={cn('w-4 h-4 rounded-full border flex items-center justify-center flex-none',
                        on ? 'border-lime bg-lime' : 'border-bento-border')}>
                        {on && <Check className="w-3 h-3 text-lime-ink" />}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <label className="block">
            <span className="font-tech text-[10px] uppercase tracking-label text-bento-muted">Valor do plano (USD) — {cadence.per}</span>
            <input type="text" inputMode="decimal" value={value} onChange={e => setValue(e.target.value)}
              placeholder="Digite o valor"
              className="mt-2 w-full bg-bento-bg border border-bento-border rounded-btn px-3 py-2 text-sm text-bento-text placeholder:text-bento-muted focus:outline-none focus:border-lime" />
          </label>

          {/* CADÊNCIA DE COBRANÇA (BILLING-CADENCE-001) — de quanto em quanto tempo o cliente paga. Decide o
              calendário de vencimentos E em quantas parcelas a comissão do primeiro mês é dividida. */}
          <div className="space-y-2">
            <p className="font-tech text-[10px] uppercase tracking-label text-bento-muted">Como o cliente paga</p>
            <div className="grid grid-cols-2 min-[420px]:grid-cols-4 gap-1.5">
              {CADENCES.map(c => {
                const on = c.key === cadenceKey
                return (
                  <button key={c.key} type="button" onClick={() => setCadenceKey(c.key)} aria-pressed={on}
                    className={cn('min-h-[44px] rounded-btn border px-3 py-1.5 text-xs font-medium transition-colors',
                      on ? 'border-lime bg-lime/10 text-lime-fg' : 'border-bento-border text-bento-muted hover:border-lime/60')}>
                    {c.label}
                  </button>
                )
              })}
            </div>
            {valueOk && (
              <p className="font-tech text-[11px] text-bento-dim">
                {cadenceLabel(cadence.cadence)} · {usd(num)} por cobrança · comissão {pct}% do 1º mês em {parcelas} parcela(s) de {usd(Math.round(num * pct) / 100)}
              </p>
            )}
          </div>

          {/* ORIGEM: indicação (ORIGEM-INDICACAO-001). Só marca de onde o cliente veio — não muda plano,
              comissão, cobrança nem qualquer etapa do fechamento. */}
          <button type="button" onClick={() => setIndicacao(v => !v)} aria-pressed={indicacao}
            className={cn('flex w-full items-center gap-3 rounded-bento border p-3 text-left transition-colors',
              indicacao ? 'border-lime bg-lime/10' : 'border-bento-border hover:border-lime/60')}>
            <span className={cn('grid h-4 w-4 flex-none place-items-center rounded border',
              indicacao ? 'border-lime bg-lime' : 'border-bento-border')}>
              {indicacao && <Check className="h-3 w-3 text-lime-ink" />}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-bento-text">Veio por indicação</span>
              <span className="block font-tech text-[11px] text-bento-dim">Só registra a origem do lead. Não muda nada no fechamento.</span>
            </span>
          </button>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-bento-border px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <button type="button" onClick={onCancel} disabled={busy}
            className="px-4 py-2 rounded-btn text-sm font-medium text-bento-dim border border-bento-border hover:border-lime transition-colors disabled:opacity-50 min-h-[44px]">
            Cancelar
          </button>
          <button type="button" onClick={confirm} disabled={busy || loading || !podeConfirmar}
            className="bento-btn px-4 py-2 rounded-btn text-sm font-semibold disabled:opacity-50 min-h-[44px]">
            {busy ? 'Fechando…' : 'Fechar venda'}
          </button>
        </div>
      </div>
    </div>
    </Portal>
  )
}
