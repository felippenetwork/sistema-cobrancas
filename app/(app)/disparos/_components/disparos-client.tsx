'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Send, Plus, XCircle, CheckCircle, Clock, AlertCircle, Users, Loader2, Pause, Play, SkipForward, TrendingUp, FileBarChart, UserPlus, X, Pencil, RotateCcw, CalendarClock } from 'lucide-react'
import { normalizarCelular } from '@/lib/disparo/progressivo'
import { formatarCelular } from '@/lib/validations/celular'
import {
  criarCampanhaAction, adicionarDestinatariosAction, enviarCampanhaAction,
  cancelarCampanhaAction, pausarCampanhaAction, retomarCampanhaAction, destinatariosDoRascunhoAction,
  salvarListaRascunhoAction, reiniciarCampanhaAction, agendarCampanhaAction,
} from '../_actions'
import { dataSP, quotaDoDia } from '@/lib/disparo/progressivo'
import { ProgressivoForm } from './progressivo-form'
import { RelatorioPainel } from './relatorio-painel'
import { acoesLegadas, descreverAcao, lerAcoes } from '@/lib/disparo/acoes'
import { ModeloEscolha, type ModeloDisparo as Modelo } from './modelo-escolha'
import { FluxoEscolha, type FluxoDisparo } from './fluxo-escolha'
import { NumeroEscolha, numeroPadrao } from '../../_components/numero-escolha'
import type { NumeroWhatsApp } from '@/lib/whatsapp/conexoes'

type Cliente = { id: string; nome: string | null; sobrenome: string | null; celular: string }

type Campanha = {
  id: string
  nome: string
  status: string
  tipo: 'normal' | 'progressivo'
  total_destinatarios: number
  total_enviados: number
  total_falhas: number
  total_pulados: number
  agendado_para: string | null
  iniciado_em: string | null
  concluido_em: string | null
  criado_em: string
  janela_inicio: string | null
  janela_fim: string | null
  prog_inicio: number | null
  prog_maximo: number | null
  prog_dia: number
  prog_planejado_em: string | null
  registrar_enviados: boolean
  excluir_ja_enviados: boolean
  passos: unknown[] | null
  etiqueta_adicionar_nome: string | null
  etiqueta_remover_nome: string | null
  acoes: unknown
  conexao_id: string | null
  conexao_ids: string[] | null
  modelo_id: string | null
  fluxo_id: string | null
  modelos_wa: { nome: string; status: string } | null
}

type ItemAgenda = { hora: string; enviado: boolean; conexaoId: string | null }

const STATUS_CONFIG: Record<string, { label: string; icon: React.ReactNode; cls: string }> = {
  rascunho:  { label: 'Rascunho',  icon: <Clock className="h-3 w-3" />,                      cls: 'bg-muted text-muted-foreground' },
  agendada:  { label: 'Agendada',  icon: <Clock className="h-3 w-3" />,                      cls: 'bg-blue-500/15 text-blue-500' },
  enviando:  { label: 'Enviando',  icon: <Loader2 className="h-3 w-3 animate-spin" />,       cls: 'bg-amber-500/15 text-amber-500' },
  pausada:   { label: 'Pausada',   icon: <Pause className="h-3 w-3" />,                      cls: 'bg-muted text-muted-foreground' },
  concluida: { label: 'Concluída', icon: <CheckCircle className="h-3 w-3" />,                cls: 'bg-green-500/15 text-green-500' },
  cancelada: { label: 'Cancelada', icon: <AlertCircle className="h-3 w-3" />,               cls: 'bg-muted text-muted-foreground' },
}

const hhmm = (h: string | null) => (h ?? '').slice(0, 5)

/** "Dia 3 · 3 envios hoje (ciclo 1→20) · 09:00–18:00" */
function resumoProgressivo(c: Campanha): string {
  const ini = c.prog_inicio ?? 1
  const max = c.prog_maximo ?? ini
  const janela = `${hhmm(c.janela_inicio)}–${hhmm(c.janela_fim)}`
  if (c.prog_dia === 0) return `Começa com ${ini} por dia · ciclo ${ini}→${max} · ${janela}`
  const hoje = quotaDoDia(c.prog_dia - 1, ini, max)
  const porNumero = (c.conexao_ids?.length ?? 0) > 1 ? ' por número' : ''
  return `Dia ${c.prog_dia} · ${hoje} envio${hoje === 1 ? '' : 's'}${porNumero} no dia · ciclo ${ini}→${max} · ${janela}`
}

// ── Opções de registro (modo normal) ───────────────────────────────────────────

function OpcaoRegistro({ name, defaultChecked, titulo, descricao }: {
  name: string; defaultChecked?: boolean; titulo: string; descricao: string
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border px-4 py-3">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} className="mt-0.5 h-4 w-4 accent-primary" />
      <span>
        <span className="block text-sm font-medium text-foreground">{titulo}</span>
        <span className="block text-xs text-muted-foreground">{descricao}</span>
      </span>
    </label>
  )
}

// ── Agendamento (data e hora de Brasília) ─────────────────────────────────────

/** Dia e hora (São Paulo) de um instante, no formato dos campos date/time. */
function campoSP(d: Date): { data: string; hora: string } {
  return {
    data: d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }),
    hora: d.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }),
  }
}

/** Sugestão: daqui a uma hora, hora cheia. */
function sugestaoAgendamento(): { data: string; hora: string } {
  const em = new Date(Date.now() + 60 * 60_000)
  const { data, hora } = campoSP(em)
  return { data, hora: `${hora.slice(0, 2)}:00` }
}

