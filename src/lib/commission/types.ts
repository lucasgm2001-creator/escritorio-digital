// Módulo de Comissão — tipos (Fase 1).
// Moeda base do sistema = USD. BRL é SÓ exibição (USD x cotação).
// Cada comissão (reunião / semana) guarda a cotação CONGELADA da data → histórico imutável.

export type DealStatus = 'em_andamento' | 'interrompido' | 'concluido'
// 'avulsa' = comissão lançada à mão (nome + valor), sem cliente nem semanas: 1 deal + 1 weekly_payment.
export type DealKind = 'sale' | 'upgrade' | 'renewal' | 'avulsa'

/** Configuração global da cotação USD->BRL (uma linha só no banco). */
export interface FxConfig {
  cotacaoManual: number | null
  cotacaoTravada: boolean
}

/** Salário fixo (USD) de um vendedor a partir de um mês. Aumento vale só pra frente. */
export interface SalaryPeriod {
  sellerId: string
  valorUsd: number
  effectiveFrom: string // 'YYYY-MM-DD' (1º dia do mês de vigência)
}

/** Reunião realizada (US$15). Conta no mês de metOn. */
export interface Meeting {
  id: string
  sellerId: string
  metOn: string         // 'YYYY-MM-DD' -> define o mês
  valorUsd: number      // 15
  cotacaoUsdBrl: number // congelada na data
}

/** Venda (contrato de comissão). US$100 em até `tetoSemanas` semanas de US$25. */
export interface Deal {
  id: string
  sellerId: string
  valorTotalUsd: number     // 100
  tetoSemanas: number       // 4
  valorPorSemanaUsd: number // 25 (= total / teto, congelado)
  status: DealStatus
  dataFechamento: string    // 'YYYY-MM-DD' (informativo; NÃO define o mês das semanas)
  kind: DealKind
  /**
   * Cliente DESATIVADO (status ≠ 'ativo'). Congela a projeção igual a uma venda interrompida: contrato
   * encerrado não gera mais semana, então projetar o que falta inventa dinheiro que não vem. Opcional
   * para não quebrar quem monta Deal sem a informação — a ausência significa "não sei", e aí vale só o
   * status da venda, que é o comportamento histórico.
   */
  clienteInativo?: boolean
}

/** Semana de uma venda RECEBIDA pelo cliente. Conta no mês de paidOn. */
export interface WeeklyPayment {
  id: string
  dealId: string
  numeroSemana: number
  valorUsd: number      // 25
  paidOn: string        // 'YYYY-MM-DD' -> define o mês
  cotacaoUsdBrl: number // congelada no recebimento
  kind: DealKind
}

/** Resultado do resumo mensal de um vendedor. */
export interface MonthlySummary {
  year: number
  month: number
  salaryUsd: number
  meetingsCount: number
  meetingsUsd: number
  weeksCount: number
  weeksUsd: number
  salesWeeksCount: number
  salesCommissionUsd: number
  upgradeBonusUsd: number
  renewalBonusUsd: number
  adhocUsd: number
  totalUsd: number
  // BRL (exibição): reuniões/semanas pela cotação CONGELADA; salário pela cotação vigente.
  rateUsed: number      // cotação usada p/ converter o salário (não-congelado)
  salaryBrl: number
  meetingsBrl: number
  weeksBrl: number
  salesCommissionBrl: number
  upgradeBonusBrl: number
  renewalBonusBrl: number
  adhocBrl: number
  totalBrl: number
}

/** Total de uma venda considerando o status. */
export interface DealTotal {
  dealId: string
  status: DealStatus
  semanasPagas: number
  semanasRestantes: number
  recebidoUsd: number
  projetadoRestanteUsd: number
  totalProjetadoUsd: number
  recebidoBrl: number
  congelado: boolean // true se interrompido/concluido (não projeta mais semanas)
}

/** Projeção do próximo dia 1º (o que cai no próximo pagamento). */
export interface NextPayout {
  proximoPagamento: string // 'YYYY-MM-DD' (próximo dia 1º)
  refYear: number
  refMonth: number
  summary: MonthlySummary
}

/** Venda + nome do cliente (só EXIBIÇÃO) — entrada da visão de "comissões pendentes". */
export interface DealWithClient extends Deal {
  clientName: string | null
}

/** Situação da venda na régua das primeiras `tetoSemanas` (4) semanas de comissão. */
export type PendingSituacao = 'pendente' | 'completo' | 'encerrado'

/** Uma venda (cliente) na visão de comissões pendentes. Deriva 100% do dealTotal — sem regra nova. */
export interface PendingClientLine {
  dealId: string
  clientName: string | null
  dataFechamento: string       // 'YYYY-MM-DD' (informativo)
  status: DealStatus
  situacao: PendingSituacao     // pendente = ainda faltam semanas; completo = 4/4; encerrado = congelado antes de completar
  semanasElegiveis: number      // tetoSemanas (as "4 primeiras")
  semanasPagas: number
  semanasPendentes: number
  comissaoPorSemanaUsd: number
  comissaoPagaUsd: number
  comissaoPendenteUsd: number   // = semanasPendentes × comissaoPorSemanaUsd (só em_andamento projeta)
  valorTotalUsd: number         // = tetoSemanas × comissaoPorSemanaUsd (o "valor" do plano de comissão)
  proximaSemana: number | null  // nº da próxima semana a receber (semanasPagas+1) se pendente; senão null
}

/** Resumo das comissões pendentes de um vendedor (agregado + linhas por cliente). */
export interface PendingCommissionResult {
  totalPendenteUsd: number       // quanto ainda falta receber no total (só das pendentes)
  totalPagoNasElegiveisUsd: number
  clientesPendentes: number
  clientesCompletos: number
  semanasPendentesTotais: number
  lines: PendingClientLine[]     // ordenado: pendentes (menos pagas 1º) → encerrados → completos
}
