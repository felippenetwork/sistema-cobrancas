// Envio das campanhas de /disparos, chamado pelo cron /api/cron/whatsapp-uazapi depois dos
// lembretes da conta, com o tempo que sobrar da execução (nunca um orçamento adicional).
//
// - Normal: drena a lista um por um, com intervalo aleatório (45–80s) + 15–20s de digitação.
// - Progressivo: uma vez por dia sorteia os horários da cota do dia dentro da janela da campanha
//   (lib/disparo/progressivo.ts) e, a cada execução, envia só quem já chegou no seu horário.
//   Várias campanhas progressivas podem rodar juntas; a normal é uma por vez.
//   Vários números (campanhas_wa.conexao_ids, migration 0047): a cota do dia vale PARA CADA número
//   conectado na hora do planejamento; cada contato ganha horário e número
//   (campanha_destinatarios.conexao_id), e a fila de cada número só envia os contatos dela.
// - Sequência (campanhas_wa.passos, lib/disparo/passos.ts): cópia da sequência do modelo feita
//   na criação do disparo (normal ou progressivo) e atualizada quando o modelo é editado com o
//   disparo em aberto; relida antes de cada contato. Cada contato recebe várias mensagens
//   (texto/mídia), cada uma com o próprio "digitando…"/"gravando…" antes. Disparo antigo, sem
//   passos, vale a mensagem única (20s de digitação no progressivo, 15–20s no normal).
// - Depois do envio: as ações escolhidas, na ordem (lib/disparo/acoes.ts: etiquetas, arquivar,
//   fixar, silenciar…) e o registro do número —
//   ambos melhor esforço, viram `aviso` no contato, nunca desfazem o envio.
//
// Invariantes (mesmas dos lembretes, skill whatsapp-uazapi): claim atômico pendente → enviado
// antes de mandar; 429 da uazapi devolve o contato para 'pendente' e para a conta neste tick;
// depois que a mensagem saiu, nada a devolve para 'pendente'.
import { createAdminClient } from '@/lib/supabase/admin'
import { sendText, UazapiRateLimitError } from '@/lib/uazapi'
import { acoesLegadas, lerAcoes } from './acoes'
import { executarAcoes } from './executar-acoes'
import { celularVariantes } from '@/lib/utils/celular'
import { duracaoSequenciaMs, type Passo } from './passos'
import { enviarSequencia, enviosDosPassos, ErroTransitorio, type Envio } from './envio-passos'
import {
  DIGITACAO_PROGRESSIVO_MS,
  dataSP,
  instanteSP,
  minutosDoDia,
  montarTexto,
  quotaDoDia,
  sortearHorarios,
} from './progressivo'

type Supabase = ReturnType<typeof createAdminClient>

export type JanelaConta = { horario_inicio?: string | null; horario_fim?: string | null; intervalo_min_seg?: number | null; intervalo_max_seg?: number | null } | undefined

type Campanha = {
  id: string
  tipo: 'normal' | 'progressivo'
  mensagem: string | null
  variacoes: string[] | null
  janela_inicio: string | null
  janela_fim: string | null
  prog_inicio: number | null
  prog_maximo: number | null
  prog_dia: number
  prog_planejado_em: string | null
  registrar_enviados: boolean
  excluir_ja_enviados: boolean
  passos: Passo[] | null
  etiqueta_adicionar: string | null
  etiqueta_remover: string | null
  acoes: unknown
  conexao_id: string | null
  conexao_ids: string[] | null
  modelos_wa: { corpo: string } | null
}

/** Números do disparo: a lista do progressivo, ou o número único (normal / disparo antigo). */
export function numerosDaCampanha(c: { conexao_id: string | null; conexao_ids?: string[] | null }): string[] {
  if (c.conexao_ids?.length) return c.conexao_ids
  return c.conexao_id ? [c.conexao_id] : []
}

type Destinatario = { id: string; celular: string; nome: string | null; ordem: number | null; variaveis: unknown }

// 'parar' = rate limit da uazapi ou banco com problema: não insiste nesta conta neste tick
// (o contato continua 'pendente'). 'ocupado' = outra execução levou o contato.
// 'campanha_parada' = a campanha foi pausada/cancelada no meio da execução.
type ResultadoEnvio = 'enviado' | 'falhou' | 'pulado' | 'ocupado' | 'parar' | 'campanha_parada'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function aleatorioMs(minSeg: number, maxSeg: number): number {
  const min = minSeg * 1000
  const max = Math.max(maxSeg * 1000, min)
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function dentroDaJanela(inicio: string, fim: string, agora = new Date()): boolean {
  const hora = agora.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false })
  const m = minutosDoDia(hora)
  return m >= minutosDoDia(inicio) && m < minutosDoDia(fim)
}