const dataHoraSP = (iso: string) => new Date(iso).toLocaleString('pt-BR', {
  timeZone: 'America/Sao_Paulo', weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
})

// ── Modal novo disparo (bottom sheet no mobile) ───────────────────────────────

function ModalNovaCampanha({
  modelos,
  clientes,
  fluxos,
  numeros,
  rascunho,
  onFechar,
}: {
  modelos: Modelo[]
  clientes: Cliente[]
  fluxos: FluxoDisparo[]
  numeros: NumeroWhatsApp[]
  /** Disparo normal em rascunho (continuar de onde parou) ou pausado (editar): tudo preenchido, editável. */
  rascunho?: Campanha
  onFechar: () => void
}) {
  const [conexaoId, setConexaoId]       = useState(() => rascunho?.conexao_id ?? numeroPadrao(numeros))
  const editandoProgressivo = rascunho?.tipo === 'progressivo'
  const [step, setStep]                 = useState<'tipo' | 1 | 2 | 'progressivo'>(editandoProgressivo ? 'progressivo' : rascunho ? 1 : 'tipo')
  const [campanhaId, setCampanhaId]     = useState<string | null>(rascunho?.id ?? null)
  const [carregandoLista, setCarregandoLista] = useState(!!rascunho && !editandoProgressivo && rascunho.total_destinatarios > 0)
  const pausada = rascunho?.status === 'pausada'
  const agendada = rascunho?.status === 'agendada'
  const [quando, setQuando] = useState<'agora' | 'agendar'>(agendada ? 'agendar' : 'agora')
  const [agenda, setAgenda] = useState(() =>
    agendada && rascunho?.agendado_para && new Date(rascunho.agendado_para).getTime() > Date.now()
      ? campoSP(new Date(rascunho.agendado_para)) : sugestaoAgendamento())
  const [agendadoPara, setAgendadoPara] = useState<string | null>(null)
  const hojeSP = campoSP(new Date()).data
  const [processados, setProcessados] = useState(0)
  const [retomada, setRetomada]       = useState(false)
  const [criandoErr, setCriandoErr]     = useState<string | null>(null)
  const [criando, setCriando]           = useState(false)
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set())
  const [busca, setBusca]               = useState('')
  const [enviando, setEnviando]         = useState(false)
  const [enviada, setEnviada]           = useState(false)
  const [pulados, setPulados]           = useState(0)
  const [modeloId, setModeloId]         = useState(() =>
    rascunho?.modelo_id && modelos.some(m => m.id === rascunho.modelo_id) ? rascunho.modelo_id
      : modelos.length === 1 ? modelos[0].id : '')
  const [fluxoId, setFluxoId]           = useState(rascunho?.fluxo_id ?? '')
  const [avulsos, setAvulsos]           = useState<{ nome: string; celular: string }[]>([])
  const [avulsoNome, setAvulsoNome]     = useState('')
  const [avulsoCel, setAvulsoCel]       = useState('')
  const [avulsoErr, setAvulsoErr]       = useState<string | null>(null)
  const nomeAvulsoRef                   = useRef<HTMLInputElement>(null)
  const router                          = useRouter()

  // ── Salvamento automático da lista no rascunho (fechar a janela não perde nada) ──
  const [salvamento, setSalvamento] = useState<'parado' | 'salvando' | 'salvo' | 'erro'>('parado')
  const assinatura = (sel: Set<string>, av: { nome: string; celular: string }[]) => JSON.stringify([[...sel], av])
  const listaAtual  = useRef({ sel: selecionados, av: avulsos })
  listaAtual.current = { sel: selecionados, av: avulsos }
  const ultimaSalva = useRef(assinatura(new Set(), []))
  const filaSalvar  = useRef<Promise<unknown>>(Promise.resolve())
  const timerSalvar = useRef<ReturnType<typeof setTimeout> | null>(null)

  function salvarAgora(): Promise<unknown> {
    if (timerSalvar.current) { clearTimeout(timerSalvar.current); timerSalvar.current = null }
    const { sel, av } = listaAtual.current
    const sig = assinatura(sel, av)
    if (!campanhaId || sig === ultimaSalva.current) return filaSalvar.current
    setSalvamento('salvando')
    // Em fila: dois salvamentos nunca rodam juntos (cada um apaga e grava a lista inteira).
    filaSalvar.current = filaSalvar.current.then(async () => {
      const r = await salvarListaRascunhoAction(campanhaId, [...sel], av)
      if (r.error) { setSalvamento('erro'); return }
      ultimaSalva.current = sig
      setSalvamento(assinatura(listaAtual.current.sel, listaAtual.current.av) === sig ? 'salvo' : 'salvando')
    })
    return filaSalvar.current
  }

  useEffect(() => {
    if (step !== 2 || !campanhaId || carregandoLista || enviada || enviando) return
    if (assinatura(selecionados, avulsos) === ultimaSalva.current) return
    timerSalvar.current = setTimeout(() => { void salvarAgora() }, 700)
    return () => { if (timerSalvar.current) clearTimeout(timerSalvar.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selecionados, avulsos, step, campanhaId, carregandoLista, enviada, enviando])

  async function fechar() {
    if (step === 2 && campanhaId && !enviada) await salvarAgora()
    if (campanhaId) router.refresh()
    onFechar()
  }

  // Rascunho com lista já salva: traz de volta quem estava marcado e os contatos sem cadastro.
  // Só uma vez: a página se atualiza sozinha e não pode desfazer o que a pessoa já mexeu.
  const listaCarregada = useRef(false)
  useEffect(() => {
    if (!rascunho || rascunho.tipo === 'progressivo' || rascunho.total_destinatarios === 0 || listaCarregada.current) return
    listaCarregada.current = true
    let vivo = true
    let chegou = false
    destinatariosDoRascunhoAction(rascunho.id).then(r => {
      if (!vivo) return
      chegou = true
      setCarregandoLista(false)
      if (r.error) { setCriandoErr(r.error); return }
      setProcessados(r.processados ?? 0)
      const marcados = new Set<string>()
      const soltos: { nome: string; celular: string }[] = []
      for (const d of r.destinatarios ?? []) {
        const cliente = clientes.find(c => c.celular === d.celular)
        if (d.cliente_id && cliente && (!d.nome || d.nome === cliente.nome)) marcados.add(d.celular)
        else soltos.push({ nome: d.nome ?? '', celular: d.celular })
      }
      ultimaSalva.current = assinatura(marcados, soltos)
      setSelecionados(marcados)
      setAvulsos(soltos)
    })
    // Desmontou antes da resposta (ex.: StrictMode em dev): deixa a próxima execução buscar de novo.
    return () => { vivo = false; if (!chegou) listaCarregada.current = false }
  }, [rascunho, clientes])

  const clientesFiltrados = clientes.filter(c => {
    const nome = [c.nome, c.sobrenome].filter(Boolean).join(' ').toLowerCase()
    return nome.includes(busca.toLowerCase()) || c.celular.includes(busca)
  })

  function toggleCliente(cel: string) {
    setSelecionados(prev => {
      const next = new Set(prev)
      if (next.has(cel)) next.delete(cel)
      else next.add(cel)
      return next
    })
  }

  async function handleCriar(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setCriandoErr(null)
    setCriando(true)
    const fd = new FormData(e.currentTarget)
    const r  = await criarCampanhaAction({ error: null }, fd)
    setCriando(false)
    if (r.error) { setCriandoErr(r.error); return }
    if (r.id) { setCampanhaId(r.id); setStep(2) }
  }

  function adicionarAvulso(e: React.FormEvent) {
    e.preventDefault()
    setAvulsoErr(null)
    const celular = normalizarCelular(avulsoCel)
    if (!celular) { setAvulsoErr('Número inválido. Use DDD + número, ex.: (21) 99999-0000.'); return }
    if (avulsos.some(a => a.celular === celular) || selecionados.has(celular)) {
      setAvulsoErr('Esse número já está na lista.'); return
    }
    const cadastrado = clientes.find(c => c.celular === celular)
    if (cadastrado && !avulsoNome.trim()) {
      // Número de cliente cadastrado sem nome digitado: só marca o cliente na lista.
      setSelecionados(prev => new Set(prev).add(celular))
    } else {
      setAvulsos(prev => [...prev, { nome: avulsoNome.trim(), celular }])
    }
    setAvulsoNome('')
    setAvulsoCel('')
    nomeAvulsoRef.current?.focus()
  }

  const totalDestinatarios = selecionados.size + avulsos.length

  async function handleEnviar() {
    if (!campanhaId || totalDestinatarios === 0) return
    setEnviando(true)
    if (timerSalvar.current) { clearTimeout(timerSalvar.current); timerSalvar.current = null }
    await filaSalvar.current
    const r1 = await adicionarDestinatariosAction(campanhaId, [...selecionados], avulsos)
    if (r1.error) { setEnviando(false); setCriandoErr(r1.error); return }
    if (pausada) {
      const r3 = await retomarCampanhaAction(campanhaId)
      setEnviando(false)
      if (r3.error) { setCriandoErr(r3.error); return }
      setRetomada(true)
      setEnviada(true)
      return
    }
    if (quando === 'agendar') {
      const r4 = await agendarCampanhaAction(campanhaId, agenda.data, agenda.hora)
      setEnviando(false)
      if (r4.error) { setCriandoErr(r4.error); return }
      setAgendadoPara(r4.agendadoPara ?? null)
      setEnviada(true)
      return
    }
    const r2 = await enviarCampanhaAction(campanhaId)
    setEnviando(false)
    if (r2.error) { setCriandoErr(r2.error); return }
    setEnviada(true)
  }

  const titulo = enviada ? (agendadoPara ? 'Disparo agendado' : retomada ? 'Disparo retomado' : 'Disparo iniciado')
    : step === 'tipo' ? 'Novo disparo'
    : step === 'progressivo' ? (editandoProgressivo ? 'Editar disparo progressivo' : 'Disparo progressivo')
    : step === 1 ? (pausada ? 'Editar disparo' : agendada ? 'Editar disparo agendado' : rascunho ? 'Continuar disparo' : 'Nova campanha')
    : pausada ? 'Quem ainda vai receber' : 'Selecionar destinatários'

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 md:items-center md:justify-center md:p-4"
      onClick={e => e.target === e.currentTarget && void fechar()}
    >
      <div className="w-full rounded-t-2xl border border-border bg-card shadow-sm md:max-w-xl md:rounded-xl">
        {/* Handle visual mobile */}
        <div className="flex justify-center pt-3 md:hidden">
          <div className="h-1 w-10 rounded-full bg-border" />
        </div>

        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-sm font-semibold text-foreground">{titulo}</h2>
          <button onClick={() => void fechar()} aria-label="Fechar" className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground">
            <XCircle className="h-4 w-4" />
          </button>
        </div>

        {enviada ? (
          <div className="space-y-4 p-8 text-center" style={{ paddingBottom: 'max(2rem, env(safe-area-inset-bottom, 0px))' }}>
            <CheckCircle className="mx-auto h-12 w-12 text-green-500" />
            <div>
              <p className="text-lg font-semibold text-foreground">
                {agendadoPara ? `Agendado para ${dataHoraSP(agendadoPara)}` : retomada ? 'Envio retomado com as alterações' : 'Disparo na fila de envio'}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {agendadoPara
                  ? 'Na hora marcada o disparo começa sozinho e as mensagens saem aos poucos, no ritmo seguro. Até lá, dá para editar ou cancelar na lista de disparos.'
                  : 'As mensagens saem aos poucos, no ritmo seguro — acompanhe o progresso na lista de disparos.'}
              </p>
              {pulados > 0 && (
                <p className="mt-2 text-sm text-muted-foreground">
                  <span className="tabular-nums">{pulados}</span> número{pulados === 1 ? '' : 's'} já tinha{pulados === 1 ? '' : 'm'} recebido antes e {pulados === 1 ? 'foi pulado' : 'foram pulados'}.
                </p>
              )}
            </div>
            <button
              onClick={onFechar}
              className="rounded-xl bg-primary px-6 py-3 text-sm font-medium text-primary-foreground transition hover:opacity-90"
            >
              Fechar
            </button>
          </div>
        ) : step === 'tipo' ? (
          <div className="space-y-3 p-5" style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom, 0px))' }}>
            <button
              onClick={() => setStep(1)}
              className="flex w-full items-start gap-3 rounded-xl border border-border p-4 text-left transition hover:border-primary focus-visible:border-primary focus-visible:outline-none"
            >
              <Send className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>
                <span className="block text-sm font-medium text-foreground">Normal</span>
                <span className="block text-xs text-muted-foreground">Escolha clientes (ou digite nome e número de quem não tem cadastro) e um modelo. As mensagens saem uma após a outra, no ritmo seguro.</span>
              </span>
            </button>
            <button
              onClick={() => setStep('progressivo')}
              className="flex w-full items-start gap-3 rounded-xl border border-border p-4 text-left transition hover:border-primary focus-visible:border-primary focus-visible:outline-none"
            >
              <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>
                <span className="block text-sm font-medium text-foreground">Progressivo</span>
                <span className="block text-xs text-muted-foreground">Cole uma lista de números. Começa com poucos envios por dia e aumenta um por dia até o limite, em horários aleatórios da janela.</span>
              </span>
            </button>
          </div>
        ) : step === 'progressivo' ? (
          <ProgressivoForm
            modelos={modelos}
            fluxos={fluxos}
            numeros={numeros}
            editar={editandoProgressivo ? rascunho : undefined}
            onVoltar={() => (editandoProgressivo ? onFechar() : setStep('tipo'))}
            onConcluido={n => { setPulados(n); setEnviada(true) }}
            onSalvo={retomou => { if (retomou) { setRetomada(true); setEnviada(true) } else onFechar() }}
          />
        ) : step === 1 ? (
          <form onSubmit={handleCriar} className="space-y-4 p-5">
            {campanhaId && <input type="hidden" name="campanha_id" value={campanhaId} />}
            {criandoErr && (
              <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">{criandoErr}</p>
            )}
            <div>
              <label htmlFor="camp-nome" className="mb-1.5 block text-xs font-medium text-muted-foreground">Nome da campanha</label>
              <input
                id="camp-nome"
                name="nome"
                defaultValue={rascunho?.nome}
                required
                placeholder="Lembrete julho 2026"
                className="w-full rounded-xl border border-border bg-input px-3 py-3 text-sm text-foreground outline-none focus:border-primary"
              />
            </div>
            <NumeroEscolha id="camp-numero" name="conexao_id" numeros={numeros} valor={conexaoId} onChange={setConexaoId}
              rotulo="Sai pelo WhatsApp" />
            <div>
              <label htmlFor="camp-modelo" className="mb-1.5 block text-xs font-medium text-muted-foreground">Modelo (as mensagens que cada cliente recebe)</label>
              <ModeloEscolha id="camp-modelo" name="modelo_id" modelos={modelos} valor={modeloId} onChange={setModeloId} />
            </div>
            <div className="space-y-2">
              <FluxoEscolha id="camp-fluxo" name="fluxo_id" fluxos={fluxos} valor={fluxoId} onChange={setFluxoId} />
              <OpcaoRegistro name="registrar_enviados" defaultChecked={rascunho?.registrar_enviados ?? true} titulo="Registrar quem receber"
                descricao="Guarda cada número que recebeu, para os próximos disparos poderem pular." />
              <OpcaoRegistro name="excluir_ja_enviados" defaultChecked={rascunho?.excluir_ja_enviados} titulo="Não enviar para quem já recebeu"
                descricao="Pula os números registrados em disparos anteriores." />
            </div>
            <div
              className="flex gap-3 pt-1"
              style={{ paddingBottom: 'max(0.25rem, env(safe-area-inset-bottom, 0px))' }}
            >
              <button
                type="button"
                onClick={() => (rascunho ? void fechar() : setStep('tipo'))}
                className="flex-1 rounded-xl border border-border px-3 py-3 text-sm text-muted-foreground transition hover:bg-accent"
              >
                {rascunho ? 'Fechar' : '← Voltar'}
              </button>
              <button
                type="submit"
                disabled={criando || !modeloId || !conexaoId}
                className="flex-1 rounded-xl bg-primary px-3 py-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
              >
                {criando ? 'Criando…' : 'Próximo →'}
              </button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-4 overflow-y-auto p-5" style={{ maxHeight: '80dvh' }}>
            {criandoErr && (
              <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">{criandoErr}</p>
            )}

            {/* Contatos sem cadastro: nome + número digitados na hora */}
            <form onSubmit={adicionarAvulso} className="space-y-2 rounded-xl border border-border bg-muted/20 p-3">
              <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <UserPlus className="h-3.5 w-3.5 text-primary" />
                Adicionar quem não tem cadastro
              </p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  ref={nomeAvulsoRef}
                  value={avulsoNome}
                  onChange={e => setAvulsoNome(e.target.value)}
                  maxLength={80}
                  placeholder="Nome"
                  aria-label="Nome do contato"
                  className="min-w-0 flex-1 rounded-lg border border-border bg-input px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary"
                />
                <input
                  value={avulsoCel}
                  onChange={e => { setAvulsoCel(e.target.value); setAvulsoErr(null) }}
                  inputMode="tel"
                  placeholder="(21) 99999-0000"
                  aria-label="Celular com DDD"
                  aria-invalid={!!avulsoErr}
                  className="min-w-0 flex-1 rounded-lg border border-border bg-input px-3 py-2.5 text-sm text-foreground outline-none focus:border-primary"
                />
                <button
                  type="submit"
                  disabled={!avulsoCel.trim()}
                  className="flex items-center justify-center gap-1 rounded-lg bg-primary px-3 py-2.5 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" />
                  Adicionar
                </button>
              </div>
              {avulsoErr && <p role="alert" className="text-xs text-destructive">{avulsoErr}</p>}
              <p className="text-[11px] text-muted-foreground">
                O nome vai no {'{{nome}}'} da mensagem. Número de fora do Brasil: digite com o código do país.
              </p>
              {avulsos.length > 0 && (
                <ul className="flex flex-wrap gap-1.5" aria-label="Contatos sem cadastro adicionados">
                  {avulsos.map(a => (
                    <li key={a.celular} className="flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 py-0.5 pl-2.5 pr-1 text-xs text-foreground">
                      <span className="max-w-[10rem] truncate">{a.nome || 'Sem nome'}</span>
                      <span className="tabular-nums text-muted-foreground">{formatarCelular(a.celular)}</span>
                      <button
                        type="button"
                        onClick={() => setAvulsos(prev => prev.filter(x => x.celular !== a.celular))}
                        aria-label={`Tirar ${a.nome || a.celular} da lista`}
                        className="rounded-full p-0.5 text-muted-foreground hover:text-destructive"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </form>

            <input
              value={busca}
              onChange={e => setBusca(e.target.value)}
              placeholder="Buscar cliente ou celular…"
              aria-label="Buscar cliente ou celular"
              className="w-full rounded-xl border border-border bg-input px-3 py-3 text-sm text-foreground outline-none focus:border-primary"
            />
            <p className="text-xs text-muted-foreground tabular-nums">
              {selecionados.size} cliente{selecionados.size !== 1 ? 's' : ''} selecionado{selecionados.size !== 1 ? 's' : ''}
              {avulsos.length > 0 && <> · {avulsos.length} sem cadastro</>}
              <span aria-live="polite" className={salvamento === 'erro' ? 'text-destructive' : ''}>
                {salvamento === 'salvando' && ' · salvando…'}
                {salvamento === 'salvo' && ' · lista salva no rascunho'}
                {salvamento === 'erro' && ' · não foi possível salvar a lista, tente de novo'}
              </span>
            </p>
            {pausada && processados > 0 && (
              <p className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span className="tabular-nums">{processados}</span> contato{processados === 1 ? '' : 's'} já {processados === 1 ? 'foi processado' : 'foram processados'} (enviados, falhas ou pulados) e {processados === 1 ? 'fica' : 'ficam'} no histórico. Abaixo está só quem ainda vai receber. Para mandar de novo para todos, use Reiniciar na lista de disparos.
              </p>
            )}
            {carregandoLista && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Trazendo a lista que você já tinha escolhido…
              </p>
            )}
            <div className="flex-1 overflow-y-auto space-y-1" style={{ maxHeight: '30dvh' }}>
              {clientes.length === 0 && (
                <p className="px-3 py-4 text-xs text-muted-foreground">Nenhum cliente cadastrado — adicione os contatos acima.</p>
              )}
              {clientesFiltrados.map(c => {
                const nome = [c.nome, c.sobrenome].filter(Boolean).join(' ') || c.celular
                const sel  = selecionados.has(c.celular)
                return (
                  <button
                    key={c.celular}
                    onClick={() => toggleCliente(c.celular)}
                    className={[
                      'flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-sm transition',
                      sel ? 'bg-primary/10 text-foreground' : 'hover:bg-accent text-muted-foreground',
                    ].join(' ')}
                  >
                    <div className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${sel ? 'border-primary bg-primary' : 'border-border'}`}>
                      {sel && <CheckCircle className="h-3 w-3 text-primary-foreground" />}
                    </div>
                    <span className="truncate">{nome}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">{c.celular}</span>
                  </button>
                )
              })}
            </div>
            {!pausada && (
              <fieldset className="space-y-2 rounded-xl border border-border p-3">
                <legend className="px-1 text-xs font-medium text-foreground">Quando enviar</legend>
                <div role="radiogroup" className="flex gap-1 rounded-lg bg-muted p-1">
                  {([['agora', 'Enviar agora'], ['agendar', 'Agendar']] as const).map(([v, rotulo]) => (
                    <button key={v} type="button" role="radio" aria-checked={quando === v} onClick={() => setQuando(v)}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-sm transition ${quando === v ? 'bg-card font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
                      {v === 'agora' ? <Send className="h-3.5 w-3.5" /> : <CalendarClock className="h-3.5 w-3.5" />}
                      {rotulo}
                    </button>
                  ))}
                </div>
                {quando === 'agendar' && (
                  <>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-xs text-muted-foreground">
                        Dia
                        <input type="date" value={agenda.data} min={hojeSP} onChange={e => setAgenda(a => ({ ...a, data: e.target.value }))}
                          className="mt-1 w-full rounded-lg border border-border bg-input px-3 py-2 text-sm text-foreground tabular-nums outline-none focus:border-primary" />
                      </label>
                      <label className="text-xs text-muted-foreground">
                        Hora (Brasília)
                        <input type="time" value={agenda.hora} onChange={e => setAgenda(a => ({ ...a, hora: e.target.value }))}
                          className="mt-1 w-full rounded-lg border border-border bg-input px-3 py-2 text-sm text-foreground tabular-nums outline-none focus:border-primary" />
                      </label>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Na hora marcada o disparo começa sozinho, no ritmo seguro e dentro do horário de envio das configurações. Se o WhatsApp estiver desconectado, ele espera reconectar.
                    </p>
                  </>
                )}
              </fieldset>
            )}
            <div
              className="flex gap-3 border-t border-border pt-4"
              style={{ paddingBottom: 'max(0.25rem, env(safe-area-inset-bottom, 0px))' }}
            >
              <button
                onClick={() => { void salvarAgora(); setStep(1) }}
                className="rounded-xl border border-border px-3 py-3 text-sm text-muted-foreground transition hover:bg-accent"
              >
                ← Voltar
              </button>
              {pausada && (
                <button
                  onClick={() => void fechar()}
                  disabled={enviando}
                  className="rounded-xl border border-border px-3 py-3 text-sm text-muted-foreground transition hover:bg-accent disabled:opacity-50"
                >
                  Salvar pausado
                </button>
              )}
              <button
                onClick={handleEnviar}
                disabled={totalDestinatarios === 0 || enviando || carregandoLista || (quando === 'agendar' && !pausada && (!agenda.data || !agenda.hora))}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-primary px-3 py-3 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
              >
                {enviando ? <Loader2 className="h-4 w-4 animate-spin" /> : quando === 'agendar' && !pausada ? <CalendarClock className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                {pausada
                  ? (enviando ? 'Retomando…' : `Salvar e retomar (${totalDestinatarios})`)
                  : quando === 'agendar'
                    ? (enviando ? 'Agendando…' : `Agendar para ${totalDestinatarios}`)
                    : (enviando ? `Enviando para ${totalDestinatarios}…` : `Enviar para ${totalDestinatarios}`)}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const horaSP = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })

function Horarios({ itens, rotulo }: { itens: ItemAgenda[]; rotulo: string }) {
  return (
    <ul className="mt-1 flex flex-wrap gap-1.5" aria-label={rotulo}>
      {itens.map((i, k) => (
        <li key={k} className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] tabular-nums ${i.enviado ? 'bg-muted text-muted-foreground' : 'border border-primary/40 text-foreground'}`}
          title={i.enviado ? 'Já enviado' : 'Agendado'}>
          {i.enviado ? <CheckCircle className="h-3 w-3" /> : <Clock className="h-3 w-3 text-primary" />}
          {horaSP(i.hora)}
        </li>
      ))}
    </ul>
  )
}

/** Horários de hoje do progressivo: o que já saiu (com marca) e o que está agendado — por número, se forem vários. */
function AgendaDoDia({ c, itens, nomeDoNumero }: { c: Campanha; itens: ItemAgenda[]; nomeDoNumero: (id: string | null) => string }) {
  const ini = c.prog_inicio ?? 1
  const max = c.prog_maximo ?? ini
  const planejadoHoje = c.prog_planejado_em === dataSP()
  const amanha = quotaDoDia(planejadoHoje ? c.prog_dia : Math.max(c.prog_dia, 0), ini, max)
  const janela = `${hhmm(c.janela_inicio)} e ${hhmm(c.janela_fim)}`
  const varios = (c.conexao_ids?.length ?? 0) > 1

  if (!itens.length) {
    return (
      <p className="mt-1 text-xs text-muted-foreground">
        {planejadoHoje
          ? <>Os envios de hoje terminaram. Amanhã: <span className="tabular-nums">{amanha}</span> envio{amanha === 1 ? '' : 's'}{varios && ' por número'} entre {janela}.</>
          : <>Os horários de hoje são sorteados quando a janela abrir ({hhmm(c.janela_inicio)}).</>}
      </p>
    )
  }
  const faltam = itens.filter(i => !i.enviado).length
  const grupos = varios
    ? [...new Set(itens.map(i => i.conexaoId))].map(id => ({ id, itens: itens.filter(i => i.conexaoId === id) }))
    : [{ id: null, itens }]
  return (
    <div className="mt-1.5">
      <p className="text-xs text-muted-foreground">
        Hoje: <span className="tabular-nums">{itens.length - faltam}</span> enviado{itens.length - faltam === 1 ? '' : 's'}
        {faltam > 0 && <>, <span className="tabular-nums">{faltam}</span> agendado{faltam === 1 ? '' : 's'}</>}
      </p>
      {grupos.map(g => (
        <div key={g.id ?? 'todos'} className={varios ? 'mt-1' : ''}>
          {varios && <p className="text-[11px] font-medium text-foreground">{nomeDoNumero(g.id)}</p>}
          <Horarios itens={g.itens} rotulo={varios ? `Horários de hoje em ${nomeDoNumero(g.id)}` : 'Horários de hoje'} />
        </div>
      ))}
    </div>
  )
}

/** Enquanto algum disparo está enviando, a página se atualiza sozinha (a cada 20 s, aba visível). */
function AtualizacaoAutomatica({ ativa }: { ativa: boolean }) {
  const router = useRouter()
  const [ultima, setUltima] = useState<Date | null>(null)
  useEffect(() => {
    if (!ativa) return
    const tick = () => { if (document.visibilityState === 'visible') { router.refresh(); setUltima(new Date()) } }
    const id = setInterval(tick, 20_000)
    document.addEventListener('visibilitychange', tick)
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick) }
  }, [ativa, router])
  if (!ativa) return null
  return (
    <p className="text-[11px] text-muted-foreground" aria-live="polite">
      Atualiza sozinha a cada 20 s{ultima && <> · última às <span className="tabular-nums">{ultima.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></>}
    </p>
  )
}
// ── Componente principal ─────────────────────────────────────────────────────

export function DisparosClient({
  agenda,
  campanhas,
  modelos,
  clientes,
  fluxos,
  numeros,
}: {
  agenda: Record<string, ItemAgenda[]>
  campanhas: Campanha[]
  modelos: Modelo[]
  clientes: Cliente[]
  fluxos: FluxoDisparo[]
  numeros: NumeroWhatsApp[]
}) {
  const nomeDoNumero = (id: string | null) => numeros.find(n => n.id === id)?.nome ?? 'número removido'
  const [modalNovo, setModalNovo] = useState(false)
  const [continuar, setContinuar] = useState<Campanha | null>(null)
  const [ocupado, setOcupado]     = useState<string | null>(null)
  const [relatorio, setRelatorio] = useState<{ id: string; nome: string } | null>(null)
  const [erro, setErro]           = useState<string | null>(null)

  async function executar(id: string, acao: (id: string) => Promise<{ error: string | null }>, confirmar?: string) {
    if (confirmar && !confirm(confirmar)) return
    setErro(null)
    setOcupado(id)
    const r = await acao(id)
    setOcupado(null)
    if (r.error) setErro(r.error)
  }

  return (
    <>
      {modalNovo && (
        <ModalNovaCampanha
          modelos={modelos}
          clientes={clientes}
          fluxos={fluxos}
          numeros={numeros}
          onFechar={() => setModalNovo(false)}
        />
      )}
      {continuar && (
        <ModalNovaCampanha
          key={continuar.id}
          modelos={modelos}
          clientes={clientes}
          fluxos={fluxos}
          numeros={numeros}
          rascunho={continuar}
          onFechar={() => setContinuar(null)}
        />
      )}

      <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-6">
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Send className="h-5 w-5 text-primary" />
              <h1 className="text-lg font-semibold text-foreground">Disparos</h1>
            </div>
            <p className="mt-0.5 text-sm text-muted-foreground">
              Envie mensagens em massa, de uma vez ou aos poucos.
            </p>
            <AtualizacaoAutomatica ativa={campanhas.some(c => c.status === 'enviando')} />
          </div>
          <button
            onClick={() => setModalNovo(true)}
            className="shrink-0 flex items-center gap-1.5 rounded-xl bg-primary px-3 py-2.5 text-sm font-medium text-primary-foreground transition hover:opacity-90 active:opacity-80"
          >
            <Plus className="h-4 w-4" />
            <span className="hidden sm:inline">Novo disparo</span>
            <span className="sm:hidden">Novo</span>
          </button>
        </div>

        {erro && <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">{erro}</p>}

        {/* Lista */}
        {campanhas.length === 0 ? (
          <div className="rounded-2xl border border-border bg-card p-14 text-center">
            <Send className="mx-auto mb-3 h-8 w-8 text-muted-foreground/30" />
            <p className="text-sm text-muted-foreground">Nenhum disparo ainda.</p>
            <button
              onClick={() => setModalNovo(true)}
              className="mt-4 rounded-xl bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition hover:opacity-90"
            >
              Criar primeiro disparo
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {campanhas.map(c => {
              const st       = STATUS_CONFIG[c.status] ?? STATUS_CONFIG.rascunho
              const enviados = c.total_enviados
              const total    = c.total_destinatarios
              const feitos   = c.total_enviados + c.total_falhas + (c.total_pulados ?? 0)
              const pct      = total > 0 ? Math.round((feitos / total) * 100) : 0
              const emAndamento = c.status === 'enviando' || c.status === 'pausada'

              return (
                <div key={c.id} className="rounded-2xl border border-border bg-card p-4 md:p-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-medium text-foreground">{c.nome}</p>
                        <span className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${st.cls}`}>
                          {st.icon}
                          {st.label}
                        </span>
                        {c.tipo === 'progressivo' && (
                          <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                            <TrendingUp className="h-3 w-3" />
                            Progressivo
                          </span>
                        )}
                      </div>
                      {numeros.length > 1 && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {(c.conexao_ids?.length ?? 0) > 1
                            ? `WhatsApps: ${c.conexao_ids!.map(nomeDoNumero).join(' + ')}`
                            : `WhatsApp: ${nomeDoNumero(c.conexao_id)}`}
                        </p>
                      )}
                      {c.tipo === 'progressivo' && (
                        <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">{resumoProgressivo(c)}</p>
                      )}
                      {c.status === 'agendada' && c.agendado_para && (
                        <p className="mt-0.5 flex items-center gap-1 text-xs text-blue-500 tabular-nums">
                          <CalendarClock className="h-3.5 w-3.5" />
                          Começa {dataHoraSP(c.agendado_para)}
                        </p>
                      )}
                      {c.tipo === 'progressivo' && emAndamento && <AgendaDoDia c={c} itens={agenda[c.id] ?? []} nomeDoNumero={nomeDoNumero} />}
                      {(c.modelos_wa || (c.passos && c.passos.length > 1)) && (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {c.modelos_wa && `Modelo: ${c.modelos_wa.nome}`}
                          {c.modelos_wa && c.passos && c.passos.length > 1 && ' · '}
                          {c.passos && c.passos.length > 1 && `${c.passos.length} mensagens por contato`}
                        </p>
                      )}
                      {(() => {
                        const lista = lerAcoes(c.acoes)
                        const acoesCard = lista.length ? lista : acoesLegadas({ etiqueta_adicionar: c.etiqueta_adicionar_nome, etiqueta_remover: c.etiqueta_remover_nome })
                        return acoesCard.length > 0 && (
                          <p className="mt-0.5 text-xs text-muted-foreground">Depois de enviar: {acoesCard.map(descreverAcao).join(' → ')}</p>
                        )
                      })()}

                      {/* Estatísticas */}
                      <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                        <span className="flex items-center gap-1" title="Na lista">
                          <Users className="h-3.5 w-3.5" />
                          <span className="tabular-nums">{c.total_destinatarios}</span>
                        </span>
                        <span className="flex items-center gap-1 text-green-500" title="Enviados">
                          <CheckCircle className="h-3.5 w-3.5" />
                          <span className="tabular-nums">{c.total_enviados}</span>
                        </span>
                        {(c.total_pulados ?? 0) > 0 && (
                          <span className="flex items-center gap-1" title="Pulados — já tinham recebido antes">
                            <SkipForward className="h-3.5 w-3.5" />
                            <span className="tabular-nums">{c.total_pulados}</span>
                          </span>
                        )}
                        {c.total_falhas > 0 && (
                          <span className="flex items-center gap-1 text-destructive" title="Falharam">
                            <AlertCircle className="h-3.5 w-3.5" />
                            <span className="tabular-nums">{c.total_falhas}</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Ações */}
                    <div className="flex shrink-0 gap-2">
                      {(((c.status === 'rascunho' || c.status === 'agendada') && c.tipo === 'normal') || c.status === 'pausada') && (
                        <button
                          onClick={() => setContinuar(c)}
                          aria-label={`${c.status === 'rascunho' ? 'Continuar' : 'Editar'} ${c.nome}`}
                          className={c.status === 'rascunho'
                            ? 'flex items-center gap-1 rounded-xl bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition hover:opacity-90'
                            : 'flex items-center gap-1 rounded-xl border border-border px-3 py-2 text-xs text-foreground transition hover:border-primary'}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span className={c.status === 'rascunho' ? '' : 'hidden sm:inline'}>{c.status === 'rascunho' ? 'Continuar' : 'Editar'}</span>
                        </button>
                      )}
                      {['pausada', 'concluida', 'cancelada'].includes(c.status) && c.total_destinatarios > 0 && (
                        <button
                          onClick={() => executar(c.id, reiniciarCampanhaAction,
                            `Reiniciar "${c.nome}"? Todos os ${c.total_destinatarios} contatos voltam para a fila e recebem de novo do começo, inclusive quem já recebeu. O envio começa na hora.`)}
                          disabled={ocupado === c.id}
                          aria-label={`Reiniciar ${c.nome}`}
                          className="flex items-center gap-1 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground transition hover:text-foreground disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">Reiniciar</span>
                        </button>
                      )}
                      {(c.status === 'concluida' || c.status === 'cancelada') && (
                        <button
                          onClick={() => setRelatorio({ id: c.id, nome: c.nome })}
                          aria-label={`Relatório de ${c.nome}`}
                          className="flex items-center gap-1 rounded-xl border border-border px-3 py-2 text-xs text-foreground transition hover:border-primary"
                        >
                          <FileBarChart className="h-3.5 w-3.5" />
                          <span>Relatório</span>
                        </button>
                      )}
                      {c.status === 'enviando' && (
                        <button
                          onClick={() => executar(c.id, pausarCampanhaAction)}
                          disabled={ocupado === c.id}
                          aria-label={`Pausar ${c.nome}`}
                          className="flex items-center gap-1 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground transition hover:text-foreground disabled:opacity-50"
                        >
                          <Pause className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">Pausar</span>
                        </button>
                      )}
                      {c.status === 'pausada' && (
                        <button
                          onClick={() => executar(c.id, retomarCampanhaAction)}
                          disabled={ocupado === c.id}
                          aria-label={`Retomar ${c.nome}`}
                          className="flex items-center gap-1 rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground transition hover:text-foreground disabled:opacity-50"
                        >
                          <Play className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">Retomar</span>
                        </button>
                      )}
                      {(['rascunho', 'agendada'].includes(c.status) || emAndamento) && (
                        <button
                          onClick={() => executar(c.id, cancelarCampanhaAction, 'Cancelar este disparo? Quem ainda não recebeu não vai receber.')}
                          disabled={ocupado === c.id}
                          className="rounded-xl border border-border px-3 py-2 text-xs text-muted-foreground transition hover:border-destructive hover:text-destructive disabled:opacity-50"
                        >
                          Cancelar
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Barra de progresso */}
                  {total > 0 && (
                    <div className="mt-3">
                      <div className="mb-1 flex justify-between text-[10px] text-muted-foreground">
                        <span>Progresso</span>
                        <span className="tabular-nums">{pct}% ({enviados}/{total})</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {relatorio && <RelatorioPainel campanha={relatorio} onFechar={() => setRelatorio(null)} />}
    </>
  )
}
