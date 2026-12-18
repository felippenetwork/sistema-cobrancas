// Cron: dispara lembretes WhatsApp (5d, 3d, 2d, 1d, dia, vencido, boasvindas,
// pagamento_confirmado, manual, agendada) para contas conectadas via uazapi
// (único canal WhatsApp do produto — Meta Cloud API foi removida).
//
// Substitui o antigo worker na Vortexus (worker/src/workers/whatsapp-worker.ts
// + uazapi-manager.ts), que parou de rodar e deixava a fila uazapi travada
// para sempre. Mesmo padrão do ERP-Rifas (src/app/api/cron/disparo): chamado
// a cada minuto por um cron externo (cron-job.org), fica "acordado" dentro de
// uma única execução dando sleep() de verdade entre envios — é isso que
// garante o ritmo 45-80s exigido pela skill baileys-conexao (não um "1
// envio por tick"). O que não couber no orçamento desta execução continua no
// próximo tick, 1 minuto depois.
//
// Também sincroniza o status de conexão (conexoes.status) de TODOS os números
// com uma única chamada leve à uazapi — substitui o sincronizarConexoes() do
// worker antigo, essencial para o badge "WhatsApp desconectado" da Dashboard
// continuar refletindo a realidade sem ninguém rodando 24/7.
//
// Vários números por conta (migration 0046): cada número conectado é uma fila
// própria, um envio por vez NAQUELE número (números diferentes rodam em
// paralelo). Lembretes de cobrança saem só pelo número principal da conta;
// agendamentos e disparos, pelo número escolhido em cada um.

import { NextRequest, NextResponse, after } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolverVariaveis, resolverVariaveisLeves, VariaveisIndisponiveisError } from '@/lib/whatsapp/resolver-variaveis'
import { atualizarStatusNotificacao, vereditoLembrete } from '@/lib/whatsapp/status-notificacao'
import { cronAutorizado } from '@/lib/cron-auth'
import type { Database } from '@/types/database'
import { iniciarDisparosAgendados, processarCampanhas } from '@/lib/disparo/campanhas'
import { processarAgendados } from '@/lib/disparo/agendados'
import {
  getAllInstances,
  sendText,
  sendPresence,
  UazapiRateLimitError,
  type UazapiInstanceListItem,
} from '@/lib/uazapi'

export const maxDuration = 300

const BUDGET_MS     = 270_000 // margem sob maxDuration=300 para a sincronização + resposta

// Simulação de digitação/abertura de chat antes de QUALQUER envio automático
// (lembrete ou campanha) — pedido do dono do projeto: comportamento humano
// mínimo, além do intervalo 45-80s já exigido entre mensagens.
function delayDigitacaoMs(): number {
  return 15_000 + Math.floor(Math.random() * 5_000) // 15-20s
}

async function simularDigitacao(token: string, celular: string): Promise<void> {
  const ms = delayDigitacaoMs()
  await sendPresence(token, celular, ms)
  await sleep(ms)
}

// Tipos que ignoram a janela horária (transacionais, não "cobrança fria")
const TIPOS_SEM_JANELA = new Set(['pagamento_confirmado', 'boasvindas', 'manual', 'agendada'])

type Supabase = ReturnType<typeof createAdminClient>

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function intervalAleatorioMs(minSegundos: number, maxSegundos: number): number {
  const min = minSegundos * 1000
  const max = Math.max(maxSegundos * 1000, min)
  return Math.floor(Math.random() * (max - min + 1)) + min
}

// Compara em minutos reais de Brasília — comparar getHours() cru mandaria
// mensagem fora de hora sempre que o servidor rodar em outro fuso (UTC na Vercel).
function dentroDaJanela(horarioInicio = '09:00', horarioFim = '20:00'): boolean {
  const agora   = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }))
  const minutos = agora.getHours() * 60 + agora.getMinutes()
  const [hI, mI] = horarioInicio.split(':').map(Number)
  const [hF, mF] = horarioFim.split(':').map(Number)
  return minutos >= hI * 60 + mI && minutos < hF * 60 + mF
}

// ── Sincronização de status de conexão — todas as contas, 1 chamada à uazapi ──