const log = '[disparo/campanhas]'

/** A sequência de um contato cabe no que resta desta execução? Se não, fica para o próximo tick. */
function cabeNoOrcamento(c: Campanha, digitacaoMs: number, inicioExecucao: number, budgetMs: number): boolean {
  const precisa = c.passos?.length ? duracaoSequenciaMs(c.passos) : digitacaoMs + 5_000
  return Date.now() - inicioExecucao + precisa <= budgetMs
}

// ── Disparos agendados ────────────────────────────────────────────────────────

/**
 * Disparos normais agendados (status 'agendada', campanhas_wa.agendado_para) cuja hora chegou
 * passam a 'enviando' — de todas as contas, uma vez por execução do cron, antes de processar os
 * números. Daí em diante seguem a fila normal (ritmo anti-ban, janela de horário da conta,
 * "não enviar para quem já recebeu" conferido antes de cada envio). Número desconectado na hora:
 * o disparo espera, como qualquer disparo em andamento. Devolve quantos começaram.
 */
export async function iniciarDisparosAgendados(supabase: Supabase, agora: Date = new Date()): Promise<number> {
  const { data, error } = await supabase
    .from('campanhas_wa')
    .update({ status: 'enviando', iniciado_em: agora.toISOString() })
    .eq('status', 'agendada')
    .lte('agendado_para', agora.toISOString())
    .select('id')
  if (error) {
    console.error(`${log} iniciar disparos agendados falhou`, { error })
    return 0
  }
  return (data ?? []).length
}

// ── Ponto de entrada ──────────────────────────────────────────────────────────

/**
 * Campanhas em andamento que saem por ESTE número (campanhas_wa.conexao_id, migration 0046).
 * Cada número é uma fila própria: a "uma normal por vez" vale por número.
 */
export async function processarCampanhas(
  supabase: Supabase,
  contaId: string,
  conexaoId: string,
  token: string,
  cfg: JanelaConta,
  inicioExecucao: number,
  budgetMs: number,
): Promise<number> {
  const { data, error } = await supabase
    .from('campanhas_wa')
    .select('id, tipo, mensagem, variacoes, janela_inicio, janela_fim, prog_inicio, prog_maximo, prog_dia, prog_planejado_em, registrar_enviados, excluir_ja_enviados, passos, etiqueta_adicionar, etiqueta_remover, acoes, conexao_id, conexao_ids, modelos_wa(corpo)')
    .eq('conta_id', contaId)
    .eq('status', 'enviando')
    .order('iniciado_em', { ascending: true })

  if (error) {
    console.error(`${log} leitura das campanhas falhou`, { contaId, conexaoId, error })
    return 0
  }
  // Só as que saem por ESTE número (o progressivo pode ter vários).
  const campanhas = ((data ?? []) as unknown as Campanha[]).filter(c => numerosDaCampanha(c).includes(conexaoId))
  let enviados = 0

  // Progressivas primeiro: têm hora marcada; a normal usa o tempo que sobrar.
  for (const c of campanhas.filter(c => c.tipo === 'progressivo')) {
    const r = await processarProgressiva(supabase, contaId, conexaoId, token, c, inicioExecucao, budgetMs)
    enviados += r.enviados
    if (r.pararConta) return enviados
  }

  const normal = campanhas.find(c => c.tipo !== 'progressivo')
  if (normal) enviados += await processarNormal(supabase, contaId, conexaoId, token, normal, cfg, inicioExecucao, budgetMs)
  return enviados
}

// ── Progressiva ───────────────────────────────────────────────────────────────

