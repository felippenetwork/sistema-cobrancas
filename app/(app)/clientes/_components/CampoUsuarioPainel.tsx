'use client'

import { useEffect, useState } from 'react'
import { usaPainelIptvAction } from '../_actions/clientes'

const INPUT = 'w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-primary focus:ring-offset-1 focus:ring-offset-card'
const LABEL = 'block text-xs font-medium uppercase tracking-wide text-muted-foreground'

// "Usuário no painel IPTV" — só aparece na conta que usa o painel. Enquanto não sabe, não renderiza
// o input: sem o campo no formulário, a action mantém o valor salvo (não apaga por engano).
export function CampoUsuarioPainel({ valorInicial }: { valorInicial?: string | null }) {
  const [usaPainel, setUsaPainel] = useState(false)

  useEffect(() => {
    let ativo = true
    usaPainelIptvAction()
      .then(v => { if (ativo) setUsaPainel(v) })
      .catch((e: unknown) => console.error('[CampoUsuarioPainel] usaPainelIptvAction', e))
    return () => { ativo = false }
  }, [])

  if (!usaPainel) return null

  return (
    <div className="space-y-1.5">
      <label htmlFor="usuario_painel" className={LABEL}>Usuário no painel IPTV</label>
      <input
        id="usuario_painel"
        type="text"
        name="usuario_painel"
        defaultValue={valorInicial ?? ''}
        placeholder="Login do cliente no painel"
        autoComplete="off"
        spellCheck={false}
        maxLength={60}
        className={INPUT}
      />
      <p className="text-xs text-muted-foreground">
        Preenchido: ao dar baixa, o sistema pergunta quantos meses renovar no painel. Vazio: o cliente não está no painel.
      </p>
    </div>
  )
}