async function sincronizarConexoes(supabase: Supabase, instances: UazapiInstanceListItem[]) {
  const { data: conexoes, error } = await supabase
    .from('conexoes')
    .select('id, conta_id, status, uazapi_instance_token, instancia_nome')
  if (error) {
    console.error('[cron/whatsapp-uazapi] leitura das conexões para sincronizar falhou', error)
    return
  }
  if (!conexoes?.length) return

  // Pode haver duas instâncias com o mesmo nome (uma sessão morta que sobrou ao reconectar).
  // Vale a conectada; entre iguais, a do token que o banco já usa. Sem isso, a ordem da lista
  // decidia, e a morta podia derrubar no banco um número conectado de verdade.
  const porNome = new Map<string, UazapiInstanceListItem[]>()
  for (const i of instances) porNome.set(i.name, [...(porNome.get(i.name) ?? []), i])
  const escolher = (nome: string, token: string | null) => {
    const cands = porNome.get(nome) ?? []
    const peso = (i: UazapiInstanceListItem) => (i.status === 'connected' ? 2 : 0) + (i.token === token ? 1 : 0)
    return cands.reduce<UazapiInstanceListItem | undefined>((m, i) => (!m || peso(i) > peso(m) ? i : m), undefined)
  }
  const gravar = async (row: { id: string; conta_id: string }, patch: Database['public']['Tables']['conexoes']['Update']) => {
    const { error: updErr } = await supabase.from('conexoes').update(patch).eq('id', row.id).eq('conta_id', row.conta_id)
    if (updErr) console.error('[cron/whatsapp-uazapi] sincronizar conexão falhou', { contaId: row.conta_id, conexaoId: row.id, updErr })
  }
  const caiu = (): Database['public']['Tables']['conexoes']['Update'] => ({
    status: 'desconectado', qr_code: null, numero_conectado: null, device_name: null,
    rate_limitado: false, desconectado_em: new Date().toISOString(),
  })

  for (const row of conexoes) {
    const inst = escolher(row.instancia_nome, row.uazapi_instance_token)

    if (!inst) {
      if (row.status === 'conectado' || row.status === 'conectando') await gravar(row, caiu())
      continue
    }

    if (inst.status === 'connected') {
      if (row.status !== 'conectado' || row.uazapi_instance_token !== inst.token) {
        const phone = inst.owner ? inst.owner.replace('@s.whatsapp.net', '').replace(/\D/g, '') : null
        await gravar(row, {
          status: 'conectado', qr_code: null, numero_conectado: phone,
          rate_limitado: false, ultima_conexao: new Date().toISOString(),
          uazapi_instance_token: inst.token,
        })
      }
    } else if (inst.status === 'connecting' && inst.qrcode) {
      if (row.status !== 'conectando') await gravar(row, { status: 'conectando', qr_code: inst.qrcode, rate_limitado: false })
    } else if (row.status === 'conectado') {
      // uazapi não reporta mais conectado, banco ainda acha que sim — a conexão caiu de verdade.
      await gravar(row, caiu())
    }
  }
}

// ── Envio de uma notificação ──────────────────────────────────────────────────

type Notif = {
  id: string
  parcela_id: string | null
  cobranca_id: string | null
  cliente_id: string
  tipo: string
  mensagem_final: string | null
}