async function processarProgressiva(
  supabase: Supabase,
  contaId: string,
  conexaoId: string,
  token: string,
  c: Campanha,
  inicioExecucao: number,
  budgetMs: number,
): Promise<{ enviados: number; pararConta: boolean }> {
  const janelaInicio = c.janela_inicio as string
  const janelaFim    = c.janela_fim as string

  await planejarDia(supabase, contaId, c)

  let enviados = 0
  while (Date.now() - inicioExecucao < budgetMs) {
    // Fora da janela não envia nem atrasado: o que sobrar volta para o sorteio do dia seguinte.
    if (!dentroDaJanela(janelaInicio, janelaFim)) break

    const { data: proximos, error } = await supabase
      .from('campanha_destinatarios')
      .select('id, celular, nome, ordem, variaveis')
      .eq('campanha_id', c.id)
      .eq('conta_id', contaId)
      .eq('conexao_id', conexaoId) // só os contatos que o planejamento deu a este número
      .eq('status', 'pendente')
      .lte('agendado_para', new Date().toISOString())
      .order('agendado_para', { ascending: true })
      .limit(1)
    if (error) {
      console.error(`${log} leitura da fila progressiva falhou`, { contaId, campanhaId: c.id, error })
      break
    }
    const dest = proximos?.[0] as Destinatario | undefined
    if (!dest) {
      await concluirSeAcabou(supabase, contaId, c.id)
      break
    }

    if (!cabeNoOrcamento(c, DIGITACAO_PROGRESSIVO_MS, inicioExecucao, budgetMs)) break
    const r = await enviarDestinatario(supabase, contaId, conexaoId, token, c, dest, DIGITACAO_PROGRESSIVO_MS)
    if (r === 'enviado') enviados++
    if (r === 'parar') return { enviados, pararConta: true }
    if (r === 'campanha_parada') break
  }
  return { enviados, pararConta: false }
}

/** Números do disparo conectados agora, na ordem escolhida. Erro de leitura = nenhum (não planeja). */
async function numerosConectados(supabase: Supabase, contaId: string, c: Campanha): Promise<string[]> {
  const ids = numerosDaCampanha(c)
  if (!ids.length) return []
  const { data, error } = await supabase
    .from('conexoes').select('id').eq('conta_id', contaId).in('id', ids).eq('status', 'conectado')
  if (error) {
    console.error(`${log} leitura dos números do disparo falhou`, { contaId, campanhaId: c.id, error })
    return []
  }
  const conectados = new Set((data ?? []).map(d => d.id))
  return ids.filter(id => conectados.has(id))
}

/**
 * Uma vez por dia (data de São Paulo): sorteia os horários da cota do dia para os próximos
 * contatos da lista. Não consome o dia se a janela de hoje já acabou (começa amanhã). O dia é
 * "reservado" com trava otimista em prog_dia — duas execuções do cron nunca planejam em dobro.
 *
 * Vários números: a cota vale para CADA número conectado agora (pedido do Felippe: "começa com 5"
 * = 5 por um e 5 pelo outro). Cada número tem os próprios horários sorteados na janela; os
 * contatos são repartidos em rodízio, na ordem da lista. Número desconectado na hora do
 * planejamento não recebe cota naquele dia.
 */
async function planejarDia(supabase: Supabase, contaId: string, c: Campanha): Promise<void> {
  const agora = new Date()
  const hoje  = dataSP(agora)
  if (c.prog_planejado_em === hoje) return

  const fimHoje    = instanteSP(hoje, c.janela_fim as string)
  const inicioHoje = instanteSP(hoje, c.janela_inicio as string)
  const de = new Date(Math.max(inicioHoje.getTime(), agora.getTime() + 60_000))
  if (fimHoje.getTime() - de.getTime() < 5 * 60_000) return

  const numeros = await numerosConectados(supabase, contaId, c)
  if (!numeros.length) return

  const diaDoCiclo = c.prog_dia

  const { data: reservado, error: reservaErr } = await supabase
    .from('campanhas_wa')
    .update({ prog_dia: diaDoCiclo + 1, prog_planejado_em: hoje })
    .eq('id', c.id)
    .eq('conta_id', contaId)
    .eq('status', 'enviando')
    .eq('prog_dia', diaDoCiclo)
    .select('id')
    .maybeSingle()
  if (reservaErr) {
    console.error(`${log} reserva do dia falhou`, { contaId, campanhaId: c.id, reservaErr })
    return
  }
  if (!reservado) return // outra execução já planejou hoje

  // Horários de dias anteriores que não saíram (WhatsApp caiu, janela acabou) voltam para o
  // sorteio — e para qualquer número (o de ontem pode estar desconectado hoje).
  const { error: liberarErr } = await supabase
    .from('campanha_destinatarios')
    .update({ agendado_para: null, conexao_id: null })
    .eq('campanha_id', c.id)
    .eq('conta_id', contaId)
    .eq('status', 'pendente')
    .lt('agendado_para', instanteSP(hoje, '00:00').toISOString())
  if (liberarErr) console.error(`${log} liberar horários antigos falhou`, { contaId, campanhaId: c.id, liberarErr })

  const quota = quotaDoDia(diaDoCiclo, c.prog_inicio as number, c.prog_maximo as number)
  // Rodízio: 1º contato → 1º número, 2º → 2º número…, cada um no próximo horário daquele número.
  const porNumero = numeros.map(id => ({ id, horarios: sortearHorarios(quota, de, fimHoje) }))
  const vagas: { conexaoId: string; hora: Date }[] = []
  for (let j = 0; j < quota; j++) {
    for (const n of porNumero) if (j < n.horarios.length) vagas.push({ conexaoId: n.id, hora: n.horarios[j] })
  }

  const { data: candidatos, error: candErr } = await supabase
    .from('campanha_destinatarios')
    .select('id')
    .eq('campanha_id', c.id)
    .eq('conta_id', contaId)
    .eq('status', 'pendente')
    .is('agendado_para', null)
    .order('ordem', { ascending: true })
    .limit(vagas.length)
  if (candErr) {
    console.error(`${log} leitura dos próximos contatos falhou`, { contaId, campanhaId: c.id, candErr })
    return
  }

  for (const [i, cand] of (candidatos ?? []).entries()) {
    const { error } = await supabase
      .from('campanha_destinatarios')
      .update({ agendado_para: vagas[i].hora.toISOString(), conexao_id: vagas[i].conexaoId })
      .eq('id', cand.id)
      .eq('conta_id', contaId)
      .eq('status', 'pendente')
    if (error) console.error(`${log} gravar horário falhou`, { contaId, campanhaId: c.id, destId: cand.id, error })
  }
}

