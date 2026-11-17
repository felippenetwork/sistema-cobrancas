'use client'

// Conexão WhatsApp — vários números por conta (migration 0046). Cada número tem nome editável;
// o principal é o das cobranças (lembretes, "Cobrar agora", confirmação de pagamento).

import { useState, useEffect, useCallback, useRef } from 'react'
import { Loader2, Wifi, WifiOff, RefreshCw, LogOut, Smartphone, QrCode, AlertTriangle, Pencil, Plus, Star, Trash2, Check, X } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import {
  adicionarNumeroAction, conectarAction, desconectarAction, reiniciarAction, verificarStatusAction,
  renomearNumeroAction, tornarPrincipalAction, removerNumeroAction,
} from './_actions/conexao'

type Conexao = {
  id:               string
  nome:             string
  principal:        boolean
  status:           'conectado' | 'desconectado' | 'conectando'
  numero_conectado: string | null
  device_name:      string | null
  qr_code:          string | null
  ultima_conexao:   string | null
  desconectado_em:  string | null
  rate_limitado:    boolean
  created_at:       string
}

const COLUNAS = 'id, nome, principal, status, numero_conectado, device_name, qr_code, ultima_conexao, desconectado_em, rate_limitado, created_at'

const ordenar = (l: Conexao[]) => [...l].sort((a, b) => Number(b.principal) - Number(a.principal) || a.created_at.localeCompare(b.created_at))

const BOTAO = 'flex items-center justify-center gap-1.5 rounded-md px-4 py-2 text-sm transition disabled:opacity-50'

export default function ConexaoPage() {
  const [numeros, setNumeros] = useState<Conexao[]>([])
  const [limite, setLimite]   = useState(1)
  const [loading, setLoading] = useState(true)
  const [erro, setErro]       = useState<string | null>(null)
  const [novo, setNovo]       = useState<string | null>(null) // nome do número sendo adicionado
  const [ocupado, setOcupado] = useState<string | null>(null)
  const recarregarRef = useRef<() => Promise<void>>(async () => {})

  /** Roda uma ação do servidor mostrando erro na tela (as de conexão lançam; as de cadastro devolvem { error }). */
  const executar = useCallback(async (chave: string, fn: () => Promise<void | { error: string | null }>) => {
    setErro(null)
    setOcupado(chave)
    try {
      const r = await fn()
      if (r && r.error) setErro(r.error)
      await recarregarRef.current()
    } catch (e) {
      setErro(e instanceof Error && e.message ? e.message : 'Não foi possível concluir. Tente de novo.')
    } finally {
      setOcupado(null)
    }
  }, [])

  // Sem worker ninguém varre a uazapi sozinho: enquanto um número está "conectando" (QR esperando
  // leitura), a tela reconsulta a uazapi a cada 6s para descobrir que o celular escaneou.
  const conectando = numeros.filter(n => n.status === 'conectando').map(n => n.id).join(',')
  useEffect(() => {
    if (!conectando) return
    const ids = conectando.split(',')
    const emAndamento = new Set<string>()
    const interval = setInterval(() => {
      for (const id of ids) {
        if (emAndamento.has(id)) continue
        emAndamento.add(id)
        verificarStatusAction(id).catch(() => {}).finally(() => emAndamento.delete(id))
      }
    }, 6_000)
    return () => clearInterval(interval)
  }, [conectando])

  useEffect(() => {
    const sb = createClient()
    let cleanup: (() => void) | undefined

    async function init() {
      const { data: { user } } = await sb.auth.getUser()
      if (!user) { setLoading(false); return }
      const { data: conta } = await sb.from('contas').select('id, limite_whatsapps').eq('owner_user_id', user.id).maybeSingle()
      if (!conta) { setLoading(false); return }
      setLimite(conta.limite_whatsapps)

      const carregar = async () => {
        const { data, error } = await sb.from('conexoes').select(COLUNAS).eq('conta_id', conta.id)
        if (!error && data) setNumeros(ordenar(data as Conexao[]))
      }
      recarregarRef.current = carregar
      await carregar()
      setLoading(false)

      const channel = sb
        .channel('conexao-live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'conexoes', filter: `conta_id=eq.${conta.id}` }, () => { void carregar() })
        .subscribe()
      const poll = setInterval(carregar, 3_000)
      cleanup = () => { sb.removeChannel(channel); clearInterval(poll) }
    }

    init()
    return () => cleanup?.()
  }, [])

  if (loading) return (
    <div className="flex min-h-[40vh] items-center justify-center">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  )

  const podeAdicionar = numeros.length < limite

  async function adicionar(e: React.FormEvent) {
    e.preventDefault()
    if (novo === null) return
    await executar('novo', async () => {
      const r = await adicionarNumeroAction(novo)
      if (!r.error) setNovo(null)
      return r
    })
  }

  return (
    <div className="p-6 md:p-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-foreground">Conexão WhatsApp</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="tabular-nums">{numeros.length}</span> de <span className="tabular-nums">{limite}</span> número{limite === 1 ? '' : 's'} do seu plano.
            {numeros.length > 1 && ' As cobranças saem pelo principal; disparos, agendamentos e robô pelo número que você escolher em cada um.'}
          </p>
        </div>
        {podeAdicionar && novo === null && (
          <button onClick={() => setNovo(numeros.length ? '' : 'WhatsApp')}
            className={`${BOTAO} bg-primary font-medium text-primary-foreground hover:opacity-90`}>
            <Plus className="h-4 w-4" /> Adicionar número
          </button>
        )}
      </div>

      {erro && <p role="alert" className="mb-4 max-w-3xl rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{erro}</p>}

      {novo !== null && (
        <form onSubmit={adicionar} className="mb-6 flex max-w-md flex-col gap-2 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <label htmlFor="novo-nome" className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-muted-foreground">Nome do número</label>
            <input id="novo-nome" value={novo} onChange={e => setNovo(e.target.value)} maxLength={40} required autoFocus
              placeholder="Ex.: Comercial, Cobrança, Loja 2"
              className="w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground outline-none focus-visible:border-primary" />
          </div>
          <div className="flex gap-2">
            <button type="submit" disabled={ocupado === 'novo'} className={`${BOTAO} bg-primary font-medium text-primary-foreground hover:opacity-90`}>
              {ocupado === 'novo' && <Loader2 className="h-4 w-4 animate-spin" />} Adicionar
            </button>
            <button type="button" onClick={() => setNovo(null)} className={`${BOTAO} border border-border text-muted-foreground hover:text-foreground`}>Cancelar</button>
          </div>
        </form>
      )}

      {numeros.length === 0 && novo === null ? (
        <div className="max-w-sm rounded-lg border border-dashed border-border p-8 text-center">
          <QrCode className="mx-auto h-10 w-10 text-muted-foreground/30" />
          <p className="mt-3 text-sm font-medium text-foreground">Nenhum número conectado</p>
          <p className="mt-1 text-xs text-muted-foreground">Adicione um número e leia o QR Code com o WhatsApp do celular.</p>
          <button onClick={() => setNovo('WhatsApp')} className={`${BOTAO} mx-auto mt-4 bg-primary font-medium text-primary-foreground hover:opacity-90`}>
            <Plus className="h-4 w-4" /> Adicionar número
          </button>
        </div>
      ) : (
        <div className="grid max-w-5xl gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {numeros.map(n => (
            <CartaoNumero key={n.id} n={n} varios={numeros.length > 1} ocupado={ocupado} executar={executar} />
          ))}
        </div>
      )}
    </div>
  )
}