async function enviarNotificacao(
  supabase: Supabase,
  contaId: string,
  token: string,
  notif: Notif,
): Promise<'enviado' | 'falhou' | 'cancelado' | 'rate_limited' | 'adiado'> {
  // Toda mudança de status é checada (COD-M1): ignorar o `error` deixava a
  // notificação presa em 'processando' — nunca reenviada, nunca marcada como falha.
  const marcar = (patch: Parameters<typeof atualizarStatusNotificacao>[3], etapa: string, tentativas = 1) =>
    atualizarStatusNotificacao(supabase, contaId, notif.id, patch, etapa, tentativas)

  const { data: cliente } = await supabase
    .from('clientes').select('celular, deleted_at').eq('id', notif.cliente_id).eq('conta_id', contaId).maybeSingle()

  if (!cliente || cliente.deleted_at) {
    await marcar({ status: 'cancelado' }, 'cliente_inexistente')
    return 'cancelado'
  }
  const celular = cliente.celular as string | null
  if (!celular) {
    await marcar({ status: 'falhou' }, 'cliente_sem_celular')
    return 'falhou'
  }

  let mensagem: string

  // Falha ao montar o texto NUNCA vira mensagem com valor/nome errados: banco
  // indisponível → volta para a fila e tenta no próximo tick; dado inexistente
  // (parcela apagada) → cancela.
  const semVariaveis = async (err: unknown): Promise<'cancelado' | 'adiado'> => {
    if (err instanceof VariaveisIndisponiveisError && err.motivo === 'nao_encontrado') {
      await marcar({ status: 'cancelado' }, 'dados_inexistentes')
      return 'cancelado'
    }
    console.error('[cron/whatsapp-uazapi] variáveis indisponíveis', { notifId: notif.id, contaId, err })
    await marcar({ status: 'fila' }, 'variaveis_indisponiveis')
    return 'adiado'
  }

  if (notif.tipo === 'agendada') {
    const template = (notif.mensagem_final ?? '').trim()
    if (!template) {
      await marcar({ status: 'falhou' }, 'agendada_sem_texto')
      return 'falhou'
    }
    try {
      mensagem = await resolverVariaveisLeves(supabase, { contaId, clienteId: notif.cliente_id, template })
    } catch (err) {
      return semVariaveis(err)
    }
  } else {
    const { data: cfgNotif } = await supabase
      .from('notificacoes_config')
      .select('template_whatsapp')
      .eq('conta_id', contaId)
      .eq('tipo', notif.tipo as any)
      .maybeSingle()

    const template = cfgNotif?.template_whatsapp?.trim()
    if (!template) {
      await marcar({ status: 'falhou' }, 'sem_template')
      return 'falhou'
    }

    let parcelaId = notif.parcela_id
    if (!parcelaId && notif.cobranca_id) {
      const { data: p } = await supabase
        .from('parcelas').select('id')
        .eq('cobranca_id', notif.cobranca_id)
        .eq('conta_id', contaId)
        .order('numero', { ascending: true }).limit(1).maybeSingle()
      parcelaId = p?.id ?? null
    }
    if (!parcelaId) {
      await marcar({ status: 'falhou' }, 'sem_parcela')
      return 'falhou'
    }

    try {
      mensagem = await resolverVariaveis(supabase, {
        contaId, parcelaId, clienteId: notif.cliente_id, template, cobrancaId: notif.cobranca_id, tipo: notif.tipo,
      })
    } catch (err) {
      return semVariaveis(err)
    }
  }

  try {
    await simularDigitacao(token, celular)

    // A baixa só cancela notificações em 'fila'; esta já está 'processando' e
    // acabou de esperar 15-20s de digitação — pode ter sido paga nesse intervalo.
    const veredito = await vereditoLembrete(supabase, contaId, notif)
    if (veredito === 'cancelar') {
      await marcar({ status: 'cancelado' }, 'parcela_paga_antes_do_envio')
      return 'cancelado'
    }
    if (veredito === 'tentar_depois') {
      await marcar({ status: 'fila' }, 'parcela_indeterminada')
      return 'adiado'
    }

    await sendText(token, celular, mensagem)
  } catch (err) {
    if (err instanceof UazapiRateLimitError) {
      // Devolve para a fila — não foi recusa de verdade, só limitação transitória.
      await marcar({ status: 'fila' }, 'rate_limited')
      return 'rate_limited'
    }
    console.error('[cron/whatsapp-uazapi] envio falhou', notif.id, err)
    await marcar({ status: 'falhou' }, 'envio_falhou')
    return 'falhou'
  }

  // ── A partir daqui a mensagem JÁ FOI enviada: nada abaixo pode devolver a
  // notificação para 'fila' (o próximo tick reenviaria e o cliente receberia 2x).
  const gravado = await marcar(
    { status: 'enviado', mensagem_final: mensagem, enviado_em: new Date().toISOString() },
    'pos_envio',
    3,
  )
  if (!gravado) {
    console.error('[cron/whatsapp-uazapi] MENSAGEM ENVIADA MAS STATUS NÃO GRAVADO — conferir manualmente', {
      notifId: notif.id, contaId,
    })
  }

  return 'enviado'
}