// ── Normal ────────────────────────────────────────────────────────────────────

async function processarNormal(
  supabase: Supabase,
  contaId: string,
  conexaoId: string,
  token: string,
  c: Campanha,
  cfg: JanelaConta,
  inicioExecucao: number,
  budgetMs: number,
): Promise<number> {
  const hInicio = cfg?.horario_inicio ?? '09:00'
  const hFim    = cfg?.horario_fim    ?? '20:00'
  const intMin  = cfg?.intervalo_min_seg ?? 45
  const intMax  = cfg?.intervalo_max_seg ?? 80

  if (!c.passos?.length && !c.modelos_wa?.corpo && !c.mensagem) return 0

  let enviados = 0
  while (Date.now() - inicioExecucao < budgetMs) {
    if (!dentroDaJanela(hInicio, hFim)) break

    const { data: pendentes, error } = await supabase
      .from('campanha_destinatarios')
      .select('id, celular, nome, ordem, variaveis')
      .eq('campanha_id', c.id)
      .eq('conta_id', contaId)
      .eq('status', 'pendente')
      .limit(1)
    if (error) {
      console.error(`${log} leitura da fila falhou`, { contaId, campanhaId: c.id, error })
      break
    }
    const dest = pendentes?.[0] as Destinatario | undefined
    if (!dest) {
      await concluirSeAcabou(supabase, contaId, c.id)
      break
    }

    const r = await enviarDestinatario(supabase, contaId, conexaoId, token, c, dest, 15_000 + Math.floor(Math.random() * 5_000))
    if (r === 'enviado') enviados++
    if (r === 'parar' || r === 'campanha_parada') break
    if (r === 'enviado' || r === 'falhou') await sleep(aleatorioMs(intMin, intMax))
  }
  return enviados
}

// ── Um contato ────────────────────────────────────────────────────────────────

function textoDaCampanha(c: Campanha, dest: Destinatario): string {
  let texto = montarTexto(c.mensagem ?? c.modelos_wa?.corpo ?? '', c.variacoes ?? [], dest.ordem ?? 0, dest.nome)
  const vars = Array.isArray(dest.variaveis) ? (dest.variaveis as unknown[]).map(String) : []
  vars.forEach((v, i) => { texto = texto.replace(new RegExp(`\\{\\{${i + 1}\\}\\}`, 'g'), v) })
  return texto
}