function CartaoNumero({ n, varios, ocupado, executar }: {
  n: Conexao
  varios: boolean
  ocupado: string | null
  executar: (chave: string, fn: () => Promise<void | { error: string | null }>) => Promise<void>
}) {
  const [editando, setEditando] = useState(false)
  const [nome, setNome] = useState(n.nome)
  const pendente = ocupado?.startsWith(n.id) ?? false
  const status = n.status

  async function salvarNome(e: React.FormEvent) {
    e.preventDefault()
    await executar(`${n.id}-nome`, async () => {
      const r = await renomearNumeroAction(n.id, nome)
      if (!r.error) setEditando(false)
      return r
    })
  }

  return (
    <div className="rounded-lg border border-border bg-card">
      {/* ── Header: nome editável + status ── */}
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        {editando ? (
          <form onSubmit={salvarNome} className="flex min-w-0 flex-1 items-center gap-1">
            <input value={nome} onChange={e => setNome(e.target.value)} maxLength={40} required autoFocus aria-label="Nome do número"
              className="min-w-0 flex-1 rounded-md border border-border bg-input px-2 py-1 text-sm text-foreground outline-none focus-visible:border-primary" />
            <button type="submit" aria-label="Salvar nome" disabled={pendente} className="rounded-md p-1.5 text-primary hover:bg-accent disabled:opacity-50">
              {ocupado === `${n.id}-nome` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
            </button>
            <button type="button" aria-label="Cancelar" onClick={() => { setNome(n.nome); setEditando(false) }} className="rounded-md p-1.5 text-muted-foreground hover:bg-accent">
              <X className="h-4 w-4" />
            </button>
          </form>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-foreground">{n.nome}</span>
            <button onClick={() => { setNome(n.nome); setEditando(true) }} aria-label={`Renomear ${n.nome}`}
              className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
              <Pencil className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {!editando && (
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`h-2 w-2 rounded-full ${status === 'conectado' ? 'bg-success' : status === 'conectando' ? 'animate-pulse bg-warning' : 'bg-muted-foreground'}`} />
            <span className="text-[11px] text-muted-foreground">
              {status === 'conectado' ? 'Conectado' : status === 'conectando' ? 'Conectando…' : 'Desconectado'}
            </span>
          </div>
        )}
      </div>

      <div className="space-y-4 p-4">
        {/* Principal: o número das cobranças */}
        {n.principal ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Star className="h-3.5 w-3.5 fill-primary text-primary" aria-hidden />
            <span><span className="font-medium text-foreground">Principal</span> — envia os lembretes e as cobranças</span>
          </p>
        ) : (
          <button onClick={() => executar(`${n.id}-principal`, () => tornarPrincipalAction(n.id))} disabled={pendente}
            className="flex items-center gap-1.5 text-xs font-medium text-primary hover:underline disabled:opacity-50">
            {ocupado === `${n.id}-principal` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Star className="h-3.5 w-3.5" />}
            Usar para as cobranças
          </button>
        )}

        {/* Rate limit da uazapi — checagem limitada, não é "caiu" */}
        {n.rate_limitado && (
          <div className="flex items-start gap-2 rounded-md bg-warning-bg px-3 py-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-warning">Checagem temporariamente limitada</p>
              <p className="text-[11px] text-muted-foreground">
                Se você já conectou pelo celular, a sessão deve estar ativa mesmo assim. Aguarde alguns instantes e clique em Atualizar.
              </p>
            </div>
          </div>
        )}

        {status === 'conectado' && (
          <>
            <div className="flex items-center gap-2 rounded-md bg-success-bg px-3 py-2">
              <Smartphone className="h-4 w-4 shrink-0 text-success" />
              <div className="min-w-0 flex-1">
                <p className="text-[11px] text-muted-foreground">Número conectado</p>
                <p className="truncate text-sm font-semibold tabular-nums text-success">
                  {n.numero_conectado ? `+${n.numero_conectado}` : '—'}
                </p>
              </div>
            </div>
            {n.device_name && <p className="text-center text-xs text-muted-foreground">{n.device_name}</p>}
          </>
        )}

        {status === 'conectando' && (
          n.qr_code ? (
            <div className="flex flex-col items-center gap-3">
              <div className="rounded-lg bg-white p-2.5">
                <img src={n.qr_code} alt={`QR Code para conectar ${n.nome}`} width={190} height={190} />
              </div>
              <p className="text-center text-xs text-muted-foreground">
                WhatsApp <span className="font-medium text-foreground">→ Aparelhos conectados → Conectar aparelho</span>
              </p>
              <p className="text-center text-[11px] text-muted-foreground/60">O QR atualiza automaticamente caso expire.</p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-8">
              <Loader2 className="h-7 w-7 animate-spin text-muted-foreground" />
              <p className="text-sm text-muted-foreground">Gerando QR Code…</p>
            </div>
          )
        )}

        {status === 'desconectado' && (
          <div className="flex flex-col items-center gap-2 py-4">
            {n.numero_conectado ? (
              <>
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10">
                  <WifiOff className="h-6 w-6 text-destructive" />
                </div>
                <p className="text-sm font-medium text-foreground">Conexão encerrada</p>
                <p className="text-xs text-muted-foreground tabular-nums">+{n.numero_conectado}</p>
                {n.desconectado_em && (
                  <p className="mt-1 text-center text-xs text-muted-foreground">
                    Desconectado em{' '}
                    <span className="font-medium text-foreground tabular-nums">
                      {new Date(n.desconectado_em).toLocaleString('pt-BR', {
                        timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
                      })}
                    </span>
                  </p>
                )}
              </>
            ) : (
              <>
                <QrCode className="h-10 w-10 text-muted-foreground/30" />
                <p className="text-center text-xs text-muted-foreground">
                  Clique em <span className="font-medium text-foreground">Conectar</span> para gerar o QR Code e parear este WhatsApp.
                </p>
              </>
            )}
          </div>
        )}

        <div className="flex gap-2 pt-1">
          {status === 'desconectado' ? (
            <button disabled={pendente} onClick={() => executar(`${n.id}-conectar`, () => conectarAction(n.id))}
              className={`${BOTAO} flex-1 bg-primary font-medium text-primary-foreground hover:opacity-90`}>
              {ocupado === `${n.id}-conectar` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wifi className="h-4 w-4" />}
              {n.numero_conectado ? 'Reconectar' : 'Conectar'}
            </button>
          ) : (
            <>
              <button disabled={pendente} onClick={() => executar(`${n.id}-atualizar`, () => reiniciarAction(n.id))}
                className={`${BOTAO} flex-1 border border-border bg-transparent text-foreground hover:bg-accent`}>
                {ocupado === `${n.id}-atualizar` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                Atualizar
              </button>
              <button disabled={pendente}
                onClick={() => confirm(`Desconectar "${n.nome}"? O que sai por ele para até você conectar de novo.`) && executar(`${n.id}-desconectar`, () => desconectarAction(n.id))}
                className={`${BOTAO} border border-destructive/40 font-medium text-destructive hover:bg-destructive/10`}>
                {ocupado === `${n.id}-desconectar` ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogOut className="h-4 w-4" />}
                Desconectar
              </button>
            </>
          )}
          {varios && (
            <button disabled={pendente} aria-label={`Remover ${n.nome}`} title="Remover número"
              onClick={() => confirm(`Remover "${n.nome}" da conta? O WhatsApp é desconectado e as automações do robô presas a ele são desligadas.`) && executar(`${n.id}-remover`, () => removerNumeroAction(n.id))}
              className="flex items-center justify-center rounded-md border border-border px-2.5 text-muted-foreground transition hover:border-destructive hover:text-destructive disabled:opacity-50">
              {ocupado === `${n.id}-remover` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
