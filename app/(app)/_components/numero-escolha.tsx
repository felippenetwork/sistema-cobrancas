'use client'

// Escolha de qual WhatsApp da conta executa a função (disparo, extração, agendamento, chatbot).
// Vários números por conta: migration 0046. Os números vêm do servidor (lib/whatsapp/conexoes.ts).

import Link from 'next/link'
import { Smartphone } from 'lucide-react'
import type { NumeroWhatsApp } from '@/lib/whatsapp/conexoes'

export const TODOS_OS_NUMEROS = 'todos'

const SITUACAO: Record<NumeroWhatsApp['status'], string> = {
  conectado: '',
  conectando: ' (conectando)',
  desconectado: ' (desconectado)',
}

/** "Comercial · +55 21 99999-0000" — o número só aparece depois que o celular conectou. */
export function rotuloNumero(n: NumeroWhatsApp): string {
  return `${n.nome}${n.numero ? ` · +${n.numero}` : ''}${n.principal ? ' · principal' : ''}${SITUACAO[n.status]}`
}

/** Número inicial de um formulário novo: o principal conectado, senão o primeiro conectado, senão o principal. */
export function numeroPadrao(numeros: NumeroWhatsApp[]): string {
  const conectados = numeros.filter(n => n.status === 'conectado')
  return (conectados.find(n => n.principal) ?? conectados[0] ?? numeros.find(n => n.principal) ?? numeros[0])?.id ?? ''
}

export function NumeroEscolha({ id, numeros, valor, onChange, rotulo = 'Por qual WhatsApp', ajuda, permitirTodos, name }: {
  id: string
  numeros: NumeroWhatsApp[]
  valor: string
  onChange: (id: string) => void
  rotulo?: string
  ajuda?: string
  /** Chatbot: opção "Todos os números" (valor TODOS_OS_NUMEROS). */
  permitirTodos?: boolean
  /** Nome do campo quando o formulário é enviado por FormData. */
  name?: string
}) {
  if (!numeros.length) {
    return (
      <div className="rounded-xl border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
        Nenhum WhatsApp na conta. <Link href="/conexao" className="font-medium text-primary hover:underline">Conecte um número</Link> primeiro.
      </div>
    )
  }

  const escolhido = numeros.find(n => n.id === valor)
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <Smartphone className="h-3.5 w-3.5" aria-hidden /> {rotulo}
      </label>
      <select id={id} name={name} value={valor} onChange={e => onChange(e.target.value)} required
        className="w-full rounded-xl border border-border bg-input px-3 py-2.5 text-sm text-foreground outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20">
        {!valor && <option value="">Escolha o número</option>}
        {permitirTodos && <option value={TODOS_OS_NUMEROS}>Todos os números</option>}
        {numeros.map(n => <option key={n.id} value={n.id}>{rotuloNumero(n)}</option>)}
      </select>
      {escolhido && escolhido.status !== 'conectado' ? (
        <p className="mt-1 text-xs text-warning">
          &ldquo;{escolhido.nome}&rdquo; não está conectado. <Link href="/conexao" className="font-medium underline">Conectar</Link>
        </p>
      ) : ajuda ? (
        <p className="mt-1 text-xs text-muted-foreground">{ajuda}</p>
      ) : null}
    </div>
  )
}