async function enviarDestinatario(
  supabase: Supabase,
  contaId: string,
  conexaoId: string,
  token: string,
  c: Campanha,
  dest: Destinatario,
  digitacaoMs: number,
): Promise<ResultadoEnvio> {
  // Pausar/cancelar vale na hora, mesmo no meio de uma execução do cron. Mensagem e ações também
  // são relidas: o modelo editado (wa-templates) vale a partir do próximo contato.
  const { data: atual, error: statusErr } = await supabase
    .from('campanhas_wa').select('status, passos, acoes').eq('id', c.id).eq('conta_id', contaId).maybeSingle()
  if (statusErr) {
    console.error(`${log} leitura do status da campanha falhou`, { contaId, campanhaId: c.id, statusErr })
    return 'parar'
  }
  if (atual?.status !== 'enviando') return 'campanha_parada'
  c = { ...c, passos: atual.passos as Passo[] | null, acoes: atual.acoes }

  // Mandou SAIR para o robô (/chatbot): não recebe mais disparo nenhum, com ou sem as opções
  // de registro. O WhatsApp pode mandar o número com ou sem o 9 — confere as duas formas.
  const { data: saiu, error: saiuErr } = await supabase
    .from('bot_conversas').select('id').eq('conta_id', contaId).eq('status', 'descadastrado')
    .in('celular', celularVariantes(dest.celular)).limit(1)
  if (saiuErr) {
    console.error(`${log} checagem de descadastro falhou`, { contaId, destId: dest.id, saiuErr })
    return 'parar'
  }
  if (saiu?.length) {
    const { data: pulou } = await supabase.from('campanha_destinatarios')
      .update({ status: 'pulado', erro: 'Pediu para não receber mensagens' })
      .eq('id', dest.id).eq('conta_id', contaId).eq('status', 'pendente').select('id').maybeSingle()
    if (pulou) await atualizarTotais(supabase, contaId, c.id)
    return 'pulado'
  }

  // Recebeu de outro disparo depois que esta campanha começou: pula, sem contar como falha.
  if (c.excluir_ja_enviados) {
    const { data: ja, error } = await supabase
      .from('contatos_disparados').select('id').eq('conta_id', contaId).eq('celular', dest.celular).maybeSingle()
    if (error) {
      console.error(`${log} checagem de já disparado falhou`, { contaId, destId: dest.id, error })
      return 'parar'
    }
    if (ja) {
      const { data: pulou } = await supabase.from('campanha_destinatarios')
        .update({ status: 'pulado', erro: 'Já recebeu um disparo antes' })
        .eq('id', dest.id).eq('conta_id', contaId).eq('status', 'pendente').select('id').maybeSingle()
      if (pulou) await atualizarTotais(supabase, contaId, c.id)
      return 'pulado'
    }
  }

  // Claim atômico: só uma execução leva este contato. Grava o número que enviou (o robô usa para
  // saber por qual número chega a resposta ao disparo).
  const { data: claimed, error: claimErr } = await supabase
    .from('campanha_destinatarios')
    .update({ status: 'enviado', enviado_em: new Date().toISOString(), conexao_id: conexaoId })
    .eq('id', dest.id)
    .eq('conta_id', contaId)
    .eq('status', 'pendente')
    .select('id')
    .maybeSingle()
  if (claimErr) {
    console.error(`${log} claim de destinatário falhou`, { contaId, destId: dest.id, claimErr })
    return 'parar'
  }
  if (!claimed) return 'ocupado'

  // Cada envio: "digitando…"/"gravando…" pelo tempo pedido e, então, a mensagem/mídia.
  // Ação no meio da sequência (etiqueta, arquivar…) que falha vira aviso e a sequência continua.
  const seqEnvio = await enviarSequencia(token, dest.celular, montarEnvios(supabase, token, c, dest, digitacaoMs))
  const { feitos, ultimaMensagem } = seqEnvio
  const avisos = [...seqEnvio.avisos]
  let pararDepois = false

  if (seqEnvio.falha) {
    const err = seqEnvio.falha.erro
    if (feitos === 0) {
      // Nada saiu ainda: rate limit ou falha passageira (ex.: link da mídia) devolvem o
      // contato para 'pendente'; recusa da uazapi vira 'falhou'.
      if (err instanceof UazapiRateLimitError || err instanceof ErroTransitorio) {
        if (err instanceof ErroTransitorio) console.error(`${log} falha passageira antes do envio`, { contaId, destId: dest.id, err })
        const { error: revErr } = await supabase.from('campanha_destinatarios')
          .update({ status: 'pendente', enviado_em: null }).eq('id', dest.id).eq('conta_id', contaId)
        if (revErr) console.error(`${log} não devolveu o contato para pendente — ficou "enviado" sem envio`, { contaId, destId: dest.id, revErr })
        return 'parar'
      }
      const { error: falhaErr } = await supabase.from('campanha_destinatarios')
        .update({ status: 'falhou', erro: String(err).slice(0, 500) }).eq('id', dest.id).eq('conta_id', contaId)
      if (falhaErr) console.error(`${log} não marcou o contato como falhou — ficou "enviado" sem envio`, { contaId, destId: dest.id, falhaErr })
      await atualizarTotais(supabase, contaId, c.id)
      return 'falhou'
    }
    // Parte da sequência já saiu: NUNCA volta para 'pendente' (reenviaria o começo).
    avisos.push(`Enviou ${feitos} de ${seqEnvio.total} mensagens: ${err instanceof Error ? err.message : String(err)}`)
    pararDepois = err instanceof UazapiRateLimitError
  }

  // ── Mensagem já saiu: daqui para baixo nada a devolve para 'pendente'.
  if (c.registrar_enviados) {
    const agora = new Date().toISOString()
    const { error } = await supabase.from('contatos_disparados').upsert(
      { conta_id: contaId, celular: dest.celular, nome: dest.nome, campanha_id: c.id, ultimo_envio_em: agora },
      { onConflict: 'conta_id,celular' },
    )
    if (error) console.error(`${log} registrar contato disparado falhou (mensagem já enviada)`, { contaId, destId: dest.id, error })
  }

  // Ações depois do envio (etiquetas, arquivar, fixar…), na ordem escolhida: melhor esforço —
  // nunca desfazem um envio, só viram aviso. Disparo antigo: só as etiquetas (tira, depois põe).
  const acoes = lerAcoes(c.acoes)
  avisos.push(...await executarAcoes(token, dest.celular, acoes.length ? acoes : acoesLegadas(c), {
    nome: dest.nome, indice: dest.ordem ?? 0, ultimaMensagem,
  }))

  if (avisos.length) {
    const { error } = await supabase.from('campanha_destinatarios')
      .update({ aviso: avisos.join(' · ').slice(0, 500) }).eq('id', dest.id).eq('conta_id', contaId)
    if (error) console.error(`${log} gravar aviso falhou`, { contaId, destId: dest.id, error })
  }
  await atualizarTotais(supabase, contaId, c.id)
  return pararDepois ? 'parar' : 'enviado'
}

