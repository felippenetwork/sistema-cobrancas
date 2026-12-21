'use client'

import { useActionState, useEffect, useRef, useState, useTransition } from 'react'
import { X, Loader2, CheckCircle, AlertTriangle } from 'lucide-react'
import { baixarParcelaComConfirmacaoAction, renovarNoPainelDeNovoAction } from '../_actions/parcelas'
import { formatData } from '@/lib/utils/format'
import type { ResultadoRenovacao } from '@/lib/painel-iptv/renovar'

export type ModalPagamento = {
  parcelaId:         string
  cobrancaId:        string
  clienteNome:       string
  valor:             number
  createdAt:         string
  recorrente:        boolean
  proximoVencimento: string
  usuarioPainel:     string | null   // preenchido = pergunta quantos meses renovar no painel IPTV
}

const OPCOES_MESES = Array.from({ length: 12 }, (_, i) => i + 1)

const INPUT = 'w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-primary focus:ring-offset-1 focus:ring-offset-card'
const LABEL = 'block text-xs font-medium uppercase tracking-wide text-muted-foreground'

export function ConfirmarBaixaModal({
  modal,
  onClose,
  onSuccess,
}: {
  modal:      ModalPagamento
  onClose:    () => void
  onSuccess?: () => void
}) {
  const [state, formAction, isPending] = useActionState(baixarParcelaComConfirmacaoAction, { error: null })
  // Resultado da renovação no painel: o da baixa e, depois, o de cada "tentar de novo".
  const [painel, setPainel] = useState<ResultadoRenovacao | undefined>(undefined)
  const [tentando, startTentar] = useTransition()
  // Cada resposta da action é tratada uma vez só: com o modal aberto após a baixa, o pai re-renderiza
  // (onSuccess recarrega a cobrança, onClose é recriado) e o efeito rodaria de novo em loop.
  const tratado = useRef<typeof state | null>(null)

  useEffect(() => {
    if (!state.success || tratado.current === state) return
    tratado.current = state
    onSuccess?.()
    // Com renovação no painel, o modal fica aberto para mostrar o resultado.
    if (state.painel) setPainel(state.painel)
    else onClose()
  }, [state, onClose, onSuccess])

  function tentarDeNovo() {
    startTentar(async () => {
      try {
        setPainel(await renovarNoPainelDeNovoAction(modal.parcelaId))
      } catch (e: unknown) {
        console.error('[ConfirmarBaixaModal] renovarNoPainelDeNovo', e)
        setPainel({ ok: false, mensagem: 'Não deu para falar com o servidor. Tente de novo.', podeTentarDeNovo: true })
      }
    })
  }

  if (painel) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm" onClick={onClose}>
        <div className="relative w-full max-w-sm rounded-lg border border-border bg-card shadow-2xl" onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between border-b border-border px-6 py-4">
            <h2 className="text-base font-semibold text-foreground">Pagamento registrado</h2>
            <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-md p-1 text-muted-foreground transition hover:text-foreground">
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="space-y-3 px-6 py-5">
            <p className="text-sm text-muted-foreground">
              Painel IPTV · usuário <span className="font-mono text-foreground">{modal.usuarioPainel}</span>
            </p>
            <p
              role="status"
              className={`flex items-start gap-2 rounded-md px-3 py-2 text-sm ${painel.ok ? 'bg-success-bg text-success' : 'bg-warning/15 text-warning'}`}
            >
              {painel.ok
                ? <CheckCircle className="mt-0.5 h-4 w-4 shrink-0" />
                : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
              {painel.mensagem}
            </p>
          </div>
          <div className="flex items-center gap-3 border-t border-border px-6 py-4">
            {!painel.ok && painel.podeTentarDeNovo && (
              <button
                type="button"
                onClick={tentarDeNovo}
                disabled={tentando}
                className="flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
              >
                {tentando && <Loader2 className="h-4 w-4 animate-spin" />}
                {tentando ? 'Renovando...' : 'Tentar renovar de novo'}
              </button>
            )}
            <button type="button" onClick={onClose} className="rounded-md border border-border px-4 py-2 text-sm text-muted-foreground transition hover:text-foreground">
              Fechar
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-sm rounded-lg border border-border bg-card shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Cabeçalho */}
        <div className="flex items-center justify-between border-b border-border px-6 py-4">
          <h2 className="text-base font-semibold text-foreground">Confirmar Pagamento</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="rounded-md p-1 text-muted-foreground transition hover:text-foreground"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Corpo */}
        <form id="confirmar-baixa-form" action={formAction} className="space-y-4 px-6 py-5">
          <input type="hidden" name="parcela_id"  value={modal.parcelaId} />
          <input type="hidden" name="cobranca_id" value={modal.cobrancaId} />

          {/* Cliente — somente leitura */}
          <div className="space-y-1.5">
            <label className={LABEL}>Cliente</label>
            <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
              {modal.clienteNome}
            </p>
          </div>

          {/* Valor — editável, cascateia para próximos pagamentos */}
          <div className="space-y-1.5">
            <label className={LABEL}>Valor (R$)</label>
            <input
              type="number"
              name="valor"
              defaultValue={modal.valor.toFixed(2)}
              step="0.01"
              min="0.01"
              required
              className={INPUT}
            />
            {modal.recorrente && (
              <p className="text-xs text-muted-foreground">
                Alterar o valor atualiza todos os próximos pagamentos.
              </p>
            )}
          </div>

          {/* Data de registro — somente leitura */}
          <div className="space-y-1.5">
            <label className={LABEL}>Data de registro</label>
            <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
              {formatData(modal.createdAt)}
            </p>
          </div>

          {/* Próximo vencimento — editável (apenas recorrente) */}
          {modal.recorrente && (
            <div className="space-y-1.5">
              <label className={LABEL}>Próximo pagamento</label>
              <input
                type="date"
                name="proximo_vencimento"
                defaultValue={modal.proximoVencimento}
                required
                className={INPUT}
              />
            </div>
          )}

          {/* Renovação no painel IPTV — sempre pergunta, sem valor padrão */}
          {modal.usuarioPainel && (
            <div className="space-y-1.5">
              <label htmlFor="meses_painel" className={LABEL}>Renovar no painel IPTV</label>
              <select id="meses_painel" name="meses_painel" required defaultValue="" className={INPUT}>
                <option value="" disabled>Quantos meses?</option>
                {OPCOES_MESES.map(m => (
                  <option key={m} value={m}>{m} {m === 1 ? 'mês' : 'meses'}</option>
                ))}
                <option value="0">Não renovar agora</option>
              </select>
              <p className="text-xs text-muted-foreground">
                Usuário <span className="font-mono">{modal.usuarioPainel}</span>. Renova logo depois de registrar o pagamento.
              </p>
            </div>
          )}

          {state.error && (
            <p className="rounded-md bg-destructive-bg px-3 py-2 text-sm text-destructive">
              {state.error}
            </p>
          )}
        </form>

        {/* Rodapé */}
        <div className="flex items-center gap-3 border-t border-border px-6 py-4">
          <button
            type="submit"
            form="confirmar-baixa-form"
            disabled={isPending}
            className="flex items-center gap-2 rounded-md bg-success px-4 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {isPending ? 'Registrando...' : 'Confirmar pagamento'}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-4 py-2 text-sm text-muted-foreground transition hover:text-foreground"
          >
            Cancelar
          </button>
        </div>
      </div>
    </div>
  )
}