// ── Processa a fila de 1 conta até: esvaziar, sair da janela, bater rate
// limit, ou o orçamento desta execução acabar (continua no próximo tick) ──────

type ContaCfg = {
  horario_inicio?: string | null
  horario_fim?: string | null
  intervalo_min_seg?: number | null
  intervalo_max_seg?: number | null
} | undefined

type NumeroElegivel = { contaId: string; conexaoId: string; token: string; principal: boolean; cfg: ContaCfg }

async function processarNumero(
  supabase: Supabase,
  numero: NumeroElegivel,
  inicioExecucao: number,
  budgetMs: number,
): Promise<number> {
  const { contaId, conexaoId, token, cfg } = numero
  const hInicio = cfg?.horario_inicio ?? '09:00'
  const hFim    = cfg?.horario_fim    ?? '20:00'
  const intMin  = cfg?.intervalo_min_seg ?? 45
  const intMax  = cfg?.intervalo_max_seg ?? 80

  // Envios agendados para uma pessoa (/agendamentos) primeiro: têm hora marcada.
  const agendados = await processarAgendados(supabase, contaId, conexaoId, token, cfg, inicioExecucao, budgetMs)
  let enviados = agendados.enviados
  if (agendados.pararConta) return enviados

  // Lembretes de cobrança (e "Cobrar agora", confirmação de pagamento, boas-vindas) só pelo
  // número principal da conta (decisão do dono, 2026-11-17).
  while (numero.principal && Date.now() - inicioExecucao < budgetMs) {
    const agora = new Date().toISOString()

    const { data: pendentes } = await supabase
      .from('notificacoes_enviadas')
      .select('id, parcela_id, cobranca_id, cliente_id, tipo, mensagem_final')
      .eq('conta_id', contaId)
      .eq('canal', 'whatsapp')
      .eq('status', 'fila')
      .lte('agendado_para', agora)
      .order('agendado_para', { ascending: true })
      .limit(1)

    const notif = pendentes?.[0] as Notif | undefined
    if (!notif) break

    if (!TIPOS_SEM_JANELA.has(notif.tipo) && !dentroDaJanela(hInicio, hFim)) break

    // Claim atômico — protege contra 2 execuções do cron externo se sobrepondo
    // (mesmo padrão já usado por /api/cron/whatsapp e forcarEnvioAction).
    const { data: claimed, error: claimErr } = await supabase
      .from('notificacoes_enviadas')
      .update({ status: 'processando' })
      .eq('id', notif.id)
      .eq('conta_id', contaId)
      .eq('status', 'fila')
      .select('id')
      .maybeSingle()
    if (claimErr) {
      // Sem isso o `continue` abaixo virava laço quente contra um banco com problema.
      console.error('[cron/whatsapp-uazapi] claim falhou', { notifId: notif.id, contaId, claimErr })
      break
    }
    if (!claimed) continue // outra execução já levou esta notificação

    const resultado = await enviarNotificacao(supabase, contaId, token, notif)
    if (resultado === 'enviado') enviados++
    // Não insiste nesta conta neste tick: rate limit da uazapi, ou falha de leitura
    // do banco que provavelmente persiste (a notificação já voltou para 'fila').
    if (resultado === 'rate_limited' || resultado === 'adiado') break

    // Ritmo anti-ban: pausa real entre envios, mesmo depois de falha/cancelamento
    // (um "não enviou" ainda conta como 1 tentativa de contato pra quem observa de fora).
    await sleep(intervalAleatorioMs(intMin, intMax))
  }

  // Campanhas de /disparos (normal e progressivas) — mesmo orçamento de tempo
  // restante desta execução, não um adicional. Ver lib/disparo/campanhas.ts.
  enviados += await processarCampanhas(supabase, contaId, conexaoId, token, cfg, inicioExecucao, budgetMs)

  return enviados
}

// ── Envio de verdade de todas as contas elegíveis — é aqui que moram os sleep()
// reais do ritmo anti-ban (15-80s por mensagem), então uma execução com fila
// pode levar minutos. Ver o comentário no GET sobre por que isso roda em
// segundo plano (after()) em vez de dentro do tempo de resposta do cron. ──────