function montarEnvios(supabase: Supabase, token: string, c: Campanha, dest: Destinatario, digitacaoMs: number): Envio[] {
  const passos = Array.isArray(c.passos) && c.passos.length ? c.passos : null
  if (!passos) {
    const texto = textoDaCampanha(c, dest)
    return [{ digitacaoMs, presenca: 'composing', enviar: () => sendText(token, dest.celular, texto) }]
  }
  return enviosDosPassos(supabase, token, dest.celular, passos, { indice: dest.ordem ?? 0, nome: dest.nome })
}
async function atualizarTotais(supabase: Supabase, contaId: string, campanhaId: string): Promise<void> {
  const contar = (status: 'enviado' | 'falhou' | 'pulado') =>
    supabase.from('campanha_destinatarios').select('id', { count: 'exact', head: true })
      .eq('campanha_id', campanhaId).eq('conta_id', contaId).eq('status', status)
  const [env, fal, pul] = await Promise.all([contar('enviado'), contar('falhou'), contar('pulado')])
  const { error } = await supabase.from('campanhas_wa').update({
    total_enviados: env.count ?? 0, total_falhas: fal.count ?? 0, total_pulados: pul.count ?? 0,
  }).eq('id', campanhaId).eq('conta_id', contaId)
  if (error) console.error(`${log} atualizar totais falhou`, { contaId, campanhaId, error })
}

async function concluirSeAcabou(supabase: Supabase, contaId: string, campanhaId: string): Promise<void> {
  const { count, error } = await supabase.from('campanha_destinatarios')
    .select('id', { count: 'exact', head: true })
    .eq('campanha_id', campanhaId).eq('conta_id', contaId).eq('status', 'pendente')
  if (error || (count ?? 0) > 0) return
  await atualizarTotais(supabase, contaId, campanhaId)
  const { error: updErr } = await supabase.from('campanhas_wa')
    .update({ status: 'concluida', concluido_em: new Date().toISOString() })
    .eq('id', campanhaId).eq('conta_id', contaId).eq('status', 'enviando')
  if (updErr) console.error(`${log} concluir campanha falhou`, { contaId, campanhaId, updErr })
}