async function processarContas(
  supabase: Supabase,
  elegiveis: NumeroElegivel[],
  inicioExecucao: number,
): Promise<{ enviadas: number; contasProcessadas: number; numerosProcessados: number }> {
  // Um número com problema nunca trava os outros (nem os da mesma conta).
  const resultados = await Promise.allSettled(
    elegiveis.map(n => processarNumero(supabase, n, inicioExecucao, BUDGET_MS)),
  )

  resultados.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error('[cron/whatsapp-uazapi] número falhou', { contaId: elegiveis[i].contaId, conexaoId: elegiveis[i].conexaoId, motivo: r.reason })
    }
  })

  const enviadas = resultados.reduce((soma, r) => soma + (r.status === 'fulfilled' ? r.value : 0), 0)
  return { enviadas, contasProcessadas: new Set(elegiveis.map(e => e.contaId)).size, numerosProcessados: elegiveis.length }
}

// ── Handler ───────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest) {
  if (!cronAutorizado(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase        = createAdminClient()
  const inicioExecucao   = Date.now()

  // 1. Sincroniza status de conexão de todas as contas (1 chamada leve à uazapi).
  try {
    const instances = await getAllInstances()
    await sincronizarConexoes(supabase, instances)
  } catch (err) {
    if (!(err instanceof UazapiRateLimitError)) console.error('[cron/whatsapp-uazapi] sincronização falhou', err)
    // Rate limit ou erro de rede na sincronização não impede tentar enviar
    // com o que já está gravado no banco desta última vez que funcionou.
  }

  // Disparos em massa agendados cuja hora chegou entram na fila (lib/disparo/campanhas.ts).
  await iniciarDisparosAgendados(supabase)

  // 2. Números conectados (vários por conta).
  const { data: conectadas, error: conErr } = await supabase
    .from('conexoes')
    .select('id, conta_id, principal, uazapi_instance_token')
    .eq('status', 'conectado')
    .not('uazapi_instance_token', 'is', null)
  if (conErr) {
    console.error('[cron/whatsapp-uazapi] leitura dos números conectados falhou', conErr)
    return NextResponse.json({ ok: false }, { status: 500 })
  }

  if (!conectadas?.length) return NextResponse.json({ ok: true, enviadas: 0 })

  const contaIds = [...new Set(conectadas.map(c => c.conta_id as string))]
  const { data: configs } = await supabase
    .from('configuracoes')
    .select('conta_id, horario_inicio, horario_fim, intervalo_min_seg, intervalo_max_seg')
    .in('conta_id', contaIds)

  const cfgMap = new Map((configs ?? []).map(c => [c.conta_id as string, c]))

  const elegiveis: NumeroElegivel[] = conectadas
    .map(c => ({
      contaId:   c.conta_id as string,
      conexaoId: c.id as string,
      token:     c.uazapi_instance_token as string,
      principal: c.principal === true,
      cfg:       cfgMap.get(c.conta_id as string),
    }))

  if (!elegiveis.length) return NextResponse.json({ ok: true, enviadas: 0, contasProcessadas: 0 })

  // O envio de verdade pausa de propósito 15-80s entre mensagens (ritmo anti-ban
  // exigido pela skill whatsapp-uazapi) — o cron externo (cron-job.org, plano
  // free) tem timeout FIXO de 30s, bem menor que isso, e passou a marcar toda
  // chamada como falha assim que sobrou mais de 1 lembrete na fila. `after()`
  // devolve a resposta já (a Vercel aguenta até maxDuration=300s) e mantém a
  // função rodando em segundo plano até o envio de verdade terminar.
  try {
    after(() => processarContas(supabase, elegiveis, inicioExecucao))
    return NextResponse.json({ ok: true, iniciado: true, contasElegiveis: elegiveis.length })
  } catch {
    // after() só lança fora de uma requisição real do Next (ex.: teste chamando
    // o handler direto, sem o request scope do runtime) — processa na hora.
    const resultado = await processarContas(supabase, elegiveis, inicioExecucao)
    return NextResponse.json({ ok: true, ...resultado })
  }
}
